<h1 align="center">@redbricksoftware/eval-svc</h1>

<p align="center">
  Standalone LLM evaluation service for running multi-provider text and vision test cases, scoring outputs programmatically or via LLM judge, and tracking per-cell tokens, latency, and cost.
</p>

<p align="center">
  <a href="https://github.com/redbricksoftware/eval-svc/blob/main/package.json"><img src="https://img.shields.io/github/package-json/v/redbricksoftware/eval-svc?color=0ea5e9&label=version" alt="Version" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/redbricksoftware/eval-svc?color=22c55e" alt="License" /></a>
  <a href="https://github.com/redbricksoftware/eval-svc/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/redbricksoftware/eval-svc/ci.yml?branch=main&label=build" alt="Build Status" /></a>
  <img src="https://img.shields.io/badge/Docker-amd64%20%7C%20arm64-2496ED?logo=docker&logoColor=white" alt="Docker multi-arch" />
  <a href="https://github.com/sponsors/redbricksoftware"><img src="https://img.shields.io/badge/Sponsor-GitHub%20Sponsors-ea4aaa?logo=githubsponsors&logoColor=white" alt="Sponsor RedBrick Software" /></a>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/NestJS-12-E0234E?logo=nestjs&logoColor=white" alt="NestJS 12" />
  <img src="https://img.shields.io/badge/TypeScript-6-3178C6?logo=typescript&logoColor=white" alt="TypeScript 6" />
  <img src="https://img.shields.io/badge/PostgreSQL-TypeORM-4169E1?logo=postgresql&logoColor=white" alt="PostgreSQL and TypeORM" />
  <img src="https://img.shields.io/badge/Redis-BullMQ-DC382D?logo=redis&logoColor=white" alt="Redis and BullMQ" />
  <img src="https://img.shields.io/badge/Providers-Anthropic%20%7C%20OpenAI%20%7C%20Gemini%20%7C%20Ollama-0d9488" alt="LLM Providers" />
</p>

