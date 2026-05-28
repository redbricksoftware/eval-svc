import { assertPublicUrlAsync } from '@kineticflux/shared-dto/network';

/**
 * SSRF guard for the admin-configurable Ollama baseUrl. Runs immediately
 * before every server-to-server fetch against that URL (discovery, catalog,
 * judge, cell worker) so DNS-rebinding between the settings write and the run
 * is caught at request time, not just at admin-update time.
 *
 * Prod-only, same convention as svc `listOllamaModels` and
 * `installMissingOrgFilterGuard` (CLAUDE.md): the dominant local workflow runs
 * Ollama on `localhost:11434`, which resolves to a loopback IP the shared
 * resolver always blocks. Outside production every hostname passes so dev keeps
 * working; in production the full resolver runs — it normalizes numeric IPv4 /
 * IPv4-mapped IPv6, resolves DNS, and rejects loopback + every RFC-1918 /
 * link-local / metadata range (closing the DNS-rebinding window).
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
