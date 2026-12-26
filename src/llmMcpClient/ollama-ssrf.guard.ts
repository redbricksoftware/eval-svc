import { lookup } from 'node:dns/promises';
import * as net from 'node:net';
import { isProductionLike } from '../shared/is-production-like.js';
import { isBlockedIp } from '../shared/is-blocked-ip.js';
import { Agent, fetch as undiciFetch } from 'undici';

const pinnedFetch = undiciFetch as unknown as typeof fetch;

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
 * and connects only to those, so no second, unvalidated resolution ever happens. Pinning only
 * matters for the DNS-name case — a literal IP has no second resolution to
 * race, and the loopback dev carve-out is fetched via the original URL
 * unpinned (loopback cannot be meaningfully DNS-rebound to something else;
 * this also keeps `localhost`-based nock fixtures matching unchanged).
 */
export class OllamaSsrfBlockedError extends Error {}

function isDevLikeEnv(): boolean {
  return !isProductionLike(process.env.NODE_ENV);
}

function isLoopbackAddress(address: string): boolean {
  return (
    address === '::1' || address === '127.0.0.1' || address.startsWith('127.')
  );
}

interface PinnedTarget {
  /** Validated addresses to connect to instead of re-resolving the hostname. */
  addresses: Array<{ address: string; family: number }>;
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

  let results: PinnedTarget['addresses'];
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
  // Every address passed the blocklist, so any of them is safe to connect to.
  // Using these, and no second, independent resolution, is what closes the
  // rebinding window.
  return { addresses: results };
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
 * only to the validated addresses, instead of letting `fetch()` re-resolve the
 * hostname independently.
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
  const url = new URL(path, original);
  if (url.origin !== original.origin) {
    throw new Error(
      `Refusing Ollama request with unexpected origin: ${url.origin}`,
    );
  }

  if (!target) {
    // Pass a string (not a URL instance) — matches the plain-string fetch
    // call shape every caller/test used before this change.
    return fetch(url.toString(), { ...init, redirect: 'error' });
  }

  // The URL keeps the host name, which TLS needs for SNI and the certificate;
  // only the lookup is replaced. undici's own fetch, because Node's built-in one
  // may not accept an Agent from another undici version.
  const { addresses } = target;
  const agent = new Agent({
    connect: {
      lookup: (_hostname, options, callback) => {
        if (options && typeof options === 'object' && options.all) {
          callback(null, addresses);
          return;
        }
        const first = addresses[0];
        callback(null, first.address, first.family);
      },
    },
  });
  // fetch refuses a URL with a user name, and Ollama has no use for one.
  url.username = '';
  url.password = '';
  try {
    return await pinnedFetch(url.toString(), {
      ...init,
      redirect: 'error',
      dispatcher: agent,
    } as RequestInit);
  } finally {
    // Waits until the body has been read.
    agent.close().catch(() => undefined);
  }
}
