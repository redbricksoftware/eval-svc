import { McpServerController } from './mcp-server.controller.js';
import {
  McpServerService,
  MCP_SESSION_HMAC_HEADER,
} from './mcp-server.service.js';
import { McpSessionRegistry } from './mcp-session.registry.js';
import type { Request, Response } from 'express';
import type { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';

/** Inject a fake transport into the controller's private Map for the session. */
function seedTransport(
  controller: McpServerController,
  sessionToken: string,
): { close: jest.Mock } {
  const transport = { close: jest.fn().mockResolvedValue(undefined) };
  (
    controller as unknown as {
      transports: Map<string, StreamableHTTPServerTransport>;
    }
  ).transports.set(
    sessionToken,
    transport as unknown as StreamableHTTPServerTransport,
  );
  return transport;
}

describe('McpServerController transport eviction (M1)', () => {
  it('evict() closes the transport and removes it from the map', async () => {
    const svc = new McpServerService(new McpSessionRegistry());
    const controller = new McpServerController(svc);
    const transport = seedTransport(controller, 'sess-1');
    expect(controller.hasTransport('sess-1')).toBe(true);

    await controller.evict('sess-1');

    expect(transport.close).toHaveBeenCalledTimes(1);
    expect(controller.hasTransport('sess-1')).toBe(false);
    expect(controller.transportCount()).toBe(0);
  });

  it('evict() is idempotent when no transport exists', async () => {
    const svc = new McpServerService(new McpSessionRegistry());
    const controller = new McpServerController(svc);
    await expect(controller.evict('missing')).resolves.toBeUndefined();
  });

  it('McpServerService.close() drives controller eviction after onModuleInit wiring', async () => {
    const svc = new McpServerService(new McpSessionRegistry());
    const controller = new McpServerController(svc);
    controller.onModuleInit(); // registers the evictor with the service

    const session = svc.open('cell-1', []);
    const transport = seedTransport(controller, session.sessionToken);
    expect(controller.transportCount()).toBe(1);

    await svc.close(session.sessionToken);

    expect(transport.close).toHaveBeenCalledTimes(1);
    expect(controller.hasTransport(session.sessionToken)).toBe(false);
    expect(controller.transportCount()).toBe(0);
  });
});

describe('McpServerController session-existence gate (eval-svc-03-F2)', () => {
  function makeReqRes(token: string, hmac: string) {
    const req = {
      header: (name: string) =>
        name === MCP_SESSION_HMAC_HEADER ? hmac : undefined,
      body: {},
    } as unknown as Request;
    const status = jest.fn().mockReturnThis();
    const json = jest.fn().mockReturnThis();
    const res = { status, json } as unknown as Response;
    return { req, res, status, json, token };
  }

  it('404s a swept/closed token even when its HMAC still verifies, without allocating a server', async () => {
    const registry = new McpSessionRegistry();
    const svc = new McpServerService(registry);
    const controller = new McpServerController(svc);

    const session = svc.open('cell-1', []);
    // Capture the still-valid HMAC, then evict the session (TTL sweep / close).
    const hmac = session.sessionHmac;
    await svc.close(session.sessionToken);

    const { req, res, status, json } = makeReqRes(session.sessionToken, hmac);
    await controller.handle(session.sessionToken, req, res);

    // HMAC still verifies for the swept token...
    expect(svc.verifyHmac(session.sessionToken, hmac)).toBe(true);
    // ...but the gate rejects it as 404 and never resurrects a Server.
    expect(status).toHaveBeenCalledWith(404);
    expect(json).toHaveBeenCalledWith({
      message: 'no live MCP session for token',
    });
    expect(svc.hasServer(session.sessionToken)).toBe(false);
  });

  it('401s a token whose HMAC is missing/invalid before the session check', async () => {
    const svc = new McpServerService(new McpSessionRegistry());
    const controller = new McpServerController(svc);
    const session = svc.open('cell-1', []);

    const { req, res, status } = makeReqRes(session.sessionToken, 'wrong-hmac');
    await controller.handle(session.sessionToken, req, res);

    expect(status).toHaveBeenCalledWith(401);
  });

  it('connects and reuses a StreamableHTTPServerTransport for a live session', async () => {
    const svc = new McpServerService(new McpSessionRegistry());
    const controller = new McpServerController(svc);
    controller.onModuleInit();

    const session = svc.open('cell-live', []);
    const fakeTransport = {
      handleRequest: jest.fn().mockResolvedValue(undefined),
      close: jest.fn().mockResolvedValue(undefined),
    };
    const fakeServer = { connect: jest.fn().mockResolvedValue(undefined) };
    jest.spyOn(svc, 'serverFor').mockReturnValue(fakeServer as never);
    // Pre-seed once to verify reuse; also test fresh connect via another session
    const { req, res } = makeReqRes(session.sessionToken, session.sessionHmac);
    seedTransport(controller, session.sessionToken);
    const seeded = (
      controller as unknown as {
        transports: Map<string, { handleRequest: jest.Mock }>;
      }
    ).transports.get(session.sessionToken)!;
    seeded.handleRequest = fakeTransport.handleRequest;

    await controller.handle(session.sessionToken, req, res);
    expect(fakeTransport.handleRequest).toHaveBeenCalledWith(req, res, {});
    expect(fakeServer.connect).not.toHaveBeenCalled();

    // Fresh session triggers transport creation + server.connect + map insert
    const session2 = svc.open('cell-fresh', []);
    const { req: req2, res: res2 } = makeReqRes(
      session2.sessionToken,
      session2.sessionHmac,
    );
    (req2 as unknown as Record<string, unknown>).method = 'POST';
    (req2 as unknown as Record<string, unknown>).headers = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    };
    (res2 as unknown as Record<string, unknown>).headersSent = false;
    (res2 as unknown as Record<string, unknown>).writeHead = jest
      .fn()
      .mockReturnValue(res2);
    (res2 as unknown as Record<string, unknown>).end = jest.fn();
    (res2 as unknown as Record<string, unknown>).on = jest.fn();

    // Use a real dummy Server whose connect captures the transport
    await controller.handle(session2.sessionToken, req2, res2);
    expect(controller.hasTransport(session2.sessionToken)).toBe(true);
    expect(fakeServer.connect).toHaveBeenCalledTimes(1);

    await svc.close(session.sessionToken);
    await svc.close(session2.sessionToken);
  });
});
