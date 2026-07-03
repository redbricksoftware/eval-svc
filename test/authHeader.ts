/**
 * EVALSVC-ARCH-003/TEST-003: InternalGuard is now registered as an APP_GUARD
 * provider in AppModule (src/app.module.ts), so every AppModule composition —
 * including every e2e test harness, which previously built the app with no
 * auth boundary at all — enforces the bearer token like production. Every
 * e2e request against a non-health route must carry this header.
 *
 * test/e2e-setup.ts sets EVAL_INTERNAL_TOKEN unconditionally before any spec
 * imports the DataSource, so it is always defined by the time this module
 * loads.
 */
export const INTERNAL_AUTH_HEADER = `Bearer ${process.env.EVAL_INTERNAL_TOKEN}`;
