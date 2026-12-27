import { SetMetadata } from '@nestjs/common';

export type EvalMcpScope = 'eval:read' | 'eval:write' | 'eval:admin';

export const EVAL_MCP_SCOPES: readonly EvalMcpScope[] = [
  'eval:read',
  'eval:write',
  'eval:admin',
] as const;

export type EvalMcpRole = 'viewer' | 'operator' | 'admin';

export const EVAL_MCP_ROLES: readonly EvalMcpRole[] = [
  'viewer',
  'operator',
  'admin',
] as const;

export const ROLE_TO_SCOPES: Readonly<
  Record<EvalMcpRole, readonly EvalMcpScope[]>
> = {
  viewer: ['eval:read'],
  operator: ['eval:read', 'eval:write'],
  admin: ['eval:read', 'eval:write', 'eval:admin'],
};

export interface McpPrincipal {
  actorId: string;
  authMode: 'custom' | 'oauth' | 'api_key';
  role: string;
  scopes: ReadonlySet<string>;
  apiKeyId?: string;
}

export interface McpRequestLike {
  headers?: Record<string, string | string[] | undefined>;
  url?: string;
  method?: string;
  mcpPrincipal?: McpPrincipal;
}

export interface McpAuthValidator {
  validate(
    req: McpRequestLike,
  ): McpPrincipal | null | undefined | Promise<McpPrincipal | null | undefined>;
}

export const MCP_AUTH_VALIDATOR = Symbol('MCP_AUTH_VALIDATOR');

export const MCP_REQUIRED_SCOPES_KEY = 'mcp:required_scopes';

export function McpScopes(
  ...scopes: EvalMcpScope[]
): MethodDecorator & ClassDecorator {
  return SetMetadata(MCP_REQUIRED_SCOPES_KEY, scopes);
}

/**
 * Explicit registry mapping every external admin MCP tool (`eval_svc_*`) to
 * the scope(s) required to list and invoke it. Any tool missing from this
 * registry fails closed in both `tools/list` filtering and `EvalMcpScopeGuard`.
 */
export const EVAL_TOOL_SCOPE_REGISTRY: ReadonlyMap<
  string,
  readonly EvalMcpScope[]
> = new Map<string, readonly EvalMcpScope[]>([
  // Test Cases & Triggers (8)
  ['eval_svc_list_test_cases', ['eval:read']],
  ['eval_svc_get_test_case', ['eval:read']],
  ['eval_svc_create_test_case', ['eval:write']],
  ['eval_svc_update_test_case', ['eval:write']],
  ['eval_svc_clone_test_case', ['eval:write']],
  ['eval_svc_delete_test_case', ['eval:write']],
  ['eval_svc_rotate_webhook_token', ['eval:admin']],
  ['eval_svc_revoke_webhook_token', ['eval:admin']],
  // Suites (1)
  ['eval_svc_get_suites_summary', ['eval:read']],
  // Runs & Cells (8)
  ['eval_svc_trigger_run', ['eval:write']],
  ['eval_svc_list_latest_runs', ['eval:read']],
  ['eval_svc_list_runs_for_test_case', ['eval:read']],
  ['eval_svc_get_run', ['eval:read']],
  ['eval_svc_list_run_cells', ['eval:read']],
  ['eval_svc_get_run_cell', ['eval:read']],
  ['eval_svc_rerun_cell', ['eval:write']],
  ['eval_svc_add_run_cell', ['eval:write']],
  // Settings & Providers (3)
  ['eval_svc_get_settings', ['eval:read']],
  ['eval_svc_update_settings', ['eval:admin']],
  ['eval_svc_test_provider', ['eval:admin']],
  // Catalog (2)
  ['eval_svc_get_catalog', ['eval:read']],
  ['eval_svc_refresh_ollama_models', ['eval:write']],
  // API Keys (3)
  ['eval_svc_list_api_keys', ['eval:admin']],
  ['eval_svc_create_api_key', ['eval:admin']],
  ['eval_svc_revoke_api_key', ['eval:admin']],
  // Attachments (2)
  ['eval_svc_upload_attachment', ['eval:write']],
  ['eval_svc_get_attachment_metadata', ['eval:read']],
]);

export function isEvalMcpScope(value: string): value is EvalMcpScope {
  return (EVAL_MCP_SCOPES as readonly string[]).includes(value);
}

export function isEvalMcpRole(value: string): value is EvalMcpRole {
  return (EVAL_MCP_ROLES as readonly string[]).includes(value);
}

export function expandRoleScopes(role: string): readonly EvalMcpScope[] {
  if (isEvalMcpRole(role)) {
    return ROLE_TO_SCOPES[role];
  }
  return [];
}

export function isPrincipalAuthorizedForScopes(
  principal: McpPrincipal | null | undefined,
  requiredScopes: readonly string[] | undefined,
): boolean {
  if (!principal || !requiredScopes || requiredScopes.length === 0) {
    return false;
  }
  return requiredScopes.every((scope) => principal.scopes.has(scope));
}
