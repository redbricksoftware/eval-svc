import { EvalProviderENUM } from '@kineticflux/shared-dto/enums/eval-provider.enum';
import { EvalRunCellStatusENUM } from '@kineticflux/shared-dto/enums/eval-run-cell-status.enum';
import { CellLoop, maxToolArgsBytes } from './cellLoop.js';
import type { CellInputSnapshot } from './cellLoop.js';
import { MockLLMDriver } from './drivers/mock.driver.js';
import { McpClientWrapper } from './mcpClient.js';

function makeSnap(): CellInputSnapshot {
  return {
    testCaseId: 'tc-1',
    testCaseSnapshot: {},
    inputs: {},
    systemPrompt: 'sys',
    userPrompt: 'user',
    tools: [{ name: 'capture', description: '', inputSchema: {} }],
  };
}

function makeLoop() {
  const registry = {
    getCaptureByToken: jest.fn().mockReturnValue(null),
  };
  const mcp = {
    open: jest.fn().mockReturnValue({
      sessionToken: 'st',
      sessionUrl: '/mcp/st',
      sessionHmac: 'test-hmac',
    }),
    close: jest.fn(),
  };
  const loop = new CellLoop(registry as never, mcp as never);
  return { loop, registry, mcp };
}

describe('CellLoop tool-args size cap', () => {
  const realEnv = process.env.EVAL_MAX_TOOL_RESULT_BYTES;
  afterEach(() => {
    if (realEnv === undefined) delete process.env.EVAL_MAX_TOOL_RESULT_BYTES;
    else process.env.EVAL_MAX_TOOL_RESULT_BYTES = realEnv;
  });

  it('defaults the cap to 256 KiB', () => {
    delete process.env.EVAL_MAX_TOOL_RESULT_BYTES;
    expect(maxToolArgsBytes()).toBe(256 * 1024);
  });

  it('honours EVAL_MAX_TOOL_RESULT_BYTES override', () => {
    process.env.EVAL_MAX_TOOL_RESULT_BYTES = '1000';
    expect(maxToolArgsBytes()).toBe(1000);
  });

  it('errors the cell with TOOL_ARGS_TOO_LARGE instead of calling the tool', async () => {
    process.env.EVAL_MAX_TOOL_RESULT_BYTES = '100';
    const { loop } = makeLoop();
    const driver = new MockLLMDriver(EvalProviderENUM.ANTHROPIC);
    driver.queueResponse({
      toolCalls: [{ name: 'capture', args: { blob: 'x'.repeat(500) } }],
      tokens: { in: 1, out: 1 },
    });

    const connect = jest.fn().mockResolvedValue(undefined);
    const callTool = jest.fn().mockResolvedValue(undefined);
    const close = jest.fn().mockResolvedValue(undefined);
    const clientFactory = () =>
      ({ connect, callTool, close }) as unknown as McpClientWrapper;

    const result = await loop.execute(makeSnap(), {
      driver,
      modelId: 'claude-3',
      clientFactory,
    });

    expect(callTool).not.toHaveBeenCalled();
    expect(result.errorCode).toBe('TOOL_ARGS_TOO_LARGE');
    expect(result.status).toBe(EvalRunCellStatusENUM.ERRORED);
  });

  it('errors the cell with MALFORMED_TOOL_ARGS and does not call the tool (H7)', async () => {
    const { loop } = makeLoop();
    const driver = new MockLLMDriver(EvalProviderENUM.ANTHROPIC);
    driver.queueResponse({
      toolCalls: [{ name: 'capture', args: {}, malformed: true }],
      tokens: { in: 1, out: 1 },
    });

    const callTool = jest.fn().mockResolvedValue(undefined);
    const clientFactory = () =>
      ({
        connect: jest.fn().mockResolvedValue(undefined),
        callTool,
        close: jest.fn().mockResolvedValue(undefined),
      }) as unknown as McpClientWrapper;

    const result = await loop.execute(makeSnap(), {
      driver,
      modelId: 'claude-3',
      clientFactory,
    });

    expect(callTool).not.toHaveBeenCalled();
    expect(result.errorCode).toBe('MALFORMED_TOOL_ARGS');
    expect(result.status).toBe(EvalRunCellStatusENUM.ERRORED);
  });

  it('closes the MCP session even when client.connect throws (eval-svc-02-F4)', async () => {
    const { loop, mcp } = makeLoop();
    const driver = new MockLLMDriver(EvalProviderENUM.ANTHROPIC);
    driver.queueResponse({
      toolCalls: [{ name: 'capture', args: { ok: true } }],
      tokens: { in: 1, out: 1 },
    });

    const connect = jest
      .fn()
      .mockRejectedValue(new Error('loopback connect refused'));
    const callTool = jest.fn().mockResolvedValue(undefined);
    const close = jest.fn().mockResolvedValue(undefined);
    const clientFactory = () =>
      ({ connect, callTool, close }) as unknown as McpClientWrapper;

    // connect() rejection must propagate (the worker treats it as a failure),
    // but the opened MCP session must still be torn down — not leaked.
    await expect(
      loop.execute(makeSnap(), {
        driver,
        modelId: 'claude-3',
        clientFactory,
      }),
    ).rejects.toThrow('loopback connect refused');

    expect(callTool).not.toHaveBeenCalled();
    // The leak this test guards: mcp.close(sessionToken) must run in the outer
    // finally regardless of the connect failure.
    expect(mcp.close).toHaveBeenCalledWith('st');
  });

  it('forwards a tool call within the cap', async () => {
    process.env.EVAL_MAX_TOOL_RESULT_BYTES = '100000';
    const { loop } = makeLoop();
    const driver = new MockLLMDriver(EvalProviderENUM.ANTHROPIC);
    driver.queueResponse({
      toolCalls: [{ name: 'capture', args: { ok: true } }],
      tokens: { in: 1, out: 1 },
    });

    const callTool = jest.fn().mockResolvedValue(undefined);
    const clientFactory = () =>
      ({
        connect: jest.fn().mockResolvedValue(undefined),
        callTool,
        close: jest.fn().mockResolvedValue(undefined),
      }) as unknown as McpClientWrapper;

    const result = await loop.execute(makeSnap(), {
      driver,
      modelId: 'claude-3',
      clientFactory,
    });

    expect(callTool).toHaveBeenCalledTimes(1);
    expect(result.errorCode).toBeNull();
  });
});
