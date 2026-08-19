# eval-svc chaos smoke tier (RES-X-7 / RW-X7)

A **separately-invocable** tier that boots the real `AppModule` against
throwaway Postgres + Redis containers and then takes Redis away and brings it
back, to pin the RES-EVAL-1 / RES-EVAL-2 behaviors against a real ioredis
reconnect rather than a mock.

## Running it

```bash
npm run test:chaos
```

Requires a running Docker daemon. It is **NOT** part of `npm test` (unit,
`rootDir: src`, `testRegex '.*\.spec\.ts$'`) nor `npm run test:e2e`
(`testRegex '.e2e-spec.ts$'`) — neither pattern matches
`test/chaos/*.chaos-spec.ts`, and the chaos tier has its own config,
`jest.chaos.cjs`.

Native ESM, so the npm script must carry `NODE_OPTIONS=--experimental-vm-modules`;
a bare `jest` against the wrong config yields a vacuous 0-test green, so always
check the reported test COUNT. `npm run typecheck` (`tsconfig.json`, no
`include`, so the whole tree) already covers `test/**`.

### Database safety

Unlike `test`/`test:e2e`, the chaos script does **not** export
`DB_NAME=kineticflux_eval_test`. The tier provisions its own ephemeral Postgres
container and pins `DB_NAME=kineticflux_eval_chaos` in
`support/chaosEnv.ts` — a name that can never be the developer's
`kineticflux_eval` nor an e2e per-worker DB. `data-source.ts` resolves `DB_*` at
module-eval time, so the spec sets the container's coordinates in `beforeAll`
and only then **lazily imports** `src/data-source.js`; immediately after, it
asserts the resolved database name and port really are the container's and not
`5432`. `dropDatabase()`/`runMigrations()` therefore cannot reach a real DB even
if the import order were ever broken.

## What the scenario pins

`redis-outage.chaos-spec.ts` — 5 tests.

Context: eval-svc opens **10 independent ioredis connections** (5 BullMQ Queues
+ 5 Workers). None had an `'error'` listener; BullMQ re-emits its connection's
`'error'` as its own, and Node's EventEmitter throws synchronously when
`'error'` has no listener — so **any** Redis blip killed the whole process. And
because `EvalQueueModule` is `@Global` and imported into `AppModule`, that took
every unrelated route down with it. That was the single worst failure mode in
the service.

| Assertion | Why it matters |
|---|---|
| Baseline: `/healthz` 200 and `/readyz` 200 against real Postgres + Redis | Establishes the pre-fault state, so the flips below are real transitions |
| Redis down → **no `uncaughtException`/`unhandledRejection`** after a 3s dwell, server still listening (RES-EVAL-1) | Asserted explicitly via a process-fatal-event recorder rather than left to jest noticing a dead worker. Pre-RES-EVAL-1 the FIRST of the ten connections to notice the drop killed the process |
| A Redis-independent route (`GET /test-cases`) still serves **during** the outage | The `@Global` blast radius is actually contained — test-case CRUD, catalog and settings need Postgres, not Redis |
| `/readyz` flips 200 → 503, message exactly `Redis not ready`, body contains no port and no `ECONNREFUSED` (RES-EVAL-2 + H17) | Distinct per-dependency reason (DB is healthy here), and `/readyz` is unauthenticated so it must never leak host/IP/port |
| `/readyz` flips 503 → 200 once Redis returns, same process, still no fatal events | Makes the outage half non-vacuous: a hard-wired 503, or connections that gave up reconnecting, fails here |

The tier runs with **`EVAL_DISABLE_WORKERS=false`** (the e2e tier sets `true`)
so all ten connections exist — the five Worker connections are half the blast
radius, and `@OnWorkerEvent('error')` is the half of the RES-EVAL-1 fix that
only applies to them.

## How the fault is injected

`support/chaosProxy.ts` — an in-process TCP proxy between eval-svc and the real
Redis container. `down()` destroys every live socket and stops accepting, so new
connects get ECONNREFUSED: the wire-level signature of the Redis process dying,
which is what ioredis's reconnect state machine actually keys off.

Used instead of `docker stop` / `docker start` because testcontainers v12
exposes `stop()` and `restart()` but no `start()` on a stopped container, so an
outage **window** the test can assert inside is not expressible; and because
severing in-process is deterministic rather than seconds of Docker latency. The
container keeps running, so `REDIS_HOST`/`REDIS_PORT` — resolved once at Nest
bootstrap — stay valid across the outage, exactly as a restarted Redis at a
stable address would.

## Container hygiene

Both containers are started by the test and stopped in an `afterAll` `finally`,
with Ryuk auto-cleanup as the backstop. Nothing here touches a developer's own
Redis (`:6379`) or Postgres (`:5432`). Redis is restored **before** `app.close()`
because BullMQ's `onModuleDestroy` closes ten connections and a close issued into
a dead socket can pend. After a run,
`docker ps -a --filter label=org.testcontainers=true` should list nothing from
this tier.
