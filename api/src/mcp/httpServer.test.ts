import express from 'express';
import type { Server } from 'http';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { McpApiAuthError, type McpApiIdentity } from '../lib/mcpApiAuth';
import { createMcpHttpRouter, resolveMcpHttpConfigFromEnv } from './httpServer';
import { buildEffectiveAccess } from './accessView';
import { describeToolAccess } from './accessView';
import { getMcpCatalog } from './catalog';
import { registerAgentHqMcpCatalog } from './registerCatalog';
import { AGENT_HQ_MCP_INSTRUCTIONS } from './serverInstructions';

const VALID_KEY = 'ahq_mcp_valid_test_key';
const DEFAULT_GRANTS = ['tasks.read_project_context', 'workflow_definitions.read_project_scope', 'workflow_definitions.manage_project_scope','runs.dispatch','host.execute'];

function identityFor(agentSlug: string): McpApiIdentity {
  return {
    keyId: 1,
    agentId: 42,
    tenantId: 1,
    agentName: 'Claude Mobile',
    agentSlug,
    systemRole: null,
  keyRole: 'scoped' as const,
    globalAdminAccess: false,
    auditActor: agentSlug,
    authorityActor: agentSlug,
  };
}

async function resolveIdentity(apiKey: string): Promise<McpApiIdentity> {
  if (apiKey !== VALID_KEY) throw new McpApiAuthError('Invalid MCP API key', 401, 'mcp_api_key_invalid');
  return identityFor('claude-mobile');
}

interface Harness {
  baseUrl: string;
  close(): Promise<void>;
}

async function startHarness(options: { capabilities?: string[]; rateLimitRpm?: number; apiBaseUrl?: string; instructions?: string } = {}): Promise<Harness> {
  const app = express();
  app.use(express.json());
  app.use('/mcp', createMcpHttpRouter({
    // No tool call in these tests reaches the API; an unroutable base URL keeps it that way.
    apiBaseUrl: options.apiBaseUrl ?? 'http://127.0.0.1:1',
    resolveAccess: async identity => buildEffectiveAccess({ identity: { agent_id: identity.agentId, agent_slug: identity.agentSlug, key_id: identity.keyId, key_role: identity.keyRole, tenant_id: identity.tenantId, project_id: 1 }, policy_mode: 'explicit', default_policy: 'scoped_runtime', scopes: [], enabled_capabilities: options.capabilities ?? DEFAULT_GRANTS }),
    rateLimitRpm: options.rateLimitRpm,
    resolveIdentity,
    instructions: options.instructions,
  }));

  const server: Server = await new Promise((resolve) => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Failed to bind test server');

  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    }),
  };
}

async function connectClient(baseUrl: string, apiKey: string, headers: Record<string, string> = {}): Promise<Client> {
  const client = new Client({ name: 'agent-hq-test-client', version: '0.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
    requestInit: { headers: { authorization: `Bearer ${apiKey}`, ...headers } },
  }));
  return client;
}

