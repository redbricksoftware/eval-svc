// RES-X-7 chaos smoke tier — SEPARATE from `npm test` (unit) and `npm run test:e2e`.
//
// These specs start real Docker containers (testcontainers) and take real
// dependencies down and back up. Invoke explicitly: `npm run test:chaos`.
//
// Native ESM, same as jest.config.cjs — requires NODE_OPTIONS=--experimental-vm-modules
// (set in the npm script). Without it jest 30 + ts-jest default-esm throws
// "Cannot use import statement outside a module", and a bare `jest` pointed at
// the wrong config yields a vacuous 0-test green: always check the test COUNT.
//
// NOTE: unlike `test`/`test:e2e`, the npm script does NOT export
// DB_NAME=kineticflux_eval_test. The chaos tier provisions its OWN ephemeral
// Postgres container and pins DB_NAME to a chaos-only name in
// test/chaos/support/chaosEnv.ts, so it can never reach the developer's
// `kineticflux_eval` (nor race the e2e tier's per-worker DBs). The spec
// additionally asserts the resolved DB port is the container's, never 5432.
module.exports = {
  preset: 'ts-jest/presets/default-esm',
  testEnvironment: 'node',
  extensionsToTreatAsEsm: ['.ts'],
  moduleFileExtensions: ['js', 'json', 'ts'],
  rootDir: '.',
  testRegex: 'test/chaos/.*\\.chaos-spec\\.ts$',
  moduleNameMapper: {
    '^(\\.{1,2}/.*)\\.js$': '$1',
    '^class-transformer$': '<rootDir>/node_modules/class-transformer',
    '^class-validator$': '<rootDir>/node_modules/class-validator',
    '^reflect-metadata$': '<rootDir>/node_modules/reflect-metadata',
  },
  transform: {
    '^.+\\.tsx?$': ['ts-jest', { useESM: true, tsconfig: '<rootDir>/tsconfig.test.json' }],
  },
  transformIgnorePatterns: ['/node_modules/(?!(uuid|@modelcontextprotocol/sdk)/)'],
  setupFiles: ['reflect-metadata', '<rootDir>/test/chaos/support/chaosEnv.ts'],
  setupFilesAfterEnv: ['<rootDir>/test-support/jest-esm-globals.ts'],
  // Serial by design: each spec owns containers and mutates process.env for the
  // whole worker.
  maxWorkers: 1,
  testTimeout: 300_000,
  // Same rationale as jest.config.cjs (jest 30 + --experimental-vm-modules on
  // Node 25 keeps the process alive past the grace period), and it guarantees
  // the worker exits even if a chaos scenario left a socket half-open.
  forceExit: true,
};