[![M8ven Score](https://m8ven.ai/badge/mcp/redbricksoftware/eval-svc)](https://m8ven.ai/mcp/redbricksoftware/eval-svc?s=readme)

<p align="center">
  <a href="#standalone--external-use">Standalone Setup</a> ·
  <a href="#architecture-at-a-glance">Architecture</a> ·
  <a href="#required-environment">Environment</a> ·
  <a href="#database-setup-migrations-only">Database</a> ·
  <a href="#license">License</a>
</p>

- **NestJS 12**, native ESM (`"type": "module"`, `module: nodenext` — every
  relative import ends in `.js`).
- **Admin-only / internal-token protected.** Never reached directly from the
  browser — put an authenticated backend proxy in front of it (e.g.
  `/admin/eval-svc/*`). The `InternalGuard` (bearer `EVAL_INTERNAL_TOKEN`) fails
  closed on every request except the liveness/readiness probes.
- **Persistence:** own Postgres database (default `kineticflux_eval`), own Redis
  namespace (BullMQ queues prefixed by `BULL_PREFIX`, default `eval-svc`).
- **Listens on `:3002`** (`PORT`).
- **Companion packages:** [`@redbricksoftware/eval-svc-sdk`](https://github.com/redbricksoftware/eval-svc-sdk)
  and [`@redbricksoftware/eval-svc-ui`](https://github.com/redbricksoftware/eval-svc-ui).

## Standalone & External Use

This service is **fully standalone and domain-agnostic** — it has zero
KineticFlux package or domain dependencies and ships with a `Dockerfile`,
`docker-compose.yml`, and a prebuilt multi-arch container image at
`ghcr.io/redbricksoftware/eval-svc:latest` (`linux/amd64` + `linux/arm64`).
Images are published when a version is tagged; `latest` is the newest release.

See **[`STANDALONE.md`](./STANDALONE.md)** for the complete setup guide:
Docker quickstart, infrastructure & env vars, using
[`@redbricksoftware/eval-svc-sdk`](https://github.com/redbricksoftware/eval-svc-sdk)
(typed client + drop-in `./proxy` middleware), configuring model
catalogs/pricing without an external catalog service, REST/SSE route reference,
and operational constraints (single-tenant, single-replica SSE, Ollama SSRF
rules).

### Quick Agent Prompt (Pickup Consumers)

Paste this prompt into a coding agent inside the consuming project:

```text
Integrate `@redbricksoftware/eval-svc` as a standalone LLM evaluation service
into this project using its `STANDALONE.md` guide:
1. Run `eval-svc` via Docker (`docker compose up` or `Dockerfile`) with a
   dedicated Postgres database (`npm run migration:run`), Redis (unique
   `BULL_PREFIX`), `EVAL_ENCRYPTION_KEY`, `EVAL_INTERNAL_TOKEN`, and initial
   provider keys / judge defaults. Deploy as a single replica.
2. Verify all target non-Ollama model IDs exist in both
   `src/catalog/catalog.service.ts` (`STATIC_*_MODELS`) and
   `src/costCalculator/cost-rates.ts` (`COST_RATES`) — missing entries fail
   closed — or wire `TOKEN_SVC_BASE_URL` / `TOKEN_SVC_ADMIN_KEY` to a compatible
   `GET /v1/catalog/models?llm=<slug>` endpoint.
3. Install `@redbricksoftware/eval-svc-sdk` and mount its drop-in reverse proxy
   (`createNodeProxyHandler` for Express/Nest/Fastify or
   `createFetchProxyHandler` for Next.js/Edge from
   `@redbricksoftware/eval-svc-sdk/proxy`) behind an admin-only auth guard.
   Optionally use `createEvalSvcClient` for CI eval gates and scripts.
4. Smoke-test auth rejection (401/403), `/internal/*` blocking (403), and a full
   test-case -> run -> SSE `run.completed` -> cells round-trip.
```

## Architecture at a glance

- **REST + SSE** (`runs`, `test-cases`, `catalog`, `settings`, `health`). Run
  progress streams over `GET /runs/:id/events` (the event `type` is carried
  inside the JSON `data` payload, not only on the SSE `event:` line — see
  `src/sse/sse-event-bus.ts`).
- **Providers (drivers):** `@anthropic-ai/sdk` (Anthropic), `openai` Responses
  API (OpenAI), `@google/genai` (Gemini), and HTTP `fetch` (Ollama). One driver
  per `EvalProviderENUM`.
- **Live run path:** the cell worker (`src/workers/eval-cell.worker.ts`) calls
  `driver.invoke()` directly with `tools: []` — the model is never given a tool
  to call. It parses the raw JSON/text output and grades it with the
  `evaluator` (+ `judge` for close-match/rubric eval types). Per-cell cost and
  token usage are computed alongside the grade.
- **MCP server + client loop (`src/llmMcpClient/cellLoop.ts`, dry-run/experimental
  only):** spins up an in-process MCP server + client per cell so a model can
  actually perform a tool call, captured and scored the same way. This is
  **not** wired into the production cell worker — it is exercised only by
  `test/cell-loop.e2e-spec.ts` and unit tests, pending a future promotion to the
  live run path. Its captured tool call is graded by `evaluator`/`judge` alone
  — there is no separate field-rule validation service.
- **Crypto:** provider API keys are encrypted at rest with AES-256-GCM
  (`src/settings/crypto/eval-key-crypto.ts`), wire format `iv:tag:ct` (base64
  segments). They are never returned over the wire — the settings DTO exposes
  only `hasXKey` booleans.

### Single-instance / single-Postgres posture

eval-svc runs a **single Postgres and a single service instance**. There is no
read replica (the old `DB_READ_NAME` env was dead config and was removed), and
the SSE bus (`src/sse/sse-event-bus.ts`) is an in-process `Map<runId, Subject>`
that only works per-instance **by design**. A Redis-backed SSE bus (the runner's
pattern) and an actual read replica are revisited only when scale demands
horizontal eval-svc instances. See the header comment in `src/data-source.ts`.

## Required environment

Copy `.env.example` and fill in:

| Var | Required | Notes |
|---|---|---|
| `EVAL_ENCRYPTION_KEY` | **yes** | 64-char (32-byte) hex; `openssl rand -hex 32`. AES-256-GCM key for API keys at rest. Boot **fails fast** if unset or malformed. |
| `EVAL_INTERNAL_TOKEN` | **yes** | Shared secret for the svc-proxy → eval-svc internal channel. `InternalGuard` fails closed when unset. Must be set in `.env` or the process environment. |
| `DB_HOST` / `DB_PORT` / `DB_USER` / `DB_PASSWORD` / `DB_NAME` | yes | Postgres connection. `DB_NAME` defaults to `kineticflux_eval` (or `kineticflux_eval_test` under `NODE_ENV=test`). |
| `REDIS_HOST` / `REDIS_PORT` / `REDIS_PASSWORD` | **yes** | BullMQ/ioredis connection (default `localhost:6379`). Required — the cell + finalize queues will not work without a reachable Redis. |
| `BULL_PREFIX` | no | Namespaces every BullMQ key so a queue collision can't drain another service's jobs. Default `eval-svc`. |
| `PORT` | no | HTTP port, default `3002`. |
| `EVAL_DISABLE_WORKERS` | no | When `true`, the BullMQ worker processors are NOT registered. Set automatically for e2e (`test/e2e-setup.ts`) so suites don't boot real workers against shared Redis. |
| `JUDGE_MODEL_PROVIDER` / `JUDGE_MODEL_ID` | no | Seed-only defaults for the singleton settings row on first install. |
| `ANTHROPIC_API_KEY` / `OPENAI_API_KEY` / `GEMINI_API_KEY` / `OLLAMA_BASE_URL` | no | Seeded into `eval_settings` at first boot, then ignored — runtime reads/writes go through the settings page. |
| `EVAL_HARD_CEILING_MAX_USD` / `EVAL_CELL_CONCURRENCY` / `EVAL_CELL_TIMEOUT_MS` / `EVAL_MAX_OUTPUT_TOKENS` / `EVAL_MAX_TOOL_RESULT_BYTES` | no | Cost-guard + cell-loop knobs (see `.env.example`). |
| `TOKEN_SVC_BASE_URL` / `TOKEN_SVC_ADMIN_KEY` | no | **Live cost rates (H12 "Plan 3").** When **both** are set, the cost guard + cell-worker resolve per-model rates from token-svc's catalog (`GET <base>/v1/catalog/models?llm=<slug>`, `x-admin-key` auth), falling back to the hand-maintained table in `src/costCalculator/cost-rates.ts` for any model token-svc doesn't price. When either is blank, eval-svc uses the static table only — **no hard dependency on token-svc** (and it tolerates token-svc being down at runtime via a last-known-good cache). `TOKEN_SVC_ADMIN_KEY` must be an admin-scoped key minted in token-svc (`POST /v1/admin/api-keys`); token-svc runs on `:3001` in local dev. |
| `EVAL_JUDGE_FALLBACK_PROVIDER` / `EVAL_JUDGE_FALLBACK_MODEL` | no | Optional fallback judge used by `@nestjs/ai` `JudgeService` when the primary judge fails with a retryable/unavailable error (e.g. `OPENAI` / `gpt-4o-mini`). |

## Database setup (migrations-only)

eval-svc is **migrations-only** — `synchronize: false`, `migrationsRun: false`.
Run migrations explicitly; a missed `migration:run` surfaces as
`relation … does not exist` at first request (the boot-time pending-migration
check logs a loud WARN to catch this early).

```bash
# create the database, then:
npm run migration:run        # apply all pending migrations
npm run migration:revert     # roll back the latest
npm run migration:generate   # author a new migration from entity drift
```

## Run

```bash
npm install
npm run start:dev   # watch mode (reads .env)
npm run start:prod  # node --import ./dist/instrument.js dist/main.js (after `npm run build`)
```

## Tests

Both tiers connect to a real Postgres (`kineticflux_eval_test`) and to Redis.
The npm scripts export `NODE_ENV=test` + `DB_NAME=kineticflux_eval_test` (the
DB name resolves at import time, so it must be set before the DataSource loads).
e2e additionally sets `EVAL_DISABLE_WORKERS=true` via `test/e2e-setup.ts`.

```bash
# one-time: create the test DB, then migrate it
createdb kineticflux_eval_test
npm run migration:run        # against DB_NAME=kineticflux_eval_test

npm test            # unit tests
npm run test:e2e    # e2e (boots AppModule against a real DB; workers disabled)
npm run test:cov    # unit coverage
npm run test:chaos  # chaos smoke tier (Docker; see below)
```

The e2e suites drop + re-create the test DB schema in `beforeAll`. A central
fail-closed guard in `test/e2e-setup.ts` refuses to run unless
`DB_NAME=kineticflux_eval_test`, so a stray `.env` `DB_NAME=kineticflux_eval`
can never wipe the dev DB.

### Chaos smoke tier (RES-X-7)

`npm run test:chaos` boots `AppModule` against **testcontainers** Postgres +
Redis (its own ephemeral containers — never your local `:5432`/`:6379`) and then
severs Redis and restores it, to prove RES-EVAL-1 (a Redis blip no longer kills
the process via a listener-less BullMQ connection) and RES-EVAL-2 (`/readyz`
flips 503 → 200 when Redis returns) against a real ioredis reconnect. It runs
with `EVAL_DISABLE_WORKERS=false`, so all ten Queue+Worker Redis connections
exist. Needs a Docker daemon; has its own config (`jest.chaos.cjs`) and is
deliberately not part of `npm test` or `npm run test:e2e`. Details and the
database-safety argument: [`test/chaos/README.md`](test/chaos/README.md).

## Manual smoke test (Ollama)

The recipe below exercises the live run path — direct `driver.invoke()` +
`evaluator` grading (no MCP tool-calling; see "Live run path" above) — against
the Ollama driver, end to end through persistence.

Prereqs: eval-svc running on `:3002` with `EVAL_INTERNAL_TOKEN` set in `.env` or
the environment, Postgres + Redis up, an Ollama model pulled locally.

```bash
ollama pull llama3.1:8b
curl -s http://localhost:11434/api/tags | jq '.models[].name'  # confirm

TOKEN="${EVAL_INTERNAL_TOKEN:?Set EVAL_INTERNAL_TOKEN}"
```

Create a test case. `evalType: JSON_EXACT` requires the model's raw JSON output
to deep-equal `expectedJson`.

```bash
TC_ID=$(curl -s -X POST http://localhost:3002/test-cases \
  -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{
    "name": "smoke-ollama-1",
    "systemPrompt": "Extract the customer name and USD amount from the input as JSON: {\"customer_name\": string, \"amount_usd\": number}. Respond with ONLY the JSON object, no other text.",
    "userPrompt": "Bill Acme $100",
    "inputData": "{}",
    "evalType": "JSON_EXACT",
    "expectedJson": {"customer_name": "Acme", "amount_usd": 100},
    "models": [{"provider": "OLLAMA", "modelId": "llama3.1:8b"}]
  }' | jq -r .id)

# Kick off a run (202 Accepted; one cell per model in models[]).
RUN_ID=$(curl -s -X POST http://localhost:3002/test-cases/$TC_ID/run \
  -H "Authorization: Bearer $TOKEN" | jq -r .runId)

# Poll until status is COMPLETED/FAILED (or watch GET /runs/:id/events via SSE).
curl -s http://localhost:3002/runs/$RUN_ID \
  -H "Authorization: Bearer $TOKEN" \
  | jq '{status, totalCells, completedCells, passedCells, failedCells, erroredCells, totalCostUsd}'

# Per-cell detail (captured output, tokens, cost, errorCode).
curl -s http://localhost:3002/runs/$RUN_ID/cells \
  -H "Authorization: Bearer $TOKEN" \
  | jq '.items[] | {status, capturedOutput, tokensIn, tokensOut, costUsd, errorCode}'

curl -s -X DELETE http://localhost:3002/test-cases/$TC_ID -H "Authorization: Bearer $TOKEN"
```

Expected: the run's `status` reaches `COMPLETED` (a cell can still be
individually `FAILED` if the model's JSON doesn't match — both prove the stack
worked end-to-end) with `errorCode` `null` on the cell. `MODEL_OUTPUT_INVALID_JSON`
means the model didn't return parseable JSON for this prompt.

## `@nestjs/ai` Adoption (Judge & Read-Only Eval Copilot)

- **`JudgeService` (`src/judge/`)**: Uses `AiService.generateObject()` (`RecordVerdictArgsSchema`) + `@nestjs/resilience` `RetryPolicy` (acquiring `ProviderRateLimiter.acquire(provider)` per attempt) + optional `EVAL_JUDGE_FALLBACK_PROVIDER` / `EVAL_JUDGE_FALLBACK_MODEL` fallback, reusing AES-256-GCM decrypted keys from `EvalSettingsService.getResolved()`.
- **Read-only Eval Copilot (`src/ai/`)**: Protected by `InternalGuard` (`AiExecutionContext` requiring `internal` scope) and reuses existing `eval_settings` keys (no extra migration or crypto).
  - `GET /ai/status` — non-sensitive availability and configured provider/model.
  - `POST /ai/chat` — streaming SSE chat with read-only `@AgentFunction()` tools over test cases, runs, run cells, and model catalog.
- **Live eval pipeline compatibility**: `McpServerService` (`src/llmMcpClient/mcpServer/mcp-server.service.ts`) and the overall direct-driver architecture remain intact, with targeted compatibility fixes for real provider APIs: `JudgeService` gates `temperature`/`seed` via `omitsSamplingParams`, `GeminiDriver` sets `responseMimeType: 'application/json'` for tool-free JSON evals, and `eval-cell.worker.ts` strips outer markdown code fences as a fallback before `JSON.parse` on non-text evals.

## Contributing

Contributions are welcome: see [CONTRIBUTING.md](CONTRIBUTING.md). Please report security problems privately, as described in [SECURITY.md](SECURITY.md).

## License

[MIT](./LICENSE)
