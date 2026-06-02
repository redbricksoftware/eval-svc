import { McpServerController } from './mcp-server.controller.js';
import { McpServerService } from './mcp-server.service.js';
import { McpSessionRegistry } from './mcp-session.registry.js';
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
