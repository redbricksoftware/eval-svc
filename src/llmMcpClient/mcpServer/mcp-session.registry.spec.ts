import { McpSessionRegistry } from './mcp-session.registry';

describe('McpSessionRegistry', () => {
  it('opens a session and returns a session token', () => {
    const reg = new McpSessionRegistry();
    const { sessionToken } = reg.open('cell-1', [
      { name: 'create_invoice', description: 'd', inputSchema: {} },
    ]);
    expect(sessionToken).toMatch(/^[0-9a-f-]{36}$/);
    expect(reg.tools(sessionToken)).toHaveLength(1);
    expect(reg.cellIdOf(sessionToken)).toBe('cell-1');
  });

  it('records a tool call into pendingCapture', () => {
    const reg = new McpSessionRegistry();
    const { sessionToken } = reg.open('cell-1', []);
    reg.recordCall(sessionToken, 'create_invoice', { customer_name: 'Acme' });
    expect(reg.getCapture('cell-1')).toEqual({
      name: 'create_invoice',
      args: { customer_name: 'Acme' },
    });
  });

  it('returns null capture when no call was recorded', () => {
    const reg = new McpSessionRegistry();
    reg.open('cell-1', []);
    expect(reg.getCapture('cell-1')).toBeNull();
  });

  it('only records the FIRST tool call per session (subsequent are ignored)', () => {
    const reg = new McpSessionRegistry();
    const { sessionToken } = reg.open('cell-1', []);
    reg.recordCall(sessionToken, 'first', {});
    reg.recordCall(sessionToken, 'second', {});
    expect(reg.getCapture('cell-1')?.name).toBe('first');
  });

  it('close() removes the session and clears state', () => {
    const reg = new McpSessionRegistry();
    const { sessionToken } = reg.open('cell-1', []);
    reg.close(sessionToken);
    expect(reg.cellIdOf(sessionToken)).toBeNull();
  });

  it('two concurrent sessions do not cross-contaminate', () => {
    const reg = new McpSessionRegistry();
    const a = reg.open('cell-A', [
      { name: 'a', description: 'd', inputSchema: {} },
    ]);
    const b = reg.open('cell-B', [
      { name: 'b', description: 'd', inputSchema: {} },
    ]);
    reg.recordCall(a.sessionToken, 'a', { x: 1 });
    reg.recordCall(b.sessionToken, 'b', { x: 2 });
    expect(reg.getCapture('cell-A')).toEqual({ name: 'a', args: { x: 1 } });
    expect(reg.getCapture('cell-B')).toEqual({ name: 'b', args: { x: 2 } });
  });
});
