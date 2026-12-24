import { EvalProviderENUM } from '@redbricksoftware/eval-svc-shared-dto/enums/eval-provider.enum';
import { EvalRunCellStatusENUM } from '@redbricksoftware/eval-svc-shared-dto/enums/eval-run-cell-status.enum';
import { CellLoop, maxToolArgsBytes } from './cellLoop.js';
import type { CellInputSnapshot } from './cellLoop.js';
import { DriverError } from './errors.js';
import type { LLMDriver } from './types.js';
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

/** Minimal LLMDriver stub for rejections MockLLMDriver's queueError can't
 * express (it only accepts DriverError instances) — a plain Error or a
 * nullish rejection. */
function makeRejectingDriver(rejection: unknown): LLMDriver {
  return {
    provider: EvalProviderENUM.ANTHROPIC,
    invoke: jest.fn().mockRejectedValue(rejection),
  };
}

describe('CellLoop forceToolUse AUTO (F1)', () => {
  it('records a correct no-tool response as SUCCESS, not FAILED, when forceToolUse is AUTO', async () => {
    const { loop } = makeLoop();
    const driver = new MockLLMDriver(EvalProviderENUM.ANTHROPIC);
    driver.queueResponse({ toolCalls: [], tokens: { in: 1, out: 1 } });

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
      forceToolUse: 'AUTO',
      clientFactory,
    });

    expect(callTool).not.toHaveBeenCalled();
    expect(result.errorCode).toBeNull();
    expect(result.status).not.toBe(EvalRunCellStatusENUM.FAILED);
    // Matches the untouched status a normal completed cell gets — CellLoop
    // never assigns a distinct "success" status itself (PASSED/FAILED
    // grading happens downstream); see cellLoop.ts's RUNNING initializer.
    expect(result.status).toBe(EvalRunCellStatusENUM.RUNNING);
  });

  it('still fails with NO_TOOL_CALL when forceToolUse is ANY (regression guard)', async () => {
    const { loop } = makeLoop();
    const driver = new MockLLMDriver(EvalProviderENUM.ANTHROPIC);
    driver.queueResponse({ toolCalls: [], tokens: { in: 1, out: 1 } });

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
      forceToolUse: 'ANY',
      clientFactory,
    });

    expect(callTool).not.toHaveBeenCalled();
    expect(result.errorCode).toBe('NO_TOOL_CALL');
    expect(result.status).toBe(EvalRunCellStatusENUM.FAILED);
  });

  it('still fails with NO_TOOL_CALL when forceToolUse is omitted (default)', async () => {
    const { loop } = makeLoop();
    const driver = new MockLLMDriver(EvalProviderENUM.ANTHROPIC);
    driver.queueResponse({ toolCalls: [], tokens: { in: 1, out: 1 } });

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
    expect(result.errorCode).toBe('NO_TOOL_CALL');
    expect(result.status).toBe(EvalRunCellStatusENUM.FAILED);
  });
});

describe('CellLoop forceToolUse ANY — truncation/refusal → ERRORED (Phase B)', () => {
  const clientFactory = () =>
    ({
      connect: jest.fn().mockResolvedValue(undefined),
      callTool: jest.fn().mockResolvedValue(undefined),
      close: jest.fn().mockResolvedValue(undefined),
    }) as unknown as McpClientWrapper;

  it('scores a truncated tool-less response ERRORED/MODEL_OUTPUT_TRUNCATED, not NO_TOOL_CALL/FAILED', async () => {
    const { loop } = makeLoop();
    const driver = new MockLLMDriver(EvalProviderENUM.ANTHROPIC);
    driver.queueResponse({
      toolCalls: [],
      tokens: { in: 1, out: 1 },
      finishReason: 'length',
    });

    const result = await loop.execute(makeSnap(), {
      driver,
      modelId: 'claude-3',
      forceToolUse: 'ANY',
      clientFactory,
    });

    expect(result.errorCode).toBe('MODEL_OUTPUT_TRUNCATED');
    expect(result.status).toBe(EvalRunCellStatusENUM.ERRORED);
  });

  it('scores a refused tool-less response ERRORED/MODEL_REFUSED', async () => {
    const { loop } = makeLoop();
    const driver = new MockLLMDriver(EvalProviderENUM.ANTHROPIC);
    driver.queueResponse({
      toolCalls: [],
      tokens: { in: 1, out: 1 },
      finishReason: 'refusal',
    });

    const result = await loop.execute(makeSnap(), {
      driver,
      modelId: 'claude-3',
      forceToolUse: 'ANY',
      clientFactory,
    });

    expect(result.errorCode).toBe('MODEL_REFUSED');
    expect(result.status).toBe(EvalRunCellStatusENUM.ERRORED);
  });
});

