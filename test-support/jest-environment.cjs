// Jest copies Node's globals into each test sandbox by name, but not by symbol.
// @google/genai sends its requests through Node's own fetch dispatcher, which it
// finds under this symbol, so without it every Gemini call fails in the sandbox.
//
// After each file the core modules for the network are as Node made them. Every spec file has its
// own copy of nock, but all copies patch the one `http`, `https`, `net` and `tls` of the process, as
// soon as they are imported. Since nock 15, each copy that stays doubles the connections of the one
// before. Not a hook of the files: jest runs none in a file whose tests are all skipped.
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const tls = require('node:tls');
const { TestEnvironment } = require('jest-environment-node');

const GLOBAL_DISPATCHER = Symbol.for('undici.globalDispatcher.1');

/** All that is a function, and not only what nock patches today. The files share `Headers`, too. */
const patched = [http, https, net, tls, http.Agent.prototype, https.Agent.prototype, net.Socket.prototype, tls.TLSSocket.prototype, Headers.prototype];
const functionsOf = (target) => Object.entries(Object.getOwnPropertyDescriptors(target)).filter(([, { value }]) => typeof value === 'function');
const original = patched.map((target) => [target, new Map(functionsOf(target))]);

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

  async teardown() {
    await super.teardown();
    for (const [target, functions] of original) {
      for (const [name] of functionsOf(target)) if (!functions.has(name)) delete target[name];
      for (const [name, descriptor] of functions) if (target[name] !== descriptor.value) Object.defineProperty(target, name, descriptor);
    }
  }
};
