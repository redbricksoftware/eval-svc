# Standalone Integration Guide (`@redbricksoftware/eval-svc`)

`@redbricksoftware/eval-svc` is a **domain-agnostic LLM evaluation service**. It stores test cases (prompts, input data, expected outputs/rubrics, and target models), executes them asynchronously across Anthropic, OpenAI, Gemini, and Ollama via BullMQ workers, grades outputs programmatically or with an LLM judge, tracks token usage/cost, and streams live progress over SSE.

It has **zero KineticFlux domain or package dependencies**. Its companion packages are:

- **TypeScript SDK & proxy helpers:** `@redbricksoftware/eval-svc-sdk` (`github:redbricksoftware/eval-svc-sdk`)
- **Admin UI & React hooks:** `@redbricksoftware/eval-svc-ui` (`github:redbricksoftware/eval-svc-ui`)

---

## 1. Evaluation Modes & Providers

Supported `EvalTypeENUM` grading modes (defined in `@redbricksoftware/eval-svc-sdk/types`):

| Mode | Grading Method | Required Fields |
| --- | --- | --- |
| `JSON_EXACT` | Recursive deep equality | `expectedJson` |
| `JSON_SCHEMA_ONLY` | Recursive object key-set equality (no missing/extra keys) | `expectedJson` (object) |
| `JSON_REQUIRED_EXACT` | Subset match (all expected keys match exactly; extras allowed) | `expectedJson` (object) |
| `JSON_REQUIRED_CLOSE` | Required keys exist + LLM judge checks value equivalence | `expectedJson` (object), `evalPrompt` |
| `JSON_EXACT_SHAPE_CLOSE` | Exact object shape + LLM judge checks value equivalence | `expectedJson` (object), `evalPrompt` |
| `RUBRIC` | LLM judge scores raw text against checklist requirements | `evalPrompt` |
| `TEXT_CLOSE` | LLM judge compares raw text against a gold reference | `expectedText` (optional `evalPrompt`) |

Supported `EvalProviderENUM` providers: `ANTHROPIC`, `OPENAI`, `GEMINI`, `OLLAMA`.

---

## 2. Infrastructure & Configuration

### Prerequisites
- **Node.js >= 20** (ESM, `"type": "module"`)
- **PostgreSQL** (dedicated database, e.g. `eval_svc`)
- **Redis** (required for BullMQ queues & workers; supports `REDIS_TLS=true`)

### Required Environment Variables

| Variable | Description |
| --- | --- |
| `EVAL_ENCRYPTION_KEY` | 64-char hex (32-byte) AES-256-GCM key (`openssl rand -hex 32`) used to encrypt provider API keys at rest. **Service refuses to boot if missing or malformed.** |
| `EVAL_INTERNAL_TOKEN` | Shared bearer secret protecting all non-health endpoints. `InternalGuard` **fails closed** in all environments if unset. |
| `DB_HOST`, `DB_PORT`, `DB_USER`, `DB_PASSWORD`, `DB_NAME` | Postgres connection. Migrations-only (`synchronize: false`). |
| `REDIS_HOST`, `REDIS_PORT`, `REDIS_PASSWORD` | Redis connection for BullMQ (discrete vars, **not** `REDIS_URL`). |

### Seed-Only First-Boot Environment Variables
Read **once** on initial install when the singleton `eval_settings` row does not yet exist (`StartupSettingsSeeder`). Afterwards, manage settings via `GET /settings` and `PATCH /settings` (or the `eval-svc-ui` Settings page):

- `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`
- `OLLAMA_BASE_URL` (default `http://localhost:11434`)
- `JUDGE_MODEL_PROVIDER` (default `ANTHROPIC`)
- `JUDGE_MODEL_ID` (default `claude-sonnet-5-6`)

### Optional Tuning & Observability

