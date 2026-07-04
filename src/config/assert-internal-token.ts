/**
 * XC-jwt-cors-cookies-F6: fail fast at boot when EVAL_INTERNAL_TOKEN is missing
 * in a deployed environment.
 *
 * The InternalGuard already fails CLOSED at request time (401 on every request
 * when the token is unset) — so this is NOT an auth bypass. The problem it fixes
 * is operational: without a boot-time check, a deploy that forgets the token
 * boots "healthy", passes the k8s/System-Health probes (which are public), then
 * 401s 100% of svc-proxied traffic — deferring detection of the misconfig from
 * boot to first traffic. Mirrors svc's SVC_INTERNAL_TOKEN fail-fast and the
 * sse-gateway's validateSvcInternalToken.
 *
 * Dev (`NODE_ENV` unset / `development` / `test`) is exempt: `start:dev` exports
 * a known dev token, and unit/e2e harnesses set their own — a hard requirement
 * would only get in the way locally.
 */
const DEPLOYED_ENVS = new Set(['production', 'staging']);

/**
 * True when running in a deployed environment (production or staging). The
 * single source of truth for "is this a real deploy?" — used by both the
 * internal-token boot check and the Swagger mount gate (EVALSVC-SEC-004) so a
 * new deployed env only has to be added here.
 */
export function isDeployedEnv(
  nodeEnv: string | undefined = process.env.NODE_ENV,
): boolean {
  return DEPLOYED_ENVS.has(nodeEnv ?? '');
}

export function assertEvalInternalToken(
  nodeEnv: string | undefined = process.env.NODE_ENV,
  token: string | undefined = process.env.EVAL_INTERNAL_TOKEN,
): void {
  if (!DEPLOYED_ENVS.has(nodeEnv ?? '')) return;
  if (!token || token.trim() === '') {
    throw new Error(
      'EVAL_INTERNAL_TOKEN must be set in a deployed environment ' +
        `(NODE_ENV=${nodeEnv}). Without it the InternalGuard 401s every ` +
        'svc-proxied request while the pod still reports healthy.',
    );
  }
}
