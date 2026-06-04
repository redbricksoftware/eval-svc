import { McpServerService } from './mcp-server.service.js';
import { McpSessionRegistry } from './mcp-session.registry.js';

describe('McpServerService', () => {
  it('open() returns a session URL pointing at /internal/mcp/:sessionToken', () => {
    const reg = new McpSessionRegistry();
    const svc = new McpServerService(reg);
    const { sessionToken, sessionUrl } = svc.open('cell-1', [
      { name: 't', description: 'd', inputSchema: {} },
    ]);
    expect(sessionToken).toBeTruthy();
    expect(sessionUrl).toMatch(new RegExp(`/internal/mcp/${sessionToken}$`));
  });

  it('serverFor() lazily creates a Server bound to the session and reuses it', () => {
    const reg = new McpSessionRegistry();
    const svc = new McpServerService(reg);
    const { sessionToken } = svc.open('cell-1', []);
    const a = svc.serverFor(sessionToken);
    const b = svc.serverFor(sessionToken);
    expect(a).toBe(b);
  });

  it('tools/list handler returns the session tools', async () => {
    const reg = new McpSessionRegistry();
    const svc = new McpServerService(reg);
    const tools = [
      {
        name: 'create_invoice',
        description: 'd',
        inputSchema: { type: 'object' },
      },
    ];
    const { sessionToken } = svc.open('cell-1', tools);
    const result = await svc.simulateListTools(sessionToken);
    expect(result.tools).toHaveLength(1);
    expect(result.tools[0].name).toBe('create_invoice');
  });

  it('tools/call handler records into the registry and returns a stub success', async () => {
    const reg = new McpSessionRegistry();
    const svc = new McpServerService(reg);
    const { sessionToken } = svc.open('cell-1', [
      { name: 'create_invoice', description: 'd', inputSchema: {} },
    ]);
    const out = await svc.simulateCallTool(sessionToken, 'create_invoice', {
      customer_name: 'Acme',
    });
    expect(out.content[0].type).toBe('text');
    expect(reg.getCaptureByToken(sessionToken)).toEqual({
      name: 'create_invoice',
      args: { customer_name: 'Acme' },
    });
  });

  it('close() drops the Server instance for the session', async () => {
    const reg = new McpSessionRegistry();
    const svc = new McpServerService(reg);
    const { sessionToken } = svc.open('cell-1', []);
    svc.serverFor(sessionToken);
    await svc.close(sessionToken);
    expect(svc.hasServer(sessionToken)).toBe(false);
  });

  it('close() invokes the registered transport evictor (M1)', async () => {
    const reg = new McpSessionRegistry();
    const svc = new McpServerService(reg);
    const evict = jest.fn().mockResolvedValue(undefined);
    svc.registerTransportEvictor(evict);
    const { sessionToken } = svc.open('cell-1', []);
    svc.serverFor(sessionToken);

    await svc.close(sessionToken);

    expect(evict).toHaveBeenCalledWith(sessionToken);
  });

  it('close() is a no-op for the evictor when none is registered (M1)', async () => {
    const reg = new McpSessionRegistry();
    const svc = new McpServerService(reg);
    const { sessionToken } = svc.open('cell-1', []);
    // No evictor registered (e.g. controller never wired in a unit test).
    await expect(svc.close(sessionToken)).resolves.toBeUndefined();
  });

  describe('eval-svc-4 — args-byte cap at the MCP server boundary', () => {
    it('rejects a tools/call with oversized args with InvalidParams (not an unguarded record)', async () => {
      const origEnv = process.env.EVAL_MAX_TOOL_RESULT_BYTES;
      // Set a tiny cap (10 bytes) so we can produce an over-limit payload easily.
      process.env.EVAL_MAX_TOOL_RESULT_BYTES = '10';
      try {
        const reg = new McpSessionRegistry();
        const svc = new McpServerService(reg);
        const { sessionToken } = svc.open('cell-1', [
          { name: 'create_invoice', description: 'd', inputSchema: {} },
        ]);
        // simulateCallTool goes through serverFor() → recordCall directly,
        // bypassing the handler. Test the handler via simulateCallTool's
        // underlying route: we need the actual handler, so we re-open
        // the server and confirm the import error is thrown.
        //
        // Approach: call the internal CallToolRequestSchema handler via
        // the simulateCallTool path which does NOT enforce the cap (it
        // calls registry.recordCall directly). So we must test the cap via
        // the handler wrapper that the server installs.
        //
        // The easiest way: confirm the guard in the registered handler by
        // constructing a payload that exceeds the cap.
        const oversizedArgs = { x: 'a'.repeat(20) }; // clearly > 10 bytes
        // The handler is invoked when the transport calls it; simulate
        // via the request handler the SDK fires internally.
        const server = svc.serverFor(sessionToken);
        const handlersMap = (
          server as unknown as {
            _requestHandlers: Map<
              string,
              (req: {
                method: string;
                params: { name: string; arguments: Record<string, unknown> };
              }) => unknown
            >;
          }
        )._requestHandlers;
        const toolCallHandler = handlersMap.get('tools/call');
        expect(toolCallHandler).toBeDefined();
        await expect(
          toolCallHandler!({
            method: 'tools/call',
            params: { name: 'create_invoice', arguments: oversizedArgs },
          }),
        ).rejects.toMatchObject({ message: expect.stringContaining('tool args exceed cap') });
      } finally {
        if (origEnv === undefined) delete process.env.EVAL_MAX_TOOL_RESULT_BYTES;
        else process.env.EVAL_MAX_TOOL_RESULT_BYTES = origEnv;
      }
    });

    it('accepts a tools/call within the args-byte cap', async () => {
      const origEnv = process.env.EVAL_MAX_TOOL_RESULT_BYTES;
      process.env.EVAL_MAX_TOOL_RESULT_BYTES = '10000'; // generous cap
      try {
        const reg = new McpSessionRegistry();
        const svc = new McpServerService(reg);
        const { sessionToken } = svc.open('cell-1', [
          { name: 'create_invoice', description: 'd', inputSchema: {} },
        ]);
        const smallArgs = { x: 'ok' };
        const server = svc.serverFor(sessionToken);
        const handlersMap = (
          server as unknown as {
            _requestHandlers: Map<
              string,
              (req: {
                method: string;
                params: { name: string; arguments: Record<string, unknown> };
              }) => unknown
            >;
          }
        )._requestHandlers;
        const toolCallHandler = handlersMap.get('tools/call');
        expect(toolCallHandler).toBeDefined();
        const result = await toolCallHandler!({
          method: 'tools/call',
          params: { name: 'create_invoice', arguments: smallArgs },
        });
        expect(result).toEqual(
          expect.objectContaining({ content: expect.any(Array) }),
        );
        // The call should have been recorded.
        expect(reg.getCaptureByToken(sessionToken)).toEqual({
          name: 'create_invoice',
          args: smallArgs,
        });
      } finally {
        if (origEnv === undefined) delete process.env.EVAL_MAX_TOOL_RESULT_BYTES;
        else process.env.EVAL_MAX_TOOL_RESULT_BYTES = origEnv;
      }
    });
  });

  describe('per-session HMAC (defense-in-depth, eval-svc-findings MEDIUM-2)', () => {
    it('open() issues a per-session HMAC', () => {
      const svc = new McpServerService(new McpSessionRegistry());
      const { sessionHmac } = svc.open('cell-1', []);
      expect(sessionHmac).toMatch(/^[0-9a-f]{64}$/); // HMAC-SHA256 hex
    });

    it('verifyHmac() accepts the issued HMAC for the session', () => {
      const svc = new McpServerService(new McpSessionRegistry());
      const { sessionToken, sessionHmac } = svc.open('cell-1', []);
      expect(svc.verifyHmac(sessionToken, sessionHmac)).toBe(true);
    });

    it('verifyHmac() rejects a missing HMAC (the 401 path)', () => {
      const svc = new McpServerService(new McpSessionRegistry());
      const { sessionToken } = svc.open('cell-1', []);
      expect(svc.verifyHmac(sessionToken, undefined)).toBe(false);
      expect(svc.verifyHmac(sessionToken, '')).toBe(false);
    });

    it('verifyHmac() rejects a wrong HMAC', () => {
      const svc = new McpServerService(new McpSessionRegistry());
      const { sessionToken } = svc.open('cell-1', []);
      expect(svc.verifyHmac(sessionToken, 'f'.repeat(64))).toBe(false);
      expect(svc.verifyHmac(sessionToken, 'short')).toBe(false);
    });

    it('verifyHmac() rejects an HMAC issued by a different process (different secret)', () => {
      const svcA = new McpServerService(new McpSessionRegistry());
      const svcB = new McpServerService(new McpSessionRegistry());
      const a = svcA.open('cell-1', []);
      // svcB never issued this token; its per-process secret differs, so the
      // HMAC svcA produced cannot validate against svcB.
      expect(svcB.verifyHmac(a.sessionToken, a.sessionHmac)).toBe(false);
    });
  });
});
