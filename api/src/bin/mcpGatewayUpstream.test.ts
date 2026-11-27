import { parseGatewayUpstream } from './mcpGatewayUpstream';

describe('MCP gateway upstream configuration', () => {
  it('parses a stdio upstream', () => {
    expect(parseGatewayUpstream(JSON.stringify({ command: 'node', args: ['s.js'], cwd: '/srv', env: { A: 'b' }, allowedTools: ['t'] })))
      .toEqual({ kind: 'stdio', command: 'node', args: ['s.js'], cwd: '/srv', env: { A: 'b' }, allowedTools: ['t'] });
  });

  it('parses a hosted upstream', () => {
    expect(parseGatewayUpstream(JSON.stringify({
      transport: 'streamable-http', url: 'http://127.0.0.1:3640/api/mcp', headers: { Authorization: 'Bearer k' }, forwardRunIdentity: true, allowedTools: null,
    }))).toEqual({
      kind: 'hosted', transport: 'streamable-http', url: 'http://127.0.0.1:3640/api/mcp', headers: { Authorization: 'Bearer k' }, forwardRunIdentity: true, allowedTools: null,
    });
  });

  it('refuses malformed configuration without echoing it', () => {
    for (const raw of [
      'not json',
      JSON.stringify({ args: [] }),
      JSON.stringify({ command: 'node', args: [1] }),
      JSON.stringify({ url: 'http://h/mcp', transport: 'websocket', allowedTools: null }),
      JSON.stringify({ url: 'file:///etc/passwd', transport: 'sse', allowedTools: null }),
      JSON.stringify({ url: 'http://u:secret-password@h/mcp', transport: 'sse', allowedTools: null }),
      JSON.stringify({ url: 'http://h/mcp', transport: 'sse', headers: { A: 1 }, allowedTools: null }),
      JSON.stringify({ url: 'http://h/mcp', transport: 'sse', allowedTools: 'all' }),
    ]) {
      expect(() => parseGatewayUpstream(raw)).toThrow('Invalid Agent HQ MCP gateway configuration');
      try { parseGatewayUpstream(raw); } catch (error) { expect(String(error)).not.toContain('secret-password'); }
    }
  });
});
