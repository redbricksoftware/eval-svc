import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { MCP_SESSION_HMAC_HEADER } from './types.js';
import type { McpToolDef, ToolCall } from './types.js';

export class McpClientWrapper {
  private client: Client | null = null;
  private transport: StreamableHTTPClientTransport | null = null;

  /**
   * @param sessionHmac per-session HMAC issued by McpServerService.open();
   *   echoed on every request via the `x-mcp-session-hmac` header so the
   *   server can authenticate this in-process client (defense-in-depth on top
   *   of network isolation, eval-svc-findings MEDIUM-2). Optional only so test
   *   seams can omit it; production callers always pass it.
   */
  async connect(
    sessionUrl: string,
    baseUrl: string,
    sessionHmac?: string,
  ): Promise<void> {
    const url = new URL(sessionUrl, baseUrl);
    const headers: Record<string, string> = {};
    if (sessionHmac) headers[MCP_SESSION_HMAC_HEADER] = sessionHmac;
    // EVALSVC-ARCH-003/TEST-003: this is a loopback call into this SAME
    // process's own HTTP server. InternalGuard is now an APP_GUARD provider
    // applied to every AppModule composition (not just the production
    // bootstrap() path), so this request needs the shared internal bearer
    // token like every other non-health route — the per-session HMAC above
    // is a SEPARATE, additional check (McpServerController's own authz).
    if (process.env.EVAL_INTERNAL_TOKEN) {
      headers['Authorization'] = `Bearer ${process.env.EVAL_INTERNAL_TOKEN}`;
    }
    this.transport = new StreamableHTTPClientTransport(url, {
      requestInit: Object.keys(headers).length > 0 ? { headers } : undefined,
    });
    this.client = new Client(
      { name: 'eval-svc-cell', version: '0.1.0' },
      { capabilities: {} },
    );
    await this.client.connect(this.transport);
  }

  async listTools(): Promise<McpToolDef[]> {
    if (!this.client) throw new Error('McpClientWrapper not connected');
    const r = await this.client.listTools();
    return r.tools.map((t) => ({
      name: t.name,
      description: t.description ?? '',
      inputSchema: t.inputSchema ?? {},
    }));
  }

  /**
   * @param signal optional abort signal (the cell's wall-clock timeout). H6 —
   *   without it a wedged tool call isn't bounded; the cell loop already aborts
   *   on timeout but `callTool` must observe the signal to actually unblock.
   */
  async callTool(call: ToolCall, signal?: AbortSignal): Promise<unknown> {
    if (!this.client) throw new Error('McpClientWrapper not connected');
    return this.client.callTool(
      { name: call.name, arguments: call.args },
      undefined,
      signal ? { signal } : undefined,
    );
  }

  async close(): Promise<void> {
    await this.client?.close();
    this.client = null;
    this.transport = null;
  }
}
