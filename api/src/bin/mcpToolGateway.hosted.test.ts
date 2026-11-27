import http from 'http';
import type { AddressInfo } from 'net';
import path from 'path';
import { z } from 'zod';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';

const API_ROOT = path.resolve(__dirname, '../..');
const GATEWAY = path.resolve(__dirname, 'mcp-tool-gateway.ts');

/** A stateless hosted MCP server with two tools, recording the headers of every request. */
function startHostedServer(seen: Array<http.IncomingHttpHeaders>): Promise<http.Server> {
  const server = http.createServer(async (req, res) => {
    seen.push(req.headers);
    if (req.headers.authorization !== 'Bearer agent-key') {
      res.writeHead(401, { 'content-type': 'application/json' }).end('{"error":"unauthorized"}');
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : undefined;
    const mcp = new McpServer({ name: 'hosted-fixture', version: '1' });
    mcp.registerTool('crm_lookup_lead', { description: 'Look up a lead', inputSchema: { id: z.number() } },
      async ({ id }) => ({ content: [{ type: 'text', text: `lead ${id}` }] }));
    mcp.registerTool('crm_submit_proposal_to_platform', { description: 'Submit', inputSchema: {} },
      async () => ({ content: [{ type: 'text', text: 'submitted' }] }));
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => { void transport.close(); void mcp.close(); });
    await mcp.connect(transport);
    await transport.handleRequest(req, res, body);
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

describe('mcp-tool-gateway with a hosted upstream', () => {
  let hosted: http.Server;
  let broker: http.Server;
  let client: Client | null = null;
  const seen: Array<http.IncomingHttpHeaders> = [];
  const authorizations: Array<Record<string, unknown>> = [];

  beforeEach(async () => {
    seen.length = 0;
    authorizations.length = 0;
    hosted = await startHostedServer(seen);
    broker = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      authorizations.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
    });
    await new Promise<void>((resolve) => broker.listen(0, '127.0.0.1', resolve));
  });

  afterEach(async () => {
    await client?.close().catch(() => undefined);
    client = null;
    await new Promise<void>((resolve) => hosted.close(() => resolve()));
    await new Promise<void>((resolve) => broker.close(() => resolve()));
  });

  async function connect(upstream: Record<string, unknown>): Promise<Client> {
    const env: Record<string, string> = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
    const c = new Client({ name: 'runtime', version: '1' });
    await c.connect(new StdioClientTransport({
      command: process.execPath,
      args: ['--import', 'tsx', GATEWAY],
      cwd: API_ROOT,
      env: {
        ...env,
        AGENT_HQ_MCP_UPSTREAM: JSON.stringify(upstream),
        AGENT_HQ_INTERNAL_BASE_URL: `http://127.0.0.1:${(broker.address() as AddressInfo).port}`,
        AGENT_HQ_EXECUTION_API_KEY: 'execution-key',
        AGENT_HQ_EXECUTION_SERVER_ID: '7',
        AGENT_HQ_EXECUTION_REVISION_ID: 'rev-1',
        AGENT_HQ_INSTANCE_ID: '42',
        AGENT_HQ_DURABLE_RUN_ID: 'durable-42',
      },
      stderr: 'pipe',
    }));
    client = c;
    return c;
  }

  it('filters discovery and calls to the allowlist, sending the credential and run identity', async () => {
    const url = `http://127.0.0.1:${(hosted.address() as AddressInfo).port}/mcp`;
    const c = await connect({
      transport: 'streamable-http', url, headers: { Authorization: 'Bearer agent-key' }, forwardRunIdentity: true,
      allowedTools: ['crm_lookup_lead'],
    });

    const tools = await c.listTools();
    expect(tools.tools.map((tool) => tool.name)).toEqual(['crm_lookup_lead']);

    const allowed = await c.callTool({ name: 'crm_lookup_lead', arguments: { id: 7 } });
    expect(allowed.content).toEqual([{ type: 'text', text: 'lead 7' }]);

    const refused = await c.callTool({ name: 'crm_submit_proposal_to_platform', arguments: {} });
    expect(refused.isError).toBe(true);

    expect(seen.length).toBeGreaterThan(0);
    for (const headers of seen) {
      expect(headers.authorization).toBe('Bearer agent-key');
      expect(headers['x-agent-hq-instance-id']).toBe('42');
      expect(headers['x-agent-hq-durable-run-id']).toBe('durable-42');
    }
    // Launch plus the allowed call were authorized with the broker; the refused call never reached it.
    expect(authorizations.map((body) => [body.phase, body.tool_name ?? null])).toEqual([
      ['launch', null], ['call', null], ['call', 'crm_lookup_lead'],
    ]);
  }, 30_000);

  it('sends no run identity unless the server asks for it', async () => {
    const url = `http://127.0.0.1:${(hosted.address() as AddressInfo).port}/mcp`;
    const c = await connect({ transport: 'streamable-http', url, headers: { Authorization: 'Bearer agent-key' }, allowedTools: null });
    await c.listTools();
    for (const headers of seen) {
      expect(headers['x-agent-hq-instance-id']).toBeUndefined();
      expect(headers['x-agent-hq-durable-run-id']).toBeUndefined();
    }
  }, 30_000);

  it('fails to start when the hosted server rejects the credential', async () => {
    const url = `http://127.0.0.1:${(hosted.address() as AddressInfo).port}/mcp`;
    await expect(connect({ transport: 'streamable-http', url, headers: { Authorization: 'Bearer wrong' }, allowedTools: null })).rejects.toThrow();
  }, 30_000);
});
