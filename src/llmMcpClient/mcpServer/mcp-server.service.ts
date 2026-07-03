import { Injectable, type OnModuleInit } from '@nestjs/common';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  CallToolRequestSchema,
  ErrorCode,
  ListToolsRequestSchema,
  McpError,
} from '@modelcontextprotocol/sdk/types.js';
import type { McpToolDef } from '../types.js';
import { McpSessionRegistry } from './mcp-session.registry.js';
import { maxToolArgsBytes } from '../cellLoop.js';

export { MCP_SESSION_HMAC_HEADER } from '../types.js';

export interface OpenServerResult {
  sessionToken: string;
  sessionUrl: string;
  /** Per-session HMAC the in-process client must echo on every request. */
  sessionHmac: string;
}

const STUB_SUCCESS = { content: [{ type: 'text' as const, text: 'ok' }] };

@Injectable()
export class McpServerService implements OnModuleInit {
  private servers = new Map<string, Server>();

  /**
   * M1: callback that closes + drops the HTTP transport the controller owns for
   * a session. The controller owns the transport map (it constructs the
   * StreamableHTTPServerTransport per request), so it registers its eviction
   * here; close() then tears the transport down alongside the Server and the
   * registry session. Without this, the controller's transports Map (and each
   * transport's open handles) leaked forever — close() only ever cleared the
   * service's own maps. May fail (returns a promise); close() awaits it so a
   * caller can be sure the transport is fully torn down.
   */
  private transportEvictor: ((sessionToken: string) => Promise<void>) | null =
    null;

  constructor(private readonly registry: McpSessionRegistry) {}

  /**
   * EVALSVC-PERF-002: registers this service's own close() as the registry's
   * TTL-sweep full-teardown callback, so a leaked session (crashed/wedged
   * client that never calls close()) is torn down completely by the sweep —
   * Server + controller-owned HTTP transport + registry entry — instead of
   * only the lightweight registry Map entry. Registered here (not in the
   * registry's constructor) to avoid a circular constructor dependency —
   * this service already depends on the registry.
   */
  onModuleInit(): void {
    this.registry.registerFullTeardown((sessionToken) =>
      this.close(sessionToken),
    );
  }

  /**
   * M1: the controller registers its transport-eviction function here so the
   * service can drive transport teardown from close() without importing the
   * controller (which would create a circular dependency).
   */
  registerTransportEvictor(
    evict: (sessionToken: string) => Promise<void>,
  ): void {
    this.transportEvictor = evict;
  }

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

  /**
   * eval-svc-03-F2: whether a live registry session backs this token. The HMAC
   * verify alone passes for a swept/closed token, so the controller also gates
   * on this to avoid resurrecting an empty Server for a stale/replayed token.
   */
  hasSession(sessionToken: string): boolean {
    return this.registry.hasSession(sessionToken);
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

    server.setRequestHandler(CallToolRequestSchema, (req) =>
      this.enforceCapAndRecord(
        sessionToken,
        req.params.name,
        req.params.arguments ?? {},
      ),
    );

    this.servers.set(sessionToken, server);
    return server;
  }

  /**
   * The exact byte-cap + capture logic the registered `tools/call` handler runs.
   * Extracted so the args-byte-cap (a DoS abuse control) can be exercised through
   * a stable public seam instead of reflecting into the SDK's private
   * `_requestHandlers` map (eval-svc-03-F5). Capture-only: no tool is executed;
   * the serialized args are persisted verbatim in run_cells.capturedToolArgs.
   */
  enforceCapAndRecord(
    sessionToken: string,
    name: string,
    args: Record<string, unknown>,
  ): typeof STUB_SUCCESS {
    const serialized = JSON.stringify(args);
    if (Buffer.byteLength(serialized) > maxToolArgsBytes()) {
      throw new McpError(ErrorCode.InvalidParams, 'tool args exceed cap');
    }
    this.registry.recordCall(sessionToken, name, args);
    return STUB_SUCCESS;
  }

  hasServer(sessionToken: string): boolean {
    return this.servers.has(sessionToken);
  }

  async close(sessionToken: string): Promise<void> {
    // M1: tear down the controller-owned HTTP transport first (close its open
    // handles + drop it from the controller's Map), then the Server and the
    // registry session. Evictor is null in unit tests that never register a
    // controller — the rest of close() still runs.
    if (this.transportEvictor) {
      await this.transportEvictor(sessionToken);
    }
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
