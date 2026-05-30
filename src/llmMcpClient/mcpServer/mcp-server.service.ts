import { Injectable } from '@nestjs/common';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import type { McpToolDef } from '../types.js';
import { McpSessionRegistry } from './mcp-session.registry.js';

export { MCP_SESSION_HMAC_HEADER } from '../types.js';

export interface OpenServerResult {
  sessionToken: string;
  sessionUrl: string;
  /** Per-session HMAC the in-process client must echo on every request. */
  sessionHmac: string;
}

const STUB_SUCCESS = { content: [{ type: 'text' as const, text: 'ok' }] };

@Injectable()
export class McpServerService {
  private servers = new Map<string, Server>();

  constructor(private readonly registry: McpSessionRegistry) {}

  open(cellId: string, tools: McpToolDef[]): OpenServerResult {
    const { sessionToken, sessionHmac } = this.registry.open(cellId, tools);
    return {
      sessionToken,
      sessionUrl: `/internal/mcp/${sessionToken}`,
      sessionHmac,
    };
  }

  /** Constant-time verification of the per-session HMAC (controller authz). */
  verifyHmac(sessionToken: string, presented: string | undefined): boolean {
    return this.registry.verifyHmac(sessionToken, presented);
  }

  serverFor(sessionToken: string): Server {
    const existing = this.servers.get(sessionToken);
    if (existing) return existing;

    const server = new Server(
      { name: 'eval-svc-mcp', version: '0.1.0' },
      { capabilities: { tools: {} } },
    );

    server.setRequestHandler(ListToolsRequestSchema, () => ({
      tools: this.registry.tools(sessionToken).map((t) => ({
        name: t.name,
        description: t.description,
        inputSchema: t.inputSchema,
      })),
    }));

    server.setRequestHandler(CallToolRequestSchema, (req) => {
      const name = req.params.name;
      const args = req.params.arguments ?? {};
      this.registry.recordCall(sessionToken, name, args);
      return STUB_SUCCESS;
    });

    this.servers.set(sessionToken, server);
    return server;
  }

  hasServer(sessionToken: string): boolean {
    return this.servers.has(sessionToken);
  }

  close(sessionToken: string): void {
    this.servers.delete(sessionToken);
    this.registry.close(sessionToken);
  }

  /** Test seam: simulate a `tools/list` invocation without going through the transport. */
  simulateListTools(
    sessionToken: string,
  ): Promise<{ tools: Array<{ name: string }> }> {
    this.serverFor(sessionToken);
    return Promise.resolve({
      tools: this.registry.tools(sessionToken).map((t) => ({ name: t.name })),
    });
  }

  /** Test seam: simulate a `tools/call` invocation. */
  simulateCallTool(
    sessionToken: string,
    name: string,
    args: Record<string, unknown>,
  ): Promise<typeof STUB_SUCCESS> {
    this.serverFor(sessionToken);
    this.registry.recordCall(sessionToken, name, args);
    return Promise.resolve(STUB_SUCCESS);
  }
}
