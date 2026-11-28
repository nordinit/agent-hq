/**
 * Agent HQ's own MCP server reached over HTTP: the runtime launches the tool gateway over stdio,
 * the gateway connects to /mcp with the agent's key, and /mcp calls the REST API as that agent
 * for that run. This is the path every agent takes once the `agent-hq` server is hosted.
 */
import express from 'express';
import http from 'http';
import type { AddressInfo } from 'net';
import path from 'path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { McpApiAuthError, type McpApiIdentity } from '../lib/mcpApiAuth';
import { createMcpHttpRouter } from '../mcp/httpServer';
import { buildEffectiveAccess } from '../mcp/accessView';

const API_ROOT = path.resolve(__dirname, '../..');
const GATEWAY = path.resolve(__dirname, 'mcp-tool-gateway.ts');
const AGENT_KEY = 'ahq_mcp_agent_key_for_test';

function listen(app: http.RequestListener): Promise<http.Server> {
  const server = http.createServer(app);
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}
const urlOf = (server: http.Server) => `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
const close = (server: http.Server) => new Promise<void>((resolve) => server.close(() => resolve()));

describe('mcp-tool-gateway in front of Agent HQ /mcp', () => {
  let api: http.Server;
  let mcp: http.Server;
  let client: Client | null = null;
  const restCalls: Array<{ path: string; authorization?: string; instance?: string; durable?: string }> = [];
  const brokerCalls: Array<{ phase: string; tool_name?: string }> = [];

  beforeEach(async () => {
    restCalls.length = 0;
    brokerCalls.length = 0;
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    // The REST API /mcp calls back into, and the execution broker the gateway asks before each call.
    const rest = express();
    rest.use(express.json());
    rest.post('/api/v1/execution/authorize', (req, res) => {
      brokerCalls.push({ phase: req.body.phase, tool_name: req.body.tool_name });
      res.json({ allowed: true });
    });
    rest.get('/api/v1/tasks/:id', (req, res) => {
      restCalls.push({
        path: req.path,
        authorization: req.get('authorization'),
        instance: req.get('x-agent-hq-instance-id'),
        durable: req.get('x-agent-hq-durable-run-id'),
      });
      res.json({ id: Number(req.params.id), title: 'Hosted check' });
    });
    api = await listen(rest);

    const app = express();
    app.use(express.json());
    app.use('/mcp', createMcpHttpRouter({
      apiBaseUrl: urlOf(api),
      resolveIdentity: async (key): Promise<McpApiIdentity> => {
        if (key !== AGENT_KEY) throw new McpApiAuthError('Invalid MCP API key', 401, 'mcp_api_key_invalid');
        return { keyId: 5, agentId: 11, tenantId: 1, agentName: 'James', agentSlug: 'james', systemRole: null, keyRole: 'scoped', globalAdminAccess: false, auditActor: 'james', authorityActor: 'james' };
      },
      resolveAccess: async (identity) => buildEffectiveAccess({
        identity: { agent_id: identity.agentId, agent_slug: identity.agentSlug, key_id: identity.keyId, key_role: identity.keyRole, tenant_id: identity.tenantId, project_id: 1 },
        policy_mode: 'explicit', default_policy: 'scoped_runtime', scopes: [],
        enabled_capabilities: ['tasks.read_project_context', 'runs.dispatch', 'host.execute'],
      }),
    }));
    mcp = await listen(app);
  });

  afterEach(async () => {
    await client?.close().catch(() => undefined);
    client = null;
    jest.restoreAllMocks();
    await close(mcp);
    await close(api);
  });

  async function connect(key: string): Promise<Client> {
    const env: Record<string, string> = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
    const c = new Client({ name: 'runtime', version: '1' });
    await c.connect(new StdioClientTransport({
      command: process.execPath,
      args: ['--import', 'tsx', GATEWAY],
      cwd: API_ROOT,
      env: {
        ...env,
        // What materialization writes for a hosted `agent-hq` server.
        AGENT_HQ_MCP_UPSTREAM: JSON.stringify({
          transport: 'streamable-http', url: `${urlOf(mcp)}/mcp`, headers: { Authorization: `Bearer ${key}` },
          forwardRunIdentity: true, allowedTools: null,
        }),
        AGENT_HQ_INTERNAL_BASE_URL: urlOf(api),
        AGENT_HQ_EXECUTION_API_KEY: key,
        AGENT_HQ_EXECUTION_SERVER_ID: '1',
        AGENT_HQ_EXECUTION_REVISION_ID: '00000000-0000-4000-8000-000000000001',
        AGENT_HQ_INSTANCE_ID: '4242',
        AGENT_HQ_DURABLE_RUN_ID: 'durable-4242',
      },
      stderr: 'pipe',
    }));
    client = c;
    return c;
  }

  it("lists the agent's permitted tools and calls the API as that agent, for that run", async () => {
    const c = await connect(AGENT_KEY);
    const names = (await c.listTools()).tools.map((tool) => tool.name);
    expect(names).toContain('agent_hq_get_task');

    const result = await c.callTool({ name: 'agent_hq_get_task', arguments: { task_id: 7 } });
    expect(result.isError).not.toBe(true);
    expect(JSON.stringify(result.content)).toContain('Hosted check');

    expect(restCalls).toEqual([{ path: '/api/v1/tasks/7', authorization: `Bearer ${AGENT_KEY}`, instance: '4242', durable: 'durable-4242' }]);
    expect(brokerCalls).toEqual([
      { phase: 'launch' }, { phase: 'call' }, { phase: 'call', tool_name: 'agent_hq_get_task' },
    ]);
  }, 30_000);

  it('fails to start with a key /mcp does not accept', async () => {
    await expect(connect('ahq_mcp_revoked')).rejects.toThrow();
  }, 30_000);
});
