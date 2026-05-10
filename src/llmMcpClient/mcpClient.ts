import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { McpToolDef, ToolCall } from './types';

export class McpClientWrapper {
  private client: Client | null = null;
  private transport: StreamableHTTPClientTransport | null = null;

  async connect(sessionUrl: string, baseUrl: string): Promise<void> {
    const url = new URL(sessionUrl, baseUrl);
    this.transport = new StreamableHTTPClientTransport(url);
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
      inputSchema: (t.inputSchema ?? {}) as Record<string, unknown>,
    }));
  }

  async callTool(call: ToolCall): Promise<unknown> {
    if (!this.client) throw new Error('McpClientWrapper not connected');
    return this.client.callTool({ name: call.name, arguments: call.args });
  }

  async close(): Promise<void> {
    await this.client?.close();
    this.client = null;
    this.transport = null;
  }
}
