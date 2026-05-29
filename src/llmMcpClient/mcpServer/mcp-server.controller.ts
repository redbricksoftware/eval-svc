import { All, Controller, Param, Req, Res } from '@nestjs/common';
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
export class McpServerController {
  private transports = new Map<string, StreamableHTTPServerTransport>();

  constructor(private readonly mcp: McpServerService) {}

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
