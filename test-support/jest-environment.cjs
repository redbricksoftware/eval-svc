// Jest copies Node's globals into each test sandbox by name, but not by symbol.
// @google/genai sends its requests through Node's own fetch dispatcher, which it
// finds under this symbol, so without it every Gemini call fails in the sandbox.
const { TestEnvironment } = require('jest-environment-node');

const GLOBAL_DISPATCHER = Symbol.for('undici.globalDispatcher.1');

module.exports = class extends TestEnvironment {
  async setup() {
    await super.setup();
    // Node creates the dispatcher when fetch is first read, so look it up on use.
    Object.defineProperty(this.global, GLOBAL_DISPATCHER, {
      configurable: true,
      get: () => globalThis.fetch && globalThis[GLOBAL_DISPATCHER],
      set: (dispatcher) => Object.defineProperty(this.global, GLOBAL_DISPATCHER, { configurable: true, writable: true, value: dispatcher }),
    });
  }
};
