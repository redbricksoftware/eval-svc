import { All, Controller, Param, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { McpServerService } from './mcp-server.service';

/**
 * INTERNAL ONLY — per spec §7.1, the future svc proxy MUST NOT forward
 * `/internal/*`. Security relies on the proxy allow-list, not on guards
 * inside eval-svc. Do not add this route to any public-facing proxy.
 *
 * Hosts the MCP Streamable HTTP transport per session. The session token
 * encodes both authn (anyone holding the token can drive the session) and
 * routing (one transport instance per session).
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
