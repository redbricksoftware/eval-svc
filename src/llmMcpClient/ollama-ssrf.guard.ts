import { assertPublicUrlAsync } from '@kineticflux/shared-dto/network';

/**
 * SSRF guard for the admin-configurable Ollama baseUrl. Runs immediately
 * before every server-to-server fetch against that URL (discovery, catalog,
 * judge, cell worker) so a private/metadata-range hostname is rejected at
 * request time, not just at admin-update time.
 *
 * Prod-only, same convention as svc `listOllamaModels` and
 * `installMissingOrgFilterGuard` (CLAUDE.md): the dominant local workflow runs
 * Ollama on `localhost:11434`, which resolves to a loopback IP the shared
 * resolver always blocks. Outside production every hostname passes so dev keeps
 * working; in production the full resolver runs — it normalizes numeric IPv4 /
 * IPv4-mapped IPv6, resolves DNS, and rejects loopback + every RFC-1918 /
 * link-local / metadata range.
 *
 * KNOWN LIMITATION (eval-svc-03-F1): this guard resolves the hostname and then
 * fetch() performs its own independent DNS resolution. Between the guard's
 * lookup and fetch's lookup, an attacker-controlled DNS record (low TTL) can
 * flip a public A-record to a private/metadata IP — the DNS-rebinding vector.
 * The guard therefore mitigates static misconfig but does NOT close the
 * DNS-rebinding window. True closure requires IP-pinning: resolve once, check
 * every returned address, then connect to the validated IP with the original
 * Host header (passing a custom lookup/agent to fetch). Tracked as a
 * production-hardening follow-up.
 *
 * Operational note: staging must run with NODE_ENV=production to enforce this.
 *
 * Throws `Error('<field>: ...')` when the URL resolves to a blocked range.
 */
export async function assertOllamaUrlSafe(
  baseUrl: string,
  field = 'ollamaBaseUrl',
): Promise<void> {
  if (process.env.NODE_ENV !== 'production') return;
  await assertPublicUrlAsync(baseUrl, field);
}
