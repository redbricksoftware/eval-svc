import { McpServerService } from './mcp-server.service';
import { McpSessionRegistry } from './mcp-session.registry';

describe('McpServerService', () => {
  it('open() returns a session URL pointing at /internal/mcp/:sessionToken', () => {
    const reg = new McpSessionRegistry();
    const svc = new McpServerService(reg);
    const { sessionToken, sessionUrl } = svc.open('cell-1', [
      { name: 't', description: 'd', inputSchema: {} },
    ]);
    expect(sessionToken).toBeTruthy();
    expect(sessionUrl).toMatch(new RegExp(`/internal/mcp/${sessionToken}$`));
  });

  it('serverFor() lazily creates a Server bound to the session and reuses it', () => {
    const reg = new McpSessionRegistry();
    const svc = new McpServerService(reg);
    const { sessionToken } = svc.open('cell-1', []);
    const a = svc.serverFor(sessionToken);
    const b = svc.serverFor(sessionToken);
    expect(a).toBe(b);
  });

  it('tools/list handler returns the session tools', async () => {
    const reg = new McpSessionRegistry();
    const svc = new McpServerService(reg);
    const tools = [
      {
        name: 'create_invoice',
        description: 'd',
        inputSchema: { type: 'object' },
      },
    ];
    const { sessionToken } = svc.open('cell-1', tools);
    const result = await svc.simulateListTools(sessionToken);
    expect(result.tools).toHaveLength(1);
    expect(result.tools[0].name).toBe('create_invoice');
  });

  it('tools/call handler records into the registry and returns a stub success', async () => {
    const reg = new McpSessionRegistry();
    const svc = new McpServerService(reg);
    const { sessionToken } = svc.open('cell-1', [
      { name: 'create_invoice', description: 'd', inputSchema: {} },
    ]);
    const out = await svc.simulateCallTool(sessionToken, 'create_invoice', {
      customer_name: 'Acme',
    });
    expect(out.content[0].type).toBe('text');
    expect(reg.getCapture('cell-1')).toEqual({
      name: 'create_invoice',
      args: { customer_name: 'Acme' },
    });
  });

  it('close() drops the Server instance for the session', () => {
    const reg = new McpSessionRegistry();
    const svc = new McpServerService(reg);
    const { sessionToken } = svc.open('cell-1', []);
    svc.serverFor(sessionToken);
    svc.close(sessionToken);
    expect(svc.hasServer(sessionToken)).toBe(false);
  });
});
