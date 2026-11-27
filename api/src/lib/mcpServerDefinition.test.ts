import { McpDefinitionError, resolveMcpLaunchTarget, validateMcpServerUrl } from './mcpServerDefinition';
import { maskSecret } from './secretMasking';

describe('MCP server launch targets', () => {
  it('defaults to stdio and requires a command', () => {
    expect(() => resolveMcpLaunchTarget({})).toThrow(McpDefinitionError);
    expect(resolveMcpLaunchTarget({ command: ' node ', args: ['server.js'] })).toEqual({
      transport: 'stdio', command: 'node', args: '["server.js"]', env: '{}', cwd: null, url: null, headers: '{}', forward_run_identity: 0,
    });
  });

  it('builds a hosted target and drops stdio fields', () => {
    expect(resolveMcpLaunchTarget({
      transport: 'streamable-http', url: 'http://127.0.0.1:3640/api/mcp', command: 'ignored',
      headers: { 'X-Client': 'agent-hq' }, forward_run_identity: true,
    })).toEqual({
      transport: 'streamable-http', command: null, args: '[]', env: '{}', cwd: null,
      url: 'http://127.0.0.1:3640/api/mcp', headers: '{"X-Client":"agent-hq"}', forward_run_identity: 1,
    });
  });

  it('rejects unknown transports, credentials in URLs and bad headers', () => {
    expect(() => resolveMcpLaunchTarget({ transport: 'websocket', url: 'http://x' })).toThrow(/transport must be one of/);
    expect(() => resolveMcpLaunchTarget({ transport: 'sse' })).toThrow(/url is required/);
    expect(() => validateMcpServerUrl('ftp://host/mcp')).toThrow(/http or https/);
    expect(() => validateMcpServerUrl('https://user:pass@host/mcp')).toThrow(/username or password/);
    expect(() => validateMcpServerUrl('https://host/mcp?api_key=abc')).toThrow(/credential/);
    expect(() => validateMcpServerUrl('https://host/mcp?access_token=abc')).toThrow(/credential/);
    expect(validateMcpServerUrl('https://host/mcp?rev=2026-11-27')).toBe('https://host/mcp?rev=2026-11-27');
    expect(() => resolveMcpLaunchTarget({ transport: 'sse', url: 'http://h/mcp', headers: { 'bad name': 'x' } })).toThrow(/invalid header name/);
    expect(() => resolveMcpLaunchTarget({ transport: 'sse', url: 'http://h/mcp', headers: { A: 'x\ny' } })).toThrow(/single-line/);
    expect(() => resolveMcpLaunchTarget({ transport: 'sse', url: 'http://h/mcp', headers: { A: 1 } })).toThrow(/single-line/);
  });

  it('keeps stored values on update, including masked headers sent back unchanged', () => {
    const existing = {
      transport: 'streamable-http', command: null, args: '[]', env: '{}', cwd: null,
      url: 'http://127.0.0.1:3640/api/mcp', headers: JSON.stringify({ Authorization: 'Bearer a-long-shared-secret' }), forward_run_identity: 1,
    };
    const masked = maskSecret('Bearer a-long-shared-secret');
    const updated = resolveMcpLaunchTarget({ headers: { Authorization: masked, 'X-New': 'v' } }, existing);
    expect(JSON.parse(updated.headers)).toEqual({ Authorization: 'Bearer a-long-shared-secret', 'X-New': 'v' });
    expect(updated.url).toBe(existing.url);
    expect(updated.forward_run_identity).toBe(1);
  });

  it('clears the other kind of fields when the transport changes', () => {
    const stdio = { transport: 'stdio', command: 'node', args: '["a"]', env: '{"K":"v"}', cwd: '/tmp', url: null, headers: '{}', forward_run_identity: 0 };
    const hosted = resolveMcpLaunchTarget({ transport: 'streamable-http', url: 'https://host/mcp' }, stdio);
    expect(hosted).toMatchObject({ command: null, args: '[]', env: '{}', cwd: null, headers: '{}' });
    expect(() => resolveMcpLaunchTarget({ transport: 'stdio' }, { ...stdio, transport: 'sse', command: null, url: 'https://host/mcp' })).toThrow(/command is required/);
  });
});
