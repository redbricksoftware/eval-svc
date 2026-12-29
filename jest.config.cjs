// Unit-test config — native ESM via ts-jest, mirroring the proven runner setup.
// Requires NODE_OPTIONS=--experimental-vm-modules (set in the package.json test
// scripts); jest 30 + ts-jest default-esm throws "Cannot use import statement
// outside a module" without it.
module.exports = {
  preset: 'ts-jest/presets/default-esm',
  testEnvironment: '<rootDir>/../test-support/jest-environment.cjs',
  extensionsToTreatAsEsm: ['.ts'],
  moduleFileExtensions: ['js', 'json', 'ts'],
  rootDir: 'src',
  testRegex: '.*\\.spec\\.ts$',
  // Strip the explicit `.js` we now write on every relative import back to
  // extension-less so jest's resolver finds the `.ts` source.
  moduleNameMapper: { '^(\\.{1,2}/.*)\\.js$': '$1' },
  transform: {
    '^.+\\.tsx?$': ['ts-jest', { useESM: true, tsconfig: '<rootDir>/../tsconfig.test.json' }],
  },
  // uuid (v14, ESM-only) + the MCP SDK must NOT be ignored so jest loads them
  // as real ESM under --experimental-vm-modules.
  transformIgnorePatterns: ['/node_modules/(?!(uuid|@modelcontextprotocol/sdk)/)'],
  setupFiles: ['reflect-metadata'],
  setupFilesAfterEnv: ['<rootDir>/../test-support/jest-esm-globals.ts'],
  collectCoverageFrom: [
    '**/*.ts',
    '!**/*.spec.ts',
    '!**/*.e2e-spec.ts',
    '!**/*.entity.ts',
    '!**/*.module.ts',
    '!**/migrations/**',
    '!**/main.ts',
    '!**/instrument.ts',
    '!**/data-source.ts',
    '!**/index.ts',
    '!**/db/migrate.ts',
  ],
  coverageDirectory: '../coverage',
  // Belt-and-suspenders: Jest 30 + --experimental-vm-modules on Node 25 keeps
  // the process alive due to VM module sandbox context cleanup timing. No real
  // leaked handles (--detectOpenHandles reports none). forceExit backstops the
  // infrastructure delay without masking any real resource leaks.
  forceExit: true,
};
