import { jest } from '@jest/globals';
import { MCP_SESSION_HMAC_HEADER } from './types.js';

/**
 * eval-svc-03-F6: the in-process client half of the MEDIUM-2 HMAC defense had no
 * unit coverage. These tests pin the wire contract that must match the server's
 * expectations: connect() builds the StreamableHTTPClientTransport with the
 * x-mcp-session-hmac header set to the supplied HMAC, and callTool forwards the
 * abort signal (H6) — both verified against stubbed SDK Client/transport so a
 * header-name or requestInit-shape drift fails at unit level, not in prod.
 */

// Capture the transport constructor args so we can assert on requestInit.headers.
const transportCtor =
  jest.fn<
    (
      url: URL,
      opts?: { requestInit?: { headers?: Record<string, string> } },
    ) => unknown
  >();

const clientConnect = jest.fn<(transport: unknown) => Promise<void>>();
const clientListTools =
  jest.fn<() => Promise<{ tools: Array<{ name: string }> }>>();
const clientCallTool =
  jest.fn<
    (
      req: { name: string; arguments: unknown },
      schema: unknown,
      opts?: { signal?: AbortSignal },
    ) => Promise<unknown>
  >();
const clientClose = jest.fn<() => Promise<void>>();

jest.unstable_mockModule('@modelcontextprotocol/sdk/client/index.js', () => ({
  Client: jest.fn(() => ({
    connect: clientConnect,
    listTools: clientListTools,
    callTool: clientCallTool,
    close: clientClose,
  })),
}));

jest.unstable_mockModule(
  '@modelcontextprotocol/sdk/client/streamableHttp.js',
  () => ({
    StreamableHTTPClientTransport: jest.fn((url: URL, opts?: unknown) => {
      transportCtor(url, opts as never);
      return { __isTransport: true };
    }),
  }),
);

const { McpClientWrapper } = await import('./mcpClient.js');

describe('McpClientWrapper (eval-svc-03-F6)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    clientConnect.mockResolvedValue(undefined);
    clientClose.mockResolvedValue(undefined);
  });

  it('wires the x-mcp-session-hmac header into the transport requestInit on connect', async () => {
    const wrapper = new McpClientWrapper();
    await wrapper.connect(
      '/internal/mcp/st',
      'http://localhost:3002',
      'hmac-x',
    );

    expect(transportCtor).toHaveBeenCalledTimes(1);
    const [url, opts] = transportCtor.mock.calls[0];
    expect(url.toString()).toBe('http://localhost:3002/internal/mcp/st');
    expect(opts?.requestInit?.headers).toEqual({
      [MCP_SESSION_HMAC_HEADER]: 'hmac-x',
    });
    expect(clientConnect).toHaveBeenCalledTimes(1);
  });

  it('omits requestInit when no HMAC is supplied (test-seam path)', async () => {
    const wrapper = new McpClientWrapper();
    await wrapper.connect('/internal/mcp/st', 'http://localhost:3002');

    const [, opts] = transportCtor.mock.calls[0];
    expect(opts?.requestInit).toBeUndefined();
  });

  it('forwards the abort signal to client.callTool (H6)', async () => {
    clientCallTool.mockResolvedValue({ ok: true });
    const wrapper = new McpClientWrapper();
    await wrapper.connect('/internal/mcp/st', 'http://localhost:3002', 'h');

    const signal = new AbortController().signal;
    await wrapper.callTool({ name: 'capture', args: { a: 1 } }, signal);

    expect(clientCallTool).toHaveBeenCalledWith(
      { name: 'capture', arguments: { a: 1 } },
      undefined,
      { signal },
    );
  });

  it('passes undefined call-options when no signal is supplied', async () => {
    clientCallTool.mockResolvedValue({ ok: true });
    const wrapper = new McpClientWrapper();
    await wrapper.connect('/internal/mcp/st', 'http://localhost:3002', 'h');

    await wrapper.callTool({ name: 'capture', args: {} });

    expect(clientCallTool).toHaveBeenCalledWith(
      { name: 'capture', arguments: {} },
      undefined,
      undefined,
    );
  });

  it('throws when listTools/callTool are called before connect', async () => {
    const wrapper = new McpClientWrapper();
    await expect(wrapper.listTools()).rejects.toThrow('not connected');
    await expect(wrapper.callTool({ name: 'x', args: {} })).rejects.toThrow(
      'not connected',
    );
  });

  it('maps listTools results to McpToolDef shape (description/inputSchema defaults)', async () => {
    clientListTools.mockResolvedValue({
      tools: [{ name: 'capture' }] as Array<{ name: string }>,
    });
    const wrapper = new McpClientWrapper();
    await wrapper.connect('/internal/mcp/st', 'http://localhost:3002', 'h');

    const tools = await wrapper.listTools();
    expect(tools).toEqual([
      { name: 'capture', description: '', inputSchema: {} },
    ]);
  });

  it('close() tears down the client and is safe to call when never connected', async () => {
    const wrapper = new McpClientWrapper();
    // Not connected yet — must not throw.
    await expect(wrapper.close()).resolves.toBeUndefined();

    await wrapper.connect('/internal/mcp/st', 'http://localhost:3002', 'h');
    await wrapper.close();
    expect(clientClose).toHaveBeenCalledTimes(1);
  });
});