| Variable | Default | Notes |
| --- | --- | --- |
| `PORT` | `3002` | HTTP listen port |
| `EVAL_GLOBAL_PREFIX` | *(empty)* | Set if mounted under a global path prefix so public health bypass matches correctly |
| `BULL_PREFIX` | `eval-svc` | Namespaces BullMQ keys when sharing Redis with other services |
| `REDIS_TLS` | `false` | Set `true` for TLS-enabled managed Redis |
| `EVAL_HARD_CEILING_MAX_USD` | `50` | Pre-flight per-model estimated cost ceiling |
| `EVAL_CELL_CONCURRENCY` | `4` | Per-provider BullMQ worker concurrency |
| `EVAL_CELL_TIMEOUT_MS` | `60000` | Per-cell provider timeout (ms) |
| `EVAL_MAX_OUTPUT_TOKENS` | `16000` | Output token cap across providers (thinking included) |
| `DB_STATEMENT_TIMEOUT_MS` | `30000` | Postgres statement timeout (ms) |
| `DB_CONNECT_TIMEOUT_MS` | `10000` | Postgres pool connect timeout (ms) |
| `EVAL_DISABLE_WORKERS` | `false` | Disable BullMQ worker registration (used in e2e tests) |
| `TOKEN_SVC_BASE_URL`, `TOKEN_SVC_ADMIN_KEY` | *(blank)* | Optional live catalog/pricing endpoint (see §4) |
| `OTEL_ENABLED`, `OTEL_EXPORTER_OTLP_ENDPOINT` | `false` | Optional OpenTelemetry gRPC trace export |

### Docker Quickstart

Pull the prebuilt multi-arch image (`linux/amd64` + `linux/arm64`) from GitHub Container Registry:

```bash
docker pull ghcr.io/redbricksoftware/eval-svc:latest
```

Images are published when a version is tagged: `1.2.3`, `1.2`, and `latest` for the newest version that is not a test version such as `1.2.3-rc.1`. To see which commit and workflow an image was made from:

```bash
gh attestation verify oci://ghcr.io/redbricksoftware/eval-svc:latest --repo redbricksoftware/eval-svc
```

Or build and run the full stack locally with Postgres and Redis:

```bash
export EVAL_ENCRYPTION_KEY=$(openssl rand -hex 32)
export EVAL_INTERNAL_TOKEN=$(openssl rand -hex 32)
docker compose up -d --build
docker compose run --rm eval-svc node node_modules/typeorm/cli.js migration:run -d dist/data-source.js
curl -sf http://localhost:3002/readyz
```

### Database Migrations & Startup (Local Node)

```bash
npm install
npm run build
npm run migration:run     # applies all pending migrations (DB_NAME must exist)
npm run start:prod        # node --import ./dist/instrument.js dist/main.js
```

---

## 3. Host Reverse Proxy Contract (Required)

`eval-svc` intentionally has **no end-user auth/RBAC** and **no CORS** (`src/main.ts`). Do **not** expose it directly to browsers.

### Recommended: Use `@redbricksoftware/eval-svc-sdk/proxy`

```ts
// Express / NestJS / Fastify (raw)
import { createNodeProxyHandler } from '@redbricksoftware/eval-svc-sdk/proxy';

app.use(
  '/admin/eval-svc',
  requireAdmin,
  createNodeProxyHandler({
    baseUrl: process.env.EVAL_SVC_URL!,
    internalToken: process.env.EVAL_INTERNAL_TOKEN!,
    stripPrefix: '/admin/eval-svc',
    getUserId: (req) => req.user?.id,
  }),
);
```

For Next.js App Router / Remix / Edge runtimes, use `createFetchProxyHandler` from `@redbricksoftware/eval-svc-sdk/proxy`. For backend scripts or CI eval gates, use `createEvalSvcClient` from `@redbricksoftware/eval-svc-sdk`.

### Proxy Responsibilities
1. **Authenticate & authorize** callers (admin/internal role only).
2. **Strip the mount prefix** (e.g. `/admin/eval-svc/*` → `/*`).
3. **Inject internal auth:** set `Authorization: Bearer <EVAL_INTERNAL_TOKEN>`, replacing any inbound `Authorization` header.
4. **Do not forward cookies.** Optionally forward `X-Kf-User-Id: <uuid>` for audit fields (`createdBy`, `updatedBy`, `triggeredByUserId`). `UserIdHeaderPipe` enforces RFC-4122 UUID format — omit/empty becomes `null`, non-UUID returns `400`.
5. **Block `/internal/*`:** after URL-decoding and normalizing the path (collapsing `//` and `..`), reject `/internal` and `/internal/*` with `403`. This prevents external access to `/internal/mcp/*`.
6. **Stream SSE on `GET /runs/:id/events`:**
   - Apply a connect timeout only — **no read/body timeout** for streaming responses.
   - Flush headers after upstream connects: `Content-Type: text/event-stream`, `Cache-Control: no-cache`, `Connection: keep-alive`, `X-Accel-Buffering: no`.
   - Emit `: ping\n\n` comment heartbeats every ~25s so load balancers with 60s idle timeouts do not drop quiet streams.
   - Abort/destroy the upstream stream when the client disconnects.
   - Consider enforcing a max concurrent SSE connection cap (returning `429`).