describe('CellLoop error-branch coverage (F2/F3)', () => {
  it('errors the cell with MCP_SESSION_LOST when callTool rejects', async () => {
    const { loop } = makeLoop();
    const driver = new MockLLMDriver(EvalProviderENUM.ANTHROPIC);
    driver.queueResponse({
      toolCalls: [{ name: 'capture', args: { ok: true } }],
      tokens: { in: 1, out: 1 },
    });

    const callTool = jest.fn().mockRejectedValue(new Error('mcp session gone'));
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

    expect(result.errorCode).toBe('MCP_SESSION_LOST');
    expect(result.errorMessage).toBe('mcp session gone');
    expect(result.status).toBe(EvalRunCellStatusENUM.ERRORED);
  });

  it('maps a non-DriverError driver rejection to PROVIDER_5XX', async () => {
    const { loop } = makeLoop();
    const driver = makeRejectingDriver(new Error('boom'));

    const clientFactory = () =>
      ({
        connect: jest.fn().mockResolvedValue(undefined),
        callTool: jest.fn().mockResolvedValue(undefined),
        close: jest.fn().mockResolvedValue(undefined),
      }) as unknown as McpClientWrapper;

    const result = await loop.execute(makeSnap(), {
      driver,
      modelId: 'claude-3',
      clientFactory,
    });

    expect(result.errorCode).toBe('PROVIDER_5XX');
    expect(result.errorMessage).toBe('boom');
    expect(result.status).toBe(EvalRunCellStatusENUM.ERRORED);
  });

  it('a real DriverError from the driver still maps to its own code (regression guard)', async () => {
    const { loop } = makeLoop();
    const driver = new MockLLMDriver(EvalProviderENUM.ANTHROPIC);
    driver.queueError(new DriverError('PROVIDER_RATE_LIMIT', 'rate limited'));

    const clientFactory = () =>
      ({
        connect: jest.fn().mockResolvedValue(undefined),
        callTool: jest.fn().mockResolvedValue(undefined),
        close: jest.fn().mockResolvedValue(undefined),
      }) as unknown as McpClientWrapper;

    const result = await loop.execute(makeSnap(), {
      driver,
      modelId: 'claude-3',
      clientFactory,
    });

    expect(result.errorCode).toBe('PROVIDER_RATE_LIMIT');
    expect(result.errorMessage).toBe('rate limited');
    expect(result.status).toBe(EvalRunCellStatusENUM.ERRORED);
  });

  it('F2: a nullish driver rejection resolves to an ERRORED cell instead of throwing', async () => {
    const { loop } = makeLoop();
    const driver = makeRejectingDriver(null);

    const clientFactory = () =>
      ({
        connect: jest.fn().mockResolvedValue(undefined),
        callTool: jest.fn().mockResolvedValue(undefined),
        close: jest.fn().mockResolvedValue(undefined),
      }) as unknown as McpClientWrapper;

    const result = await loop.execute(makeSnap(), {
      driver,
      modelId: 'claude-3',
      clientFactory,
    });

    expect(result.errorCode).toBe('PROVIDER_5XX');
    expect(result.status).toBe(EvalRunCellStatusENUM.ERRORED);
    expect(typeof result.errorMessage).toBe('string');
  });

  it('F2: an undefined driver rejection also resolves to an ERRORED cell instead of throwing', async () => {
    const { loop } = makeLoop();
    const driver = makeRejectingDriver(undefined);

    const clientFactory = () =>
      ({
        connect: jest.fn().mockResolvedValue(undefined),
        callTool: jest.fn().mockResolvedValue(undefined),
        close: jest.fn().mockResolvedValue(undefined),
      }) as unknown as McpClientWrapper;

    const result = await loop.execute(makeSnap(), {
      driver,
      modelId: 'claude-3',
      clientFactory,
    });

    expect(result.errorCode).toBe('PROVIDER_5XX');
    expect(result.status).toBe(EvalRunCellStatusENUM.ERRORED);
    expect(typeof result.errorMessage).toBe('string');
  });

  it('F2: a nullish callTool rejection resolves to an ERRORED cell instead of throwing', async () => {
    const { loop } = makeLoop();
    const driver = new MockLLMDriver(EvalProviderENUM.ANTHROPIC);
    driver.queueResponse({
      toolCalls: [{ name: 'capture', args: { ok: true } }],
      tokens: { in: 1, out: 1 },
    });

    const callTool = jest.fn().mockRejectedValue(null);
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

    expect(result.errorCode).toBe('MCP_SESSION_LOST');
    expect(result.status).toBe(EvalRunCellStatusENUM.ERRORED);
    expect(typeof result.errorMessage).toBe('string');
  });
});
