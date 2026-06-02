# @kineticflux/eval-svc

LLM **mapping-accuracy evaluation** service for kineticflux. It runs ops-authored
test cases against multiple LLM providers/models through a real MCP server + MCP
client loop, scores each model's tool call (or text output) against an expected
result, and persists per-cell results, token usage, and cost.

- **NestJS 11**, native ESM (`"type": "module"`, `module: nodenext` — every
  relative import ends in `.js`).
- **PLATFORM_ADMIN-only.** Never reached directly from the browser — svc proxies
  all traffic under `/admin/eval-svc/*`. The `InternalGuard` (bearer
  `EVAL_INTERNAL_TOKEN`) fails closed on every request except the liveness/
  readiness probes.
- **Persistence:** own Postgres database `kineticflux_eval`, own Redis namespace
  (BullMQ queues prefixed by `BULL_PREFIX`, default `eval-svc`).
- **Listens on `:3002`** (`PORT`).

Design spec: `meta/docs/superpowers/specs/2026-05-10-eval-svc-design.md`.

## Architecture at a glance

- **REST + SSE** (`runs`, `test-cases`, `catalog`, `settings`, `health`). Run
  progress streams over `GET /runs/:id/events` (the event `type` is carried
  inside the JSON `data` payload, not only on the SSE `event:` line — see
  `src/sse/sse-event-bus.ts`).
- **Providers (drivers):** `@anthropic-ai/sdk` (Anthropic), `openai` Responses
  API (OpenAI), `@google/genai` (Gemini), and HTTP `fetch` (Ollama). One driver
  per `EvalProviderENUM`.
- **MCP loop:** the cell loop spins up an in-process MCP server + client per
  cell so the model under test actually performs a tool call; the captured call
  is scored by the `evaluator` + `judge` + `validation` services.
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
| `EVAL_INTERNAL_TOKEN` | **yes** | Shared secret for the svc-proxy → eval-svc internal channel. `InternalGuard` fails closed when unset. `npm run start:dev` exports a dev default if blank. |
| `DB_HOST` / `DB_PORT` / `DB_USER` / `DB_PASSWORD` / `DB_NAME` | yes | Postgres connection. `DB_NAME` defaults to `kineticflux_eval` (or `kineticflux_eval_test` under `NODE_ENV=test`). |
| `REDIS_HOST` / `REDIS_PORT` / `REDIS_PASSWORD` | **yes** | BullMQ/ioredis connection (default `localhost:6379`). Required — the cell + finalize queues will not work without a reachable Redis. |
| `BULL_PREFIX` | no | Namespaces every BullMQ key so a queue collision can't drain another service's jobs. Default `eval-svc`. |
| `PORT` | no | HTTP port, default `3002`. |
| `EVAL_DISABLE_WORKERS` | no | When `true`, the BullMQ worker processors are NOT registered. Set automatically for e2e (`test/e2e-setup.ts`) so suites don't boot real workers against shared Redis. |
| `JUDGE_MODEL_PROVIDER` / `JUDGE_MODEL_ID` | no | Seed-only defaults for the singleton settings row on first install. |
| `ANTHROPIC_API_KEY` / `OPENAI_API_KEY` / `GEMINI_API_KEY` / `OLLAMA_BASE_URL` | no | Seeded into `eval_settings` at first boot, then ignored — runtime reads/writes go through the settings page. |
| `EVAL_HARD_CEILING_MAX_USD` / `EVAL_ESTIMATE_REJECT_USD` / `EVAL_DRY_RUN_MAX_USD` / `EVAL_CELL_CONCURRENCY` / `EVAL_MAX_TOOL_RESULT_BYTES` | no | Cost-guard + cell-loop knobs (see `.env.example`). |
| `TOKEN_SVC_BASE_URL` / `TOKEN_SVC_ADMIN_KEY` | no | **Live cost rates (H12 "Plan 3").** When **both** are set, the cost guard + cell-worker resolve per-model rates from token-svc's catalog (`GET <base>/v1/catalog/models?llm=<slug>`, `x-admin-key` auth), falling back to the hand-maintained table in `src/costCalculator/cost-rates.ts` for any model token-svc doesn't price. When either is blank, eval-svc uses the static table only — **no hard dependency on token-svc** (and it tolerates token-svc being down at runtime via a last-known-good cache). `TOKEN_SVC_ADMIN_KEY` must be an admin-scoped key minted in token-svc (`POST /v1/admin/api-keys`); token-svc runs on `:3001` in local dev. |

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
npm run start:dev   # watch mode (exports a dev EVAL_INTERNAL_TOKEN + OTEL)
npm run start:prod  # node dist/main.js (after `npm run build`)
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
npm run test:e2e    # e2e (boots AppModule, MCP server+client loop, real DB)
npm run test:cov    # unit coverage
```

The e2e suites drop + re-create the test DB schema in `beforeAll`. A central
fail-closed guard in `test/e2e-setup.ts` refuses to run unless
`DB_NAME=kineticflux_eval_test`, so a stray `.env` `DB_NAME=kineticflux_eval`
can never wipe the dev DB.

## Manual smoke test (Ollama)

The recipe below exercises MCP server + client + Ollama driver + validation +
persistence in one round-trip.

Prereqs: eval-svc running on `:3002`, Postgres + Redis up, a tool-capable
Ollama model pulled locally.

```bash
ollama pull llama3.1:8b
curl -s http://localhost:11434/api/tags | jq '.models[].name'  # confirm
```

Create a test case. **Every entry in `tools[]` must have a non-empty
`description`** — class-validator rejects empty/missing descriptions with
`tools.0.description must be longer than or equal to 1 characters`.

```bash
TC_ID=$(curl -s -X POST http://localhost:3002/test-cases \
  -H 'Content-Type: application/json' \
  -H 'X-User-Id: smoke' \
  -d '{
    "name": "smoke-ollama-1",
    "inputType": "TEXT",
    "inputs": {"text": "Bill Acme $100"},
    "expectedToolName": "create_invoice",
    "expectedArgs": {"customer_name": "Acme", "amount_usd": 100},
    "validationRules": {
      "fields": [
        {"path": "$.customer_name", "presence": "REQUIRED", "matcher": "EQUALS", "expected": "Acme"},
        {"path": "$.amount_usd", "presence": "REQUIRED", "matcher": "EQUALS", "expected": 100}
      ]
    },
    "tools": [{
      "name": "create_invoice",
      "description": "Create an invoice for a customer with a USD amount.",
      "inputSchema": {
        "type": "object",
        "properties": {
          "customer_name": {"type": "string"},
          "amount_usd": {"type": "number"}
        },
        "required": ["customer_name", "amount_usd"]
      }
    }]
  }' | jq -r .id)

curl -s -X POST http://localhost:3002/test-cases/$TC_ID/dry-run \
  -H 'Content-Type: application/json' \
  -d '{"provider": "OLLAMA", "modelId": "llama3.1:8b"}' \
  | jq '{status, capturedToolName, capturedToolArgs, tokensIn, tokensOut, costUsd, errorCode, validationPassed: .validationDetail.passed}'

curl -s -X DELETE http://localhost:3002/test-cases/$TC_ID -H 'X-User-Id: smoke'
```

Expected: `status` is `PASSED` (or `FAILED` if the model maps but values don't
match — both prove the stack worked end-to-end), `costUsd` is `0`, `errorCode`
is `null`. `errorCode=MODEL_TOOL_UNSUPPORTED` means the chosen model can't tool-call.