7. **Swagger:** mounted automatically at `/docs` only in non-deployed environments (`NODE_ENV` = `development` or `test`).

### REST & SSE Surface

| Method | Path | Purpose | Auth |
| --- | --- | --- | --- |
| `GET` | `/healthz`, `/health`, `/readyz` | Liveness / readiness probes (DB + Redis) | Public |
| `GET` | `/test-cases` | List test cases (cursor pagination, `tags`, `search`, `evalType`, `enabledOnly`) | Bearer token |
| `POST` | `/test-cases` | Create test case | Bearer token |
| `GET` | `/test-cases/:id` | Get test case | Bearer token |
| `PATCH` | `/test-cases/:id` | Update test case | Bearer token |
| `POST` | `/test-cases/:id/clone` | Clone test case under a new name | Bearer token |
| `DELETE` | `/test-cases/:id` | Delete test case (`204`) | Bearer token |
| `POST` | `/test-cases/:id/run` | Trigger eval run (`202`, returns `{ runId }`) | Bearer token |
| `GET` | `/test-cases/:id/runs` | Paginated run history | Bearer token |
| `GET` | `/test-cases/:id/runs/latest` | Latest run or `null` (`200`) | Bearer token |
| `GET` | `/runs/latest?testCaseIds=a,b` | Batch latest run per test case (max 200 UUIDs) | Bearer token |
| `GET` | `/runs/:id` | Get run status & counters | Bearer token |
| `GET` | `/runs/:id/cells` | List run cells (filter by `status`, `provider`, `modelId`) | Bearer token |
| `GET` | `/runs/:id/cells/:cellId` | Get single cell | Bearer token |
| `POST` | `/runs/:id/cells` | Add a model cell to an existing run and enqueue it | Bearer token |
| `POST` | `/runs/:id/cells/:cellId/rerun` | Re-run a single cell | Bearer token |
| `GET` | `/runs/:id/events` | SSE stream (`run.snapshot`, `cell.status`, `cell.completed`, `run.completed`) | Bearer token |
| `GET` | `/catalog/models` | List configured providers and model menus | Bearer token |
| `POST` | `/catalog/ollama/refresh` | Force-refresh Ollama `/api/tags` cache (`204`) | Bearer token |
| `GET` | `/settings` | Read settings (booleans only, never raw keys) | Bearer token |
| `PATCH` | `/settings` | Partial-update judge model, Ollama URL, or API keys (`null` clears) | Bearer token |

---

## 4. Model Catalog & Pricing Without a Catalog Service

`TOKEN_SVC_BASE_URL` and `TOKEN_SVC_ADMIN_KEY` are **optional**.

When either is unset (or unreachable), `eval-svc` falls back to:
- `STATIC_ANTHROPIC_MODELS`, `STATIC_OPENAI_MODELS`, `STATIC_GEMINI_MODELS` in `src/catalog/catalog.service.ts`
- `COST_RATES` in `src/costCalculator/cost-rates.ts`
- Live Ollama discovery via `<ollamaBaseUrl>/api/tags`

> **Important fail-closed gotcha:** For any non-Ollama model, `rateFor()` returns `null` if the `modelId` is absent from `COST_RATES`, and `DryRunCostGuard` **refuses to start the run**.

