import { lookup } from 'node:dns/promises';
import * as net from 'node:net';
import { isBlockedIp } from '@kineticflux/shared-dto/network';

/**
 * SSRF guard + DNS-pinning fetch for the admin-configurable Ollama baseUrl.
 * Runs before every server-to-server call against that URL (discovery,
 * catalog, judge, cell worker) so a private/metadata-range host is rejected —
 * in EVERY environment, not just production.
 *
 * EVALSVC-SEC-002 (fixed): the old guard early-returned unless
 * `NODE_ENV === 'production'`, so dev AND staging fetched the admin-supplied
 * URL with zero validation. The resolver below now always runs; the ONLY
 * carve-out is loopback (the dominant local-dev `localhost:11434` workflow),
 * and only while `NODE_ENV` is development/test/unset. Every other blocked
 * range (RFC-1918, link-local, cloud metadata, etc.) is rejected in every
 * environment, and loopback itself is rejected outside the dev-like envs.
 *
 * EVALSVC-SEC-001 (fixed): the old guard resolved the hostname via
 * `assertPublicUrlAsync` and then let `fetch()` perform its OWN, independent
 * DNS resolution — a low-TTL attacker-controlled record could flip a public
 * A-record to a private/metadata IP between the two lookups (DNS rebinding).
 * `fetchOllamaPinned` below resolves ONCE, validates every returned address,
 * and connects directly to the validated IP (with the original Host header
 * preserved) so no second, unvalidated resolution ever happens. Pinning only
 * matters for the DNS-name case — a literal IP has no second resolution to
 * race, and the loopback dev carve-out is fetched via the original URL
 * unpinned (loopback cannot be meaningfully DNS-rebound to something else;
 * this also keeps `localhost`-based nock fixtures matching unchanged).
 */
export class OllamaSsrfBlockedError extends Error {}

const DEV_LIKE_ENVS = new Set<string | undefined>([
  undefined,
  'development',
  'test',
]);

function isDevLikeEnv(): boolean {
  return DEV_LIKE_ENVS.has(process.env.NODE_ENV);
}

function isLoopbackAddress(address: string): boolean {
  return (
    address === '::1' || address === '127.0.0.1' || address.startsWith('127.')
  );
}

interface PinnedTarget {
  /** Validated IP address to connect to instead of re-resolving the hostname. */
  address: string;
}

/**
 * Resolves + validates `baseUrl`'s hostname. Returns a `PinnedTarget` when the
 * caller should connect to a specific validated IP (the DNS-name, non-loopback
 * case — the actual DNS-rebinding threat); returns `null` when the caller
 * should just fetch the original URL as-is (a literal IP, which has no second
 * resolution to race, or the dev-loopback carve-out). Throws
 * `OllamaSsrfBlockedError` when every candidate — or the only candidate — is
 * a blocked range outside the carve-out.
 */
async function resolvePinnedOllamaTarget(
  baseUrl: string,
  field: string,
): Promise<PinnedTarget | null> {
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    throw new OllamaSsrfBlockedError(`${field}: not a valid URL`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new OllamaSsrfBlockedError(`${field}: host not allowed`);
  }
  let hostname = parsed.hostname;
  if (hostname.startsWith('[') && hostname.endsWith(']')) {
    hostname = hostname.slice(1, -1);
  }

  if (net.isIP(hostname) !== 0) {
    // Literal IP: nothing to resolve or pin. Validate directly; the
    // dev-loopback carve-out allows 127.0.0.0/8 and ::1 outside prod/staging.
    if (
      isBlockedIp(hostname) &&
      !(isDevLikeEnv() && isLoopbackAddress(hostname))
    ) {
      throw new OllamaSsrfBlockedError(`${field}: host not allowed`);
    }
    return null;
  }

  let results: Array<{ address: string }>;
  try {
    results = await lookup(hostname, { all: true });
  } catch {
    // Fail closed: an unresolvable host is rejected in the same generic shape
    // as every other rejection so as not to leak whether an internal hostname
    // exists in DNS.
    throw new OllamaSsrfBlockedError(`${field}: host not allowed`);
  }
  if (results.length === 0) {
    throw new OllamaSsrfBlockedError(`${field}: host not allowed`);
  }

  if (isDevLikeEnv() && results.every((r) => isLoopbackAddress(r.address))) {
    return null; // dev-loopback carve-out — fetch the original URL unpinned.
  }

  for (const { address } of results) {
    if (isBlockedIp(address)) {
      // Do NOT include hostname or resolved IP in the message — would be an
      // SSRF oracle.
      throw new OllamaSsrfBlockedError(`${field}: host not allowed`);
    }
  }
  // Pin to the FIRST validated address — every candidate above passed the
  // blocklist, so any of them is safe to connect to; picking one deterministic
  // candidate (rather than trusting a second, independent resolution) is what
  // closes the rebinding window.
  return { address: results[0].address };
}

/**
 * Throws when `baseUrl` resolves to a blocked range. Runs the full resolver in
 * EVERY environment now (EVALSVC-SEC-002). Kept for any caller that only needs
 * the assertion, not a pinned fetch.
 */
export async function assertOllamaUrlSafe(
  baseUrl: string,
  field = 'ollamaBaseUrl',
): Promise<void> {
  await resolvePinnedOllamaTarget(baseUrl, field);
}

/**
 * DNS-pinned fetch against the Ollama baseUrl (EVALSVC-SEC-001). Resolves +
 * validates once, then — for the DNS-name, non-loopback case — connects
 * directly to the validated IP with the original Host header preserved,
 * instead of letting `fetch()` re-resolve the hostname independently.
 *
 * `path` is resolved against `baseUrl` (e.g. `/api/tags`,
 * `/v1/chat/completions`). Always sets `redirect: 'error'` so a 3xx response
 * can never redirect the caller to an unvalidated location.
 */
export async function fetchOllamaPinned(
  baseUrl: string,
  path: string,
  init: RequestInit = {},
  field = 'ollamaBaseUrl',
): Promise<Response> {
  const target = await resolvePinnedOllamaTarget(baseUrl, field);
  const original = new URL(baseUrl);

  if (!target) {
    // Pass a string (not a URL instance) — matches the plain-string fetch
    // call shape every caller/test used before this change.
    const url = new URL(path, original);
    return fetch(url.toString(), { ...init, redirect: 'error' });
  }

  const bracketedAddress = target.address.includes(':')
    ? `[${target.address}]`
    : target.address;
  const port = original.port ? `:${original.port}` : '';
  const pinnedBase = `${original.protocol}//${bracketedAddress}${port}`;
  const url = new URL(path, pinnedBase);

  const headers = new Headers(init.headers);
  if (!headers.has('host')) {
    headers.set(
      'host',
      original.port
        ? `${original.hostname}:${original.port}`
        : original.hostname,
    );
  }
  return fetch(url.toString(), { ...init, headers, redirect: 'error' });
}