describe('MCP Streamable HTTP transport', () => {
  let harness: Harness | null = null;
  let log: jest.SpyInstance;

  beforeEach(() => {
    log = jest.spyOn(console, 'log').mockImplementation(() => undefined);
  });

  it('tells a connected client how to configure Agent HQ', async () => {
    harness = await startHarness({ instructions: AGENT_HQ_MCP_INSTRUCTIONS });
    const client = await connectClient(harness.baseUrl, VALID_KEY);
    try {
      expect(client.getInstructions()).toBe(AGENT_HQ_MCP_INSTRUCTIONS);
    } finally {
      await client.close();
    }
  });

  it('names only tools that exist in its instructions', () => {
    registerAgentHqMcpCatalog();
    const named = AGENT_HQ_MCP_INSTRUCTIONS.match(/agent_hq_[a-z_]+/g) ?? [];
    const known = new Set(getMcpCatalog().tools.map((tool) => tool.canonical_name));
    expect(named.length).toBeGreaterThan(0);
    expect(named.filter((name) => !known.has(name))).toEqual([]);
  });

  it('forwards the requesting run identity and never inherits the API host run identity', async () => {
    const requests: Array<Record<string, unknown>> = [];
    const api = express();
    api.get('/api/v1/tasks/1', (req, res) => {
      requests.push({ instance: req.get('x-agent-hq-instance-id'), durable: req.get('x-agent-hq-durable-run-id') });
      res.json({ id: 1 });
    });
    const server: Server = await new Promise(resolve => { const s = api.listen(0, '127.0.0.1', () => resolve(s)); });
    const address = server.address() as { port: number };
    const previous = { instance: process.env.AGENT_HQ_INSTANCE_ID, durable: process.env.AGENT_HQ_DURABLE_RUN_ID };
    try {
      process.env.AGENT_HQ_INSTANCE_ID = '999';
      process.env.AGENT_HQ_DURABLE_RUN_ID = 'host-run';
      harness = await startHarness({ apiBaseUrl: `http://127.0.0.1:${address.port}` });
      for (const headers of [{ 'x-agent-hq-instance-id': '42', 'x-agent-hq-durable-run-id': 'run-42' }, {}]) {
        const client = await connectClient(harness.baseUrl, VALID_KEY, headers as Record<string, string>);
        try { await client.callTool({ name: 'agent_hq_get_task', arguments: { task_id: 1 } }); }
        finally { await client.close(); }
      }
      expect(requests).toEqual([{ instance: '42', durable: 'run-42' }, { instance: undefined, durable: undefined }]);
    } finally {
      if (previous.instance === undefined) delete process.env.AGENT_HQ_INSTANCE_ID;
      else process.env.AGENT_HQ_INSTANCE_ID = previous.instance;
      if (previous.durable === undefined) delete process.env.AGENT_HQ_DURABLE_RUN_ID;
      else process.env.AGENT_HQ_DURABLE_RUN_ID = previous.durable;
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  afterEach(async () => {
    await harness?.close();
    harness = null;
    log.mockRestore();
  });

  it('offers only questions and rejects retired request kinds before the MCP tool contacts the API', async () => {
    const posted: unknown[] = [];
    const api = express();
    api.use(express.json());
    api.post('/api/v1/decisions/task/21', (req, res) => {
      posted.push(req.body);
      res.status(201).json({ id: 1, kind: 'question' });
    });
    const server: Server = await new Promise(resolve => { const s = api.listen(0, '127.0.0.1', () => resolve(s)); });
    const { port } = server.address() as { port: number };
    try {
      harness = await startHarness({ apiBaseUrl: 'http://127.0.0.1:' + port, capabilities: ['tasks.write_project_notes'] });
      const client = await connectClient(harness.baseUrl, VALID_KEY);
      try {
        const name = 'agent_hq_request_decision';
        const tool = (await client.listTools()).tools.find(t => t.name === name);
        expect(tool?.inputSchema.properties?.kind).toMatchObject({ const: 'question' });
        const ask = (kind?: string) => client.callTool({ name, arguments: { task_id: 21, prompt: 'Which region?', kind } });
        for (const kind of ['approval', 'handoff', 'work']) expect((await ask(kind)).isError).toBe(true);
        expect(posted).toEqual([]);
        expect((await ask()).isError).toBeFalsy();
        expect((await ask('question')).isError).toBeFalsy();
        expect(posted).toEqual([{ prompt: 'Which region?' }, { prompt: 'Which region?', kind: 'question' }]);
      } finally {
        await client.close();
      }
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it('serves tools permitted for the authenticated identity', async () => {
    harness = await startHarness();
    const client = await connectClient(harness.baseUrl, VALID_KEY);

    try {
      const listed = await client.listTools();
      const names = new Set(listed.tools.map((tool) => tool.name));

      expect(names).toEqual(new Set(describeToolAccess(DEFAULT_GRANTS).filter(tool => tool.available).map(tool => tool.name)));
      expect(names).toContain('agent_hq_create_workflow_type_field_schema');
      expect(names).not.toContain('agent_hq_api_request');
      const trace = log.mock.calls.find(([label, entry]) => label === '[agent-hq-mcp-http] trace'
        && JSON.parse(entry).method === 'tools/list');
      expect(trace).toBeDefined();
      expect(JSON.parse(trace![1])).toMatchObject({
        agent: 'claude-mobile', key_id: 1, policy_fingerprint: expect.stringMatching(/^[a-f0-9]{64}$/), result: 'success',
        tool_count: names.size, catalog_hash: expect.stringMatching(/^[a-f0-9]{16}$/),
      });
    } finally {
      await client.close();
    }
  });

  it('traces removed tools and validation failures without logging arguments or credentials', async () => {
    harness = await startHarness();
    const client = await connectClient(harness.baseUrl, VALID_KEY);
    try {
      for (const name of ['agent_hq_move_task', 'agent_hq_delete_task_relationship']) {
        const response = await client.callTool({name, arguments: {summary: 'private diagnostic content'}});
        expect(response.isError).toBe(true);
      }
      const calls = log.mock.calls.filter(([label, entry]) => label === '[agent-hq-mcp-http] trace'
        && JSON.parse(entry).method === 'tools/call').map(([, entry]) => JSON.parse(entry));
      expect(calls).toEqual([
        expect.objectContaining({tool: 'agent_hq_move_task', result: 'tool_error', http_status: 200}),
        expect.objectContaining({tool: 'agent_hq_delete_task_relationship', result: 'tool_error', http_status: 200}),
      ]);
      const logged = JSON.stringify(log.mock.calls);
      expect(logged).not.toContain('private diagnostic content');
      expect(logged).not.toContain(VALID_KEY);
    } finally {
      await client.close();
    }
  });

  it('recognizes REST failures inside the tool result envelope', async () => {
    harness = await startHarness();
    const client = await connectClient(harness.baseUrl, VALID_KEY);
    try {
      await client.callTool({name: 'agent_hq_get_task', arguments: {task_id: 1}});
      expect(log.mock.calls.some(([label, entry]) => label === '[agent-hq-mcp-http] trace'
        && JSON.parse(entry).result === 'api_error')).toBe(true);
    } finally {
      await client.close();
    }
  });

  it('keeps execution tools hidden from ordinary business admins', async () => {
    harness = await startHarness({ capabilities: ['admin.full_access'] });
    const client = await connectClient(harness.baseUrl, VALID_KEY);

    try {
      const listed = await client.listTools();
      expect(listed.tools).toHaveLength(describeToolAccess(['admin.full_access']).filter(t=>t.available).length);
      expect(listed.tools.map(tool => tool.name)).not.toContain('agent_hq_provision_full_agent');
    } finally {
      await client.close();
    }
  });

  it('refuses a request with no MCP key', async () => {
    harness = await startHarness();

    const res = await fetch(`${harness.baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });

    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toMatch(/Bearer/);
    await expect(res.json()).resolves.toMatchObject({
      jsonrpc: '2.0',
      error: { message: expect.stringMatching(/Authorization required/i) },
    });
  });

  it('refuses a request whose MCP key does not resolve', async () => {
    harness = await startHarness();

    const res = await fetch(`${harness.baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ahq_mcp_nope' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });

    expect(res.status).toBe(401);
    await expect(res.json()).resolves.toMatchObject({
      error: { message: 'Invalid MCP API key' },
    });
  });

  it('rate limits per key', async () => {
    harness = await startHarness({ rateLimitRpm: 1 });

    const send = () => fetch(`${harness!.baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${VALID_KEY}`,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });

    const first = await send();
    const second = await send();

    expect(first.status).not.toBe(429);
    expect(second.status).toBe(429);
  });

  it('gives each agent run its own budget on the shared agent key', async () => {
    harness = await startHarness({ rateLimitRpm: 1 });

    const send = (run?: string) => fetch(`${harness!.baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${VALID_KEY}`,
        ...(run ? { 'x-agent-hq-instance-id': run, 'x-agent-hq-durable-run-id': `durable-${run}` } : {}),
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });

    expect((await send('7')).status).not.toBe(429);
    expect((await send('8')).status).not.toBe(429);
    expect((await send()).status).not.toBe(429);
    const limited = await send('7');
    expect(limited.status).toBe(429);
    await expect(limited.json()).resolves.toMatchObject({ error: { message: expect.stringContaining('for this agent run') } });
    expect((await send()).status).toBe(429);
  });
});

describe('resolveMcpHttpConfigFromEnv', () => {
  it('defaults to identity permissions on the local API', () => {
    expect(resolveMcpHttpConfigFromEnv({}, 3501)).toEqual({
      enabled: true,
      apiBaseUrl: 'http://127.0.0.1:3501',
      rateLimitRpm: 120,
      allowedHosts: [],
    });
  });

  it('reads overrides and treats only "0" as disabled', () => {
    expect(resolveMcpHttpConfigFromEnv({
      AGENT_HQ_MCP_HTTP_ENABLED: '0',
      AGENT_HQ_INTERNAL_BASE_URL: 'http://127.0.0.1:3511',
      AGENT_HQ_MCP_HTTP_TOOL_PROFILE: 'full',
      AGENT_HQ_MCP_HTTP_RATE_LIMIT_RPM: '30',
      AGENT_HQ_MCP_HTTP_ALLOWED_HOSTS: 'hq.example.com, localhost',
    }, 3501)).toEqual({
      enabled: false,
      apiBaseUrl: 'http://127.0.0.1:3511',
      rateLimitRpm: 30,
      allowedHosts: ['hq.example.com', 'localhost'],
    });

    expect(resolveMcpHttpConfigFromEnv({ AGENT_HQ_MCP_HTTP_ENABLED: 'false' }, 3501).enabled).toBe(true);
  });
});
