import { McpSessionRegistry } from './mcp-session.registry.js';

describe('McpSessionRegistry', () => {
  it('opens a session and returns a session token', () => {
    const reg = new McpSessionRegistry();
    const { sessionToken } = reg.open('cell-1', [
      { name: 'create_invoice', description: 'd', inputSchema: {} },
    ]);
    expect(sessionToken).toMatch(/^[0-9a-f-]{36}$/);
    expect(reg.tools(sessionToken)).toHaveLength(1);
    expect(reg.cellIdOf(sessionToken)).toBe('cell-1');
  });

  it('records a tool call into pendingCapture', () => {
    const reg = new McpSessionRegistry();
    const { sessionToken } = reg.open('cell-1', []);
    reg.recordCall(sessionToken, 'create_invoice', { customer_name: 'Acme' });
    expect(reg.getCaptureByToken(sessionToken)).toEqual({
      name: 'create_invoice',
      args: { customer_name: 'Acme' },
    });
  });

  it('returns null capture when no call was recorded', () => {
    const reg = new McpSessionRegistry();
    const { sessionToken } = reg.open('cell-1', []);
    expect(reg.getCaptureByToken(sessionToken)).toBeNull();
  });

  it('returns null capture for an unknown session token', () => {
    const reg = new McpSessionRegistry();
    expect(reg.getCaptureByToken('no-such-token')).toBeNull();
  });

  it('only records the FIRST tool call per session (subsequent are ignored)', () => {
    const reg = new McpSessionRegistry();
    const { sessionToken } = reg.open('cell-1', []);
    reg.recordCall(sessionToken, 'first', {});
    reg.recordCall(sessionToken, 'second', {});
    expect(reg.getCaptureByToken(sessionToken)?.name).toBe('first');
  });

  it('close() removes the session and clears state', () => {
    const reg = new McpSessionRegistry();
    const { sessionToken } = reg.open('cell-1', []);
    reg.close(sessionToken);
    expect(reg.cellIdOf(sessionToken)).toBeNull();
  });

  it('two concurrent sessions do not cross-contaminate', () => {
    const reg = new McpSessionRegistry();
    const a = reg.open('cell-A', [
      { name: 'a', description: 'd', inputSchema: {} },
    ]);
    const b = reg.open('cell-B', [
      { name: 'b', description: 'd', inputSchema: {} },
    ]);
    reg.recordCall(a.sessionToken, 'a', { x: 1 });
    reg.recordCall(b.sessionToken, 'b', { x: 2 });
    expect(reg.getCaptureByToken(a.sessionToken)).toEqual({
      name: 'a',
      args: { x: 1 },
    });
    expect(reg.getCaptureByToken(b.sessionToken)).toEqual({
      name: 'b',
      args: { x: 2 },
    });
  });

  // A cell that crashes (or whose client never calls close()) would otherwise
  // leak its Session forever. The TTL sweep evicts sessions older than
  // SESSION_TTL_MS so the registry can't grow unbounded across a long-lived
  // process (eval-svc-findings LOW-4 / leak-on-disconnect).
  describe('TTL sweep (leak-on-disconnect eviction)', () => {
    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    it('evicts a session older than the TTL on the periodic sweep', () => {
      const reg = new McpSessionRegistry();
      reg.onModuleInit();
      try {
        const { sessionToken } = reg.open('cell-stale', []);
        expect(reg.cellIdOf(sessionToken)).toBe('cell-stale');

        // Advance past the TTL + one sweep interval.
        jest.advanceTimersByTime(
          McpSessionRegistry.SESSION_TTL_MS +
            McpSessionRegistry.SWEEP_INTERVAL_MS,
        );

        expect(reg.cellIdOf(sessionToken)).toBeNull();
      } finally {
        reg.onModuleDestroy();
      }
    });

    it('keeps a fresh session through a sweep', () => {
      const reg = new McpSessionRegistry();
      reg.onModuleInit();
      try {
        const { sessionToken } = reg.open('cell-fresh', []);
        // One sweep interval, well under the TTL.
        jest.advanceTimersByTime(McpSessionRegistry.SWEEP_INTERVAL_MS);
        expect(reg.cellIdOf(sessionToken)).toBe('cell-fresh');
      } finally {
        reg.onModuleDestroy();
      }
    });

    it('onModuleDestroy clears the sweep timer (no further sweeps)', () => {
      const reg = new McpSessionRegistry();
      reg.onModuleInit();
      const { sessionToken } = reg.open('cell-x', []);
      reg.onModuleDestroy();
      // After destroy, advancing time must not evict (timer is cleared).
      jest.advanceTimersByTime(
        McpSessionRegistry.SESSION_TTL_MS +
          McpSessionRegistry.SWEEP_INTERVAL_MS,
      );
      expect(reg.cellIdOf(sessionToken)).toBe('cell-x');
    });

    describe('EVALSVC-PERF-002 — sweep routes through full teardown, not just the Map entry', () => {
      it('calls the registered full-teardown callback for each expired session', () => {
        const reg = new McpSessionRegistry();
        reg.onModuleInit();
        const teardown = jest.fn().mockResolvedValue(undefined);
        reg.registerFullTeardown(teardown);
        try {
          const { sessionToken } = reg.open('cell-stale', []);

          jest.advanceTimersByTime(
            McpSessionRegistry.SESSION_TTL_MS +
              McpSessionRegistry.SWEEP_INTERVAL_MS,
          );

          // Pre-fix, sweepExpired() only ever did bySessionToken.delete(token)
          // directly — no callback existed to call, so a registered teardown
          // (which McpServerService.close() supplies) would never fire and
          // the Server + HTTP transport it owns would leak.
          expect(teardown).toHaveBeenCalledWith(sessionToken);
        } finally {
          reg.onModuleDestroy();
        }
      });

      it('falls back to a direct Map eviction when no teardown is registered (unit-test seam)', () => {
        const reg = new McpSessionRegistry();
        reg.onModuleInit();
        try {
          const { sessionToken } = reg.open('cell-stale-2', []);
          jest.advanceTimersByTime(
            McpSessionRegistry.SESSION_TTL_MS +
              McpSessionRegistry.SWEEP_INTERVAL_MS,
          );
          expect(reg.cellIdOf(sessionToken)).toBeNull();
        } finally {
          reg.onModuleDestroy();
        }
      });

      it('evicts the registry entry directly if the teardown callback rejects (best-effort)', async () => {
        const reg = new McpSessionRegistry();
        reg.onModuleInit();
        const teardown = jest.fn().mockRejectedValue(new Error('boom'));
        reg.registerFullTeardown(teardown);
        try {
          const { sessionToken } = reg.open('cell-fail', []);
          jest.advanceTimersByTime(
            McpSessionRegistry.SESSION_TTL_MS +
              McpSessionRegistry.SWEEP_INTERVAL_MS,
          );
          // Let the rejected teardown promise's .catch() handler run.
          await Promise.resolve();
          await Promise.resolve();
          expect(reg.cellIdOf(sessionToken)).toBeNull();
        } finally {
          reg.onModuleDestroy();
        }
      });
    });
  });
});