Choose one of two standalone approaches:
- **Option A — Static table:** Update `STATIC_*_MODELS` in `src/catalog/catalog.service.ts`, matching entries in `COST_RATES` (`src/costCalculator/cost-rates.ts`), and optionally `JUDGE_MODEL_ID` (env var or `src/settings/startup-settings-seeder.service.ts`).
- **Option B — Compatible catalog endpoint:** Set `TOKEN_SVC_BASE_URL` and `TOKEN_SVC_ADMIN_KEY` to your own service implementing:
  ```
  GET /v1/catalog/models?llm=<anthropic|openai|google|ollama>
  Header: x-admin-key: <TOKEN_SVC_ADMIN_KEY>
  ```
  Returning:
  ```json
  {
    "items": [
      {
        "slug": "claude-sonnet-5-6",
        "displayName": "Claude Sonnet 5.6",
        "isActive": true,
        "currentPrice": {
          "inputMicroCentsPerToken": "200",
          "outputMicroCentsPerToken": "1000",
          "cacheReadMicroCentsPerToken": "10"
        }
      }
    ]
  }
  ```
  Units: `1 micro-cent = 1e-8 USD`, so `USD per 1M tokens = Number(microCents) / 100`.

---

## 5. Known Architectural & Operational Constraints

- **Single-tenant:** There is no `orgId` or `projectId` column. One Postgres DB holds one `test_cases` table and one `eval_settings` singleton (shared API keys + judge model). Use `tags` for logical grouping, or deploy separate instances with distinct `DB_NAME` + `BULL_PREFIX`.
- **Single-replica only:** The SSE event bus (`src/sse/sse-event-bus.ts`) is an in-process RxJS `Map<runId, Subject>`. Run a single replica unless you replace it with a Redis pub/sub bus.
- **Single-turn live runs:** The production cell worker (`src/workers/eval-cell.worker.ts`) calls `driver.invoke()` with `tools: []`. The MCP tool-call loop (`src/llmMcpClient/cellLoop.ts`) is experimental/test-only and not wired into live runs.
- **Ollama SSRF guard:** `src/llmMcpClient/ollama-ssrf.guard.ts` blocks RFC-1918 private IPs in all environments and allows loopback (`127.0.0.1`/`::1`) only when `NODE_ENV` is `development` or `test`. In staging/production, Ollama must be reachable on a public IP/host unless you intentionally add an internal allowlist.

---

## 6. Copy-Paste Agent Prompt for Pickup Consumers

```text
You are integrating `@redbricksoftware/eval-svc` as a standalone LLM evaluation
service into this project. Read `STANDALONE.md` and `README.md` in `eval-svc`
first, then execute these steps:

1. Deployment & configuration:
   - Provision a dedicated Postgres database and Redis instance (or shared Redis
     with a unique `BULL_PREFIX`).
   - Configure `.env` with `EVAL_ENCRYPTION_KEY` (64-char hex),
     `EVAL_INTERNAL_TOKEN` (strong random secret), `DB_*`, `REDIS_*`, and
     seed-only provider keys / `JUDGE_MODEL_PROVIDER` / `JUDGE_MODEL_ID`.
   - Run `npm install && npm run build && npm run migration:run` and verify
     `GET /readyz` returns `{ "status": "ok" }`.
   - Deploy as a single replica (in-process SSE event bus).

2. Model catalog & pricing (standalone, no token-svc):
   - Check the model IDs this project will evaluate and verify they exist in
     BOTH `src/catalog/catalog.service.ts` (`STATIC_*_MODELS`) and
     `src/costCalculator/cost-rates.ts` (`COST_RATES`). Missing non-Ollama
     models fail closed pre-flight.
   - Alternatively, point `TOKEN_SVC_BASE_URL` / `TOKEN_SVC_ADMIN_KEY` at a
     compatible `GET /v1/catalog/models?llm=<slug>` endpoint.

3. Backend reverse proxy (do NOT expose eval-svc directly to browsers):
   - Install `@redbricksoftware/eval-svc-sdk` and mount
     `createNodeProxyHandler` (Express/NestJS/Fastify) or
     `createFetchProxyHandler` (Next.js/Remix/Edge) from
     `@redbricksoftware/eval-svc-sdk/proxy` behind an admin-only auth guard.
   - Optionally use `createEvalSvcClient` from `@redbricksoftware/eval-svc-sdk`
     for CI eval gates or backend automation.

4. Verification:
   - Confirm unauthenticated requests to the proxy return 401/403.
   - Confirm requests to `/internal/mcp/...` through the proxy return 403.
   - Smoke-test creating a `JSON_EXACT` test case, triggering a run, streaming
     `GET /runs/:id/events` to `run.completed`, and reading `GET /runs/:id/cells`.
```
