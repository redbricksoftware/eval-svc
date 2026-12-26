# eval-svc Admin MCP Server Setup Guide

The `eval-svc` Admin MCP Server exposes administrative tools (`eval_svc_*`) over Streamable HTTP at `/v1/mcp`. It is disabled by default and enabled with `EVAL_MCP_ENABLED=true`.

> Note: This server lives under `src/mcp/` and is separate from `src/llmMcpClient/mcpServer/`, which runs per-eval-run internal tool loops.

## Environment Variables

| Variable | Default | Description |
|---|---|---|
| `EVAL_MCP_ENABLED` | `false` | Set to `true` to mount `/v1/mcp` and delegate MCP paths past `InternalGuard`. |
| `MCP_AUTH_MODE` | `auto` | One of `auto`, `custom`, `oauth`, `standalone`. Always fails closed. |
| `MCP_OAUTH_ISSUER` | — | OIDC / OAuth 2.1 issuer URL (enables JWKS verification and RFC 9728 metadata when paired with `MCP_OAUTH_RESOURCE`). |
| `MCP_OAUTH_RESOURCE` | — | Canonical URL of this MCP endpoint (e.g. `https://eval.example.com/v1/mcp`). |
| `MCP_OAUTH_AUDIENCE` | — | Optional explicit JWT `aud` value (defaults to matching `MCP_OAUTH_RESOURCE` when set). |
| `MCP_OAUTH_JWKS_URI` | `<issuer>/.well-known/jwks.json` | Override JWKS URL. |
| `MCP_OAUTH_SCOPES_CLAIM` | `scope` | JWT claim holding space-delimited or array scopes (falls back to `scp`). |
| `MCP_OAUTH_ROLE_CLAIM` | `role` | JWT claim holding role (`viewer`, `operator`, `admin`) used if scopes claim is absent. |
| `EVAL_INTERNAL_TOKEN` | — | Existing shared internal token; accepted as admin in standalone/auto mode. |
| `MCP_EVAL_READONLY` | `false` | When `true`, restricts `EVAL_INTERNAL_TOKEN` MCP access to `eval:read`. |

## Authentication Modes

### 1. OAuth 2.1 / OIDC (Recommended for Production)

```bash
export EVAL_MCP_ENABLED=true
export MCP_AUTH_MODE=oauth
export MCP_OAUTH_ISSUER=https://idp.example.com
export MCP_OAUTH_RESOURCE=https://eval.example.com/v1/mcp
```

RFC 9728 protected resource metadata is automatically served at:
- `/.well-known/oauth-protected-resource`
- `/.well-known/oauth-protected-resource/v1/mcp`

Supported JWT algorithms: `RS256`, `RS384`, `RS512`, `ES256`, `ES384`, `ES512`, `EdDSA`.

### 2. Custom NestJS Validator Injection

Provide the `MCP_AUTH_VALIDATOR` token when integrating `EvalMcpModule` inside a larger NestJS host:

```ts
EvalMcpModule.register({
  enabled: true,
  authValidator: {
    async validate(req) {
      // Return McpPrincipal or null
      return null;
    },
  },
});
```

### 3. Standalone RBAC API Keys

Run migrations first so `eval_api_keys` exists, then provision a key via the `InternalGuard`-protected REST endpoint (works even before flipping `EVAL_MCP_ENABLED=true`):

```bash
curl -X POST http://localhost:3002/api-keys \
  -H "Authorization: Bearer $EVAL_INTERNAL_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"name":"ci-operator","role":"operator"}'
```

Roles map to default scopes:
- `viewer`: `eval:read`
- `operator`: `eval:read`, `eval:write`
- `admin`: `eval:read`, `eval:write`, `eval:admin`

## Client Configuration Examples

Replace `https://eval.example.com/v1/mcp` and `<TOKEN>` with your endpoint and `eval_mcp_...` key (or OAuth configuration).

### Antigravity

```json
{
  "mcpServers": {
    "eval-svc": {
      "serverUrl": "https://eval.example.com/v1/mcp",
      "headers": {
        "Authorization": "Bearer <TOKEN>"
      }
    }
  }
}
```

### Claude Desktop / Claude Code

```json
{
  "mcpServers": {
    "eval-svc": {
      "type": "http",
      "url": "https://eval.example.com/v1/mcp",
      "headers": {
        "Authorization": "Bearer <TOKEN>"
      }
    }
  }
}
```

### Cursor

```json
{
  "mcpServers": {
    "eval-svc": {
      "url": "https://eval.example.com/v1/mcp",
      "headers": {
        "Authorization": "Bearer <TOKEN>"
      }
    }
  }
}
```

### Gemini CLI

```json
{
  "mcpServers": {
    "eval-svc": {
      "httpUrl": "https://eval.example.com/v1/mcp",
      "headers": {
        "Authorization": "Bearer <TOKEN>"
      }
    }
  }
}
```
