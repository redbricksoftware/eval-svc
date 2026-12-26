# eval-svc Admin Configuration MCP Server Design

**Date:** 2026-12-25  
**Status:** Implemented (Track B)  
**Scope:** External administrative Model Context Protocol (MCP) server under `src/mcp/`

## 1. Purpose & Separation of Concerns

`eval-svc` already hosts an **internal** MCP server under `src/llmMcpClient/mcpServer/` that runs inside individual evaluation executions as a per-run tool-call loop for models under test.

The new **external** Admin Configuration MCP Server under `src/mcp/` is completely separate:
- Built on `@nestjs/mcp` (`Streamable HTTP` at `/v1/mcp`, stateless per request).
- Exposes administrative operations for test cases, triggers, suites, runs, run cells, provider settings, model catalog, and standalone MCP API keys (`eval_svc_*` tools).
- Disabled by default; enabled via `EVAL_MCP_ENABLED=true`.
- Never modifies or interferes with `src/llmMcpClient/mcpServer/`.

## 2. 3-Layer Pluggable Authentication & RBAC Model

Authentication is resolved by `EvalMcpAuthService` (implementing `@nestjs/mcp`'s `McpTokenVerifier`) according to `MCP_AUTH_MODE` (`auto` | `custom` | `oauth` | `standalone`, default `auto`). Every mode **fails closed**.

| Layer | Trigger | Mechanism | Principal Source |
|---|---|---|---|
| **1. Custom Injected Validator** | DI token `MCP_AUTH_VALIDATOR` provided | Calls `validator.validate(req)` | Returned `McpPrincipal` |
| **2. OAuth 2.1 / OIDC Resource Server** | `MCP_OAUTH_ISSUER` configured (and `MCP_OAUTH_RESOURCE` for RFC 9728 metadata) | `JwksJwtVerifier` verifies asymmetric JWT (`RS256/384/512`, `ES256/384/512`, `EdDSA`) via Node `node:crypto` + cached JWKS | `sub` -> `actorId`; `scope`/`scp` + `role` claims -> scopes |
| **3. Standalone RBAC API Keys + Internal Token** | Bearer token `eval_mcp_*` or `EVAL_INTERNAL_TOKEN` | `eval_api_keys` table (SHA-256 digest lookup + salted `scrypt` + `timingSafeEqual`, 30s bounded cache) or constant-time SHA-256 compare against `EVAL_INTERNAL_TOKEN` | API key metadata (`apiKey:<id>`) or `internal-token` (restricted to `eval:read` when `MCP_EVAL_READONLY=true`) |

In `auto` mode, resolution runs in order: (1) injected `MCP_AUTH_VALIDATOR` -> (2) OAuth JWT if `MCP_OAUTH_ISSUER` is configured and bearer token has 3 dot-separated segments -> (3) standalone API key / `EVAL_INTERNAL_TOKEN`.

### RFC 9728 Protected Resource Metadata

When both `MCP_OAUTH_ISSUER` and `MCP_OAUTH_RESOURCE` are set, `EvalMcpModule` wires `@nestjs/mcp`'s native `auth` option (`McpAuthGate`), automatically exposing `/.well-known/oauth-protected-resource` and `/.well-known/oauth-protected-resource/v1/mcp` and returning RFC 6750/9728 `WWW-Authenticate` challenges on HTTP 401/403.

### `InternalGuard` Delegation

- When `EVAL_MCP_ENABLED !== 'true'`, `InternalGuard` keeps 100% existing behavior for all HTTP routes and rejects `'mcp'` execution contexts.
- When `EVAL_MCP_ENABLED === 'true'`, `InternalGuard` delegates `/v1/mcp` (respecting `EVAL_GLOBAL_PREFIX`) and `/.well-known/oauth-protected-resource*` to `@nestjs/mcp`'s `McpAuthGate` / `EvalMcpScopeGuard`, and allows `'mcp'` contexts whose tool classes enforce `EvalMcpScopeGuard`.
- All existing REST endpoints and `'ai'` execution contexts remain unchanged and synchronous.

## 3. Scope Taxonomy & Role Mapping

Scopes (`EVAL_MCP_SCOPES`):
- `eval:read` — read test cases, suites, runs, cells, sanitized settings, and catalog
- `eval:write` — create/update/clone/delete test cases, trigger runs, rerun/add cells, refresh Ollama models
- `eval:admin` — rotate/revoke webhook tokens, update settings/provider keys, test provider connections, manage MCP API keys

Default role mapping (`ROLE_TO_SCOPES`):
- `viewer` -> `['eval:read']`
- `operator` -> `['eval:read', 'eval:write']`
- `admin` -> `['eval:read', 'eval:write', 'eval:admin']`

`EVAL_TOOL_SCOPE_REGISTRY` explicitly maps every `eval_svc_*` tool to its required scopes. Both `tools/list` (`filter`) and `tools/call` (`EvalMcpScopeGuard`) enforce the registry — any unregistered tool fails closed with `ForbiddenException`.

## 4. Tool Inventory (`eval_svc_*`)

- **Test Cases & Triggers (8):** `eval_svc_list_test_cases`, `eval_svc_get_test_case`, `eval_svc_create_test_case`, `eval_svc_update_test_case`, `eval_svc_clone_test_case`, `eval_svc_delete_test_case`, `eval_svc_rotate_webhook_token`, `eval_svc_revoke_webhook_token`
- **Suites (1):** `eval_svc_get_suites_summary`
- **Runs & Cells (8):** `eval_svc_trigger_run`, `eval_svc_list_latest_runs`, `eval_svc_list_runs_for_test_case`, `eval_svc_get_run`, `eval_svc_list_run_cells`, `eval_svc_get_run_cell`, `eval_svc_rerun_cell`, `eval_svc_add_run_cell`
- **Settings & Providers (3):** `eval_svc_get_settings`, `eval_svc_update_settings`, `eval_svc_test_provider`
- **Catalog (2):** `eval_svc_get_catalog`, `eval_svc_refresh_ollama_models`
- **API Keys (3):** `eval_svc_list_api_keys`, `eval_svc_create_api_key`, `eval_svc_revoke_api_key`

## 5. Direct-Execution Safety Model

- **Tool annotations:** Read-only tools declare `readOnlyHint: true`; deleting/revoking tools declare `destructiveHint: true`; idempotent revokes declare `idempotentHint: true`.
- **`dryRun` support:** `eval_svc_delete_test_case`, `eval_svc_trigger_run`, and `eval_svc_update_settings` accept `dryRun?: boolean` to preview impact without mutating state or enqueueing jobs.
- **Actor stamping:** Mutating test-case/trigger/run tools stamp `principal.actorId` into `createdBy`, `updatedBy`, or `triggeredByUserId`.
- **Fail-closed registry:** Unlisted tools are denied in both discovery and execution.

## 6. Secret Redaction & Audit Logging

- **Output sanitizer (`src/mcp/mcp-output-sanitizer.ts`):** Recursively redacts secret field names (`anthropicApiKey`, `openaiApiKey`, `geminiApiKey`, `apiKey`, `authSecret`, `webhookSecret`, `webhookToken`, `secret`, `password`, `privateKey`, `keyHash`, `keyDigest`, `accessToken`, `refreshToken`, `plaintext`, `token`, and `*apikey`/`*secret`/`*password` suffixes) and credential patterns (`eval_mcp_*`, `tok_admin_*`, `tok_live_*`, `sk-*`, `Bearer ...`). Preserves benign numeric/boolean metrics (`tokensIn`, `tokensOut`, `totalTokens`, `maxTokens`, `hasAnthropicKey`, `hasOpenaiKey`, `hasGeminiKey`, `webhookConfigured`). Handles circular references safely.
- **Opt-in one-time secret return:** `eval_svc_rotate_webhook_token` (`returnPlaintextToken`, default `false`) and `eval_svc_create_api_key` (`returnPlaintextKey`, default `false`) only expose the newly minted value via the explicit top-level `ALLOW_ONE_TIME_PLAINTEXT` symbol when opted in.
- **Audit interceptor (`src/mcp/eval-mcp-audit.interceptor.ts`):** Sanitizes every MCP tool response and emits structured `mcp.tool.call` logs with `{ transport: 'mcp', tool, actorId, authMode, role, apiKeyId, dryRun, ok, durationMs }` (plus sanitized error message on failure). Raw inputs and outputs are never logged.

## 7. Standalone API Key Storage (`eval_api_keys`)

Migration `1779970000000-eval-api-keys.ts` creates `eval_api_keys` with partial unique indexes on `name` and `key_digest` where `revoked_at IS NULL`, plus a partial lookup index on `key_prefix`. REST management endpoints under `/api-keys` (`GET`, `POST` with `Cache-Control: no-store`, `DELETE /:id`) are protected by `InternalGuard` and allow provisioning keys before enabling `EVAL_MCP_ENABLED=true`.
