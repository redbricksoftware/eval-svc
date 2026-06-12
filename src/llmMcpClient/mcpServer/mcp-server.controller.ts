import {
  All,
  Controller,
  Param,
  Req,
  Res,
  type OnModuleInit,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {
  McpServerService,
  MCP_SESSION_HMAC_HEADER,
} from './mcp-server.service.js';

/**
 * INTERNAL ONLY — per spec §7.1, the future svc proxy MUST NOT forward
 * `/internal/*`. The PRIMARY control is the proxy allow-list + network
 * isolation (see meta/processes/runbooks/eval-svc-network-isolation.md): this
 * route must be unreachable from outside the service's network namespace.
 *
 * DEFENSE-IN-DEPTH (eval-svc-findings MEDIUM-2): on top of network isolation,
 * every request must carry a per-session HMAC header
 * (`x-mcp-session-hmac`) that only the in-process client knows. The signing
 * secret is regenerated per process, so the sessionToken alone (which appears
 * in the URL path and could be logged) is not sufficient to drive a session —
 * a token captured from logs or a prior process cannot be replayed. The HMAC
 * is verified with `crypto.timingSafeEqual`; a missing/invalid signature is a
 * 401 before the request ever reaches the MCP transport.
 *
 * Hosts the MCP Streamable HTTP transport per session (one transport instance
 * per session token).
 */
@Controller('internal/mcp')
export class McpServerController implements OnModuleInit {
  private transports = new Map<string, StreamableHTTPServerTransport>();

  constructor(private readonly mcp: McpServerService) {}

  onModuleInit(): void {
    // M1: register transport eviction so McpServerService.close() can tear down
    // the controller-owned transport for a session (the service can't import the
    // controller without a circular dependency).
    this.mcp.registerTransportEvictor((token) => this.evict(token));
  }

  /**
   * M1: close + drop the HTTP transport for a session. Called by
   * McpServerService.close() when a cell's MCP session ends. Without this the
   * transports Map (and each transport's open handles) leaked for the life of
   * the process. Idempotent: a no-op if the session has no live transport.
   */
  async evict(sessionToken: string): Promise<void> {
    const transport = this.transports.get(sessionToken);
    if (!transport) return;
    this.transports.delete(sessionToken);
    await transport.close();
  }

  /** Test seam: how many live transports the controller is holding. */
  transportCount(): number {
    return this.transports.size;
  }

  /** Test seam: whether a session has a live transport. */
  hasTransport(sessionToken: string): boolean {
    return this.transports.has(sessionToken);
  }

  @All(':sessionToken')
  async handle(
    @Param('sessionToken') sessionToken: string,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    // Defense-in-depth authz: reject any request whose per-session HMAC is
    // missing or does not match (constant-time compare in the registry).
    const presented = req.header(MCP_SESSION_HMAC_HEADER);
    if (!this.mcp.verifyHmac(sessionToken, presented)) {
      res.status(401).json({ message: 'invalid or missing MCP session HMAC' });
      return;
    }

    // eval-svc-03-F2: the HMAC verify only proves the registry would have signed
    // this token — it still passes for a session already evicted by the TTL
    // sweep or close(). Without this gate, serverFor() would lazily resurrect a
    // fresh empty Server + transport for a swept/replayed token and hold it
    // until process restart (an unbounded-growth handle leak). Reject a token
    // with no live session.
    if (!this.mcp.hasSession(sessionToken)) {
      res.status(404).json({ message: 'no live MCP session for token' });
      return;
    }

    const server = this.mcp.serverFor(sessionToken);

    let transport = this.transports.get(sessionToken);
    if (!transport) {
      transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => sessionToken,
      });
      await server.connect(transport);
      this.transports.set(sessionToken, transport);
    }

    await transport.handleRequest(req, res, req.body);
  }
}
