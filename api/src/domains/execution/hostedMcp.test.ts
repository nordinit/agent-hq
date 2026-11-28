import { setupTestDb, teardownTestDb } from '../../db/testDb';
import type { Db } from '../../db/adapter/types';
import { approveExecutableFixture } from '../../test-support/executionFixtures';
import {
  approvedExecutable,
  bindExecutable,
  createExecutableDraft,
  mcpBindingCredentialNames,
  publishExecutable,
  resolvePublishedRows,
  resourceSnapshot,
  setMcpBindingCredential,
} from './authority';
import { fetchEffectiveAgentMcpRows } from '../teams/effectiveCapabilities';
import { fetchAssignedMcpServers } from '../../runtimes/mcpMaterialization';

const ALLOWLIST = JSON.stringify({ tool_allowlist: ['crm_lookup_lead'] });

async function seed(db: Db): Promise<void> {
  await db.run("INSERT INTO tenants(id,name,slug,is_default) VALUES(1,'One','one',1)");
  await db.run("INSERT INTO app_settings(key,value) VALUES('default_tenant_id','1'),('active_tenant_id','1')");
  await db.run("INSERT INTO projects(id,tenant_id,name) VALUES(101,1,'Agency')");
  for (const [id, name] of [[11, 'james'], [12, 'casper']] as const) {
    await db.run('INSERT INTO agents(id,tenant_id,project_id,name,session_key,enabled) VALUES(?,1,101,?,?,1)', id, name, `agent:${name}:main`);
  }
}

async function hostedServer(db: Db, headers = '{"X-Client":"agent-hq"}'): Promise<number> {
  const result = await db.run(`INSERT INTO mcp_servers(tenant_id,name,slug,transport,command,url,headers,forward_run_identity)
    VALUES(1,'Agency CRM','agency-crm-hosted','streamable-http',NULL,'http://127.0.0.1:3640/api/mcp',?,1)`, headers);
  return Number(result.lastInsertId);
}

async function assign(db: Db, agentId: number, serverId: number): Promise<void> {
  await db.run('INSERT INTO agent_mcp_assignments(agent_id,mcp_server_id,overrides,enabled) VALUES(?,?,?,1)', agentId, serverId, ALLOWLIST);
  await approveExecutableFixture(db, 1, agentId, 'mcp_server', serverId);
}

describe('hosted MCP servers', () => {
  let db: Db;
  beforeEach(async () => {
    db = await setupTestDb();
    await seed(db);
  });
  afterEach(async () => { await teardownTestDb(); });

  it('rejects a hosted row without a URL and a stdio row with one', async () => {
    await expect(db.run("INSERT INTO mcp_servers(tenant_id,name,slug,transport,command) VALUES(1,'x','x','streamable-http',NULL)")).rejects.toThrow();
    await expect(db.run("INSERT INTO mcp_servers(tenant_id,name,slug,transport,command,url) VALUES(1,'y','y','stdio','node','http://127.0.0.1/mcp')")).rejects.toThrow();
    await expect(db.run("INSERT INTO mcp_servers(tenant_id,name,slug,transport,command) VALUES(1,'z','z','websocket','node')")).rejects.toThrow();
  });

  it('keeps the stdio snapshot to the command fields, so existing approvals stay valid', async () => {
    const stdio = await db.run("INSERT INTO mcp_servers(tenant_id,name,slug,command,args,env) VALUES(1,'Local','local',?, '[]', '{\"A\":\"b\"}')", process.execPath);
    const snapshot = await resourceSnapshot(db, 1, 'mcp_server', Number(stdio.lastInsertId));
    expect(Object.keys(snapshot).sort()).toEqual(['args', 'command', 'cwd', 'dependency_pins', 'env', 'name', 'slug', 'transport']);
  });

  it('approves a hosted server by URL and headers, sealing header values', async () => {
    const serverId = await hostedServer(db, '{"Authorization":"Bearer shared-secret"}');
    const snapshot = await resourceSnapshot(db, 1, 'mcp_server', serverId) as Record<string, any>;
    expect(Object.keys(snapshot).sort()).toEqual(['dependency_pins', 'forward_run_identity', 'headers', 'name', 'slug', 'transport', 'url']);
    expect(snapshot.url).toBe('http://127.0.0.1:3640/api/mcp');
    expect(snapshot.dependency_pins).toEqual([]);
    expect(snapshot.headers.Authorization).toEqual({ $secret_ref: expect.any(String), digest: expect.any(String) });
    expect(JSON.stringify(snapshot)).not.toContain('shared-secret');
  });

  it('requires an approved assignment before a credential can be set', async () => {
    const serverId = await hostedServer(db);
    await expect(setMcpBindingCredential(db, 1, 'agent', 11, serverId, { Authorization: 'Bearer crm_agent_james' }, 'operator'))
      .rejects.toMatchObject({ reason: 'not_approved' });
  });

  it('refuses credentials on stdio servers and malformed headers', async () => {
    const stdio = await db.run("INSERT INTO mcp_servers(tenant_id,name,slug,command,args) VALUES(1,'Local','local',?, '[]')", process.execPath);
    await expect(setMcpBindingCredential(db, 1, 'agent', 11, Number(stdio.lastInsertId), { Authorization: 'x' }, 'operator')).rejects.toMatchObject({ status: 400 });
    const serverId = await hostedServer(db);
    await assign(db, 11, serverId);
    await expect(setMcpBindingCredential(db, 1, 'agent', 11, serverId, { 'Bad Header': 'x' }, 'operator')).rejects.toMatchObject({ status: 400 });
    await expect(setMcpBindingCredential(db, 1, 'agent', 11, serverId, { Authorization: 'a\r\nInjected: 1' }, 'operator')).rejects.toMatchObject({ status: 400 });
    await expect(setMcpBindingCredential(db, 1, 'agent', 11, serverId, {}, 'operator')).rejects.toMatchObject({ status: 400 });
  });

  it('launches each agent with its own credential on one shared server', async () => {
    const serverId = await hostedServer(db);
    await assign(db, 11, serverId);
    await assign(db, 12, serverId);
    await setMcpBindingCredential(db, 1, 'agent', 11, serverId, { Authorization: 'Bearer crm_agent_james' }, 'operator');
    await setMcpBindingCredential(db, 1, 'agent', 12, serverId, { Authorization: 'Bearer crm_agent_casper' }, 'operator');

    const stored = await db.get<{ credential: unknown }>("SELECT credential FROM execution_bindings WHERE subject_id=11 AND resource_kind='mcp_server'");
    expect(JSON.stringify(stored?.credential)).not.toContain('crm_agent_james');
    expect((await mcpBindingCredentialNames(db, 1, 'agent', 11)).get(serverId)).toEqual(['Authorization']);

    const [james] = await resolvePublishedRows(db, 11, 'mcp_server', await fetchEffectiveAgentMcpRows(db, 11)) as Array<Record<string, any>>;
    const [casper] = await resolvePublishedRows(db, 12, 'mcp_server', await fetchEffectiveAgentMcpRows(db, 12)) as Array<Record<string, any>>;
    expect(JSON.parse(james.headers)).toEqual({ 'X-Client': 'agent-hq', Authorization: 'Bearer crm_agent_james' });
    expect(JSON.parse(casper.headers)).toEqual({ 'X-Client': 'agent-hq', Authorization: 'Bearer crm_agent_casper' });
  });

  it('keeps the credential when a new revision of the server is approved', async () => {
    const serverId = await hostedServer(db);
    await assign(db, 11, serverId);
    await setMcpBindingCredential(db, 1, 'agent', 11, serverId, { Authorization: 'Bearer crm_agent_james' }, 'operator');
    await db.run("UPDATE mcp_servers SET url='http://127.0.0.1:3640/api/mcp?rev=2' WHERE id=?", serverId);
    const revision = (await createExecutableDraft(db, 1, 'mcp_server', serverId, 'operator'))!;
    await publishExecutable(db, 1, String(revision.id), String(revision.digest), 'operator');
    await bindExecutable(db, 1, 'agent', 11, String(revision.id), 'operator');
    const bound = await approvedExecutable(db, 1, 11, 'mcp_server', serverId);
    expect(bound.id).toBe(revision.id);
    const [row] = await resolvePublishedRows(db, 11, 'mcp_server', await fetchEffectiveAgentMcpRows(db, 11)) as Array<Record<string, any>>;
    expect(row.url).toBe('http://127.0.0.1:3640/api/mcp?rev=2');
    expect(JSON.parse(row.headers).Authorization).toBe('Bearer crm_agent_james');
  });

  it('clears a credential', async () => {
    const serverId = await hostedServer(db, '{}');
    await assign(db, 11, serverId);
    await setMcpBindingCredential(db, 1, 'agent', 11, serverId, { Authorization: 'Bearer crm_agent_james' }, 'operator');
    await setMcpBindingCredential(db, 1, 'agent', 11, serverId, null, 'operator');
    const [row] = await resolvePublishedRows(db, 11, 'mcp_server', await fetchEffectiveAgentMcpRows(db, 11)) as Array<Record<string, any>>;
    expect(JSON.parse(row.headers)).toEqual({});
    expect((await mcpBindingCredentialNames(db, 1, 'agent', 11)).size).toBe(0);
  });

  it('materializes a hosted server as the gateway with a URL upstream and the allowlist', async () => {
    const serverId = await hostedServer(db);
    await assign(db, 11, serverId);
    await setMcpBindingCredential(db, 1, 'agent', 11, serverId, { Authorization: 'Bearer crm_agent_james' }, 'operator');
    const servers = await fetchAssignedMcpServers(db, 11);
    const entries = Object.values(servers);
    expect(entries).toHaveLength(1);
    const entry = entries[0] as Record<string, any>;
    expect(entry.command).toBe(process.execPath);
    expect(String(entry.args[0])).toMatch(/mcp-tool-gateway\.js$/);
    const upstream = JSON.parse(entry.env.AGENT_HQ_MCP_UPSTREAM);
    expect(upstream).toEqual({
      transport: 'streamable-http',
      url: 'http://127.0.0.1:3640/api/mcp',
      headers: { 'X-Client': 'agent-hq', Authorization: 'Bearer crm_agent_james' },
      forwardRunIdentity: true,
      allowedTools: ['crm_lookup_lead'],
    });
    expect(entry.env.AGENT_HQ_EXECUTION_SERVER_ID).toBe(String(serverId));
  });

  describe("Agent HQ's own server over HTTP", () => {
    async function agentHqServer(headers = '{}', forward = 0): Promise<number> {
      const result = await db.run(`INSERT INTO mcp_servers(tenant_id,name,slug,transport,command,url,headers,forward_run_identity)
        VALUES(1,'Agent HQ MCP Server','agent-hq','streamable-http',NULL,'http://127.0.0.1:3501/mcp',?,?)`, headers, forward);
      const serverId = Number(result.lastInsertId);
      await db.run('INSERT INTO agent_mcp_assignments(agent_id,mcp_server_id,enabled) VALUES(11,?,1)', serverId);
      await approveExecutableFixture(db, 1, 11, 'mcp_server', serverId);
      return serverId;
    }
    const upstreamOf = (servers: Record<string, Record<string, any>>) => JSON.parse(servers['agent-hq__agent-11'].env.AGENT_HQ_MCP_UPSTREAM);
    const keyCount = async () => Number((await db.get<{ n: number }>('SELECT COUNT(*) AS n FROM mcp_api_keys WHERE agent_id=11'))?.n);

    it('authenticates as the agent with its issued key and always forwards the run identity', async () => {
      await agentHqServer('{"authorization":"Bearer operator-typed","X-Api-Key":"other","X-Client":"agent-hq"}', 0);
      const servers = await fetchAssignedMcpServers(db, 11) as Record<string, Record<string, any>>;
      const upstream = upstreamOf(servers);
      expect(upstream).toMatchObject({ transport: 'streamable-http', url: 'http://127.0.0.1:3501/mcp', forwardRunIdentity: true, allowedTools: null });
      expect(Object.keys(upstream.headers).sort()).toEqual(['Authorization', 'X-Client']);
      expect(upstream.headers.Authorization).toMatch(/^Bearer ahq_mcp_/);
      // The gateway's broker key is the same agent key: one key per agent, not one per server.
      expect(upstream.headers.Authorization).toBe(`Bearer ${servers['agent-hq__agent-11'].env.AGENT_HQ_EXECUTION_API_KEY}`);
      expect(await keyCount()).toBe(1);
    });

    it('reuses the key from the previous hosted or stdio materialization instead of issuing one per run', async () => {
      await agentHqServer();
      const first = await fetchAssignedMcpServers(db, 11) as Record<string, Record<string, any>>;
      const again = await fetchAssignedMcpServers(db, 11, first);
      expect(upstreamOf(again).headers.Authorization).toBe(upstreamOf(first).headers.Authorization);
      expect(await keyCount()).toBe(1);

      // Moving from stdio: the key in the stdio upstream's env carries over to the header.
      const key = String(upstreamOf(first).headers.Authorization).replace('Bearer ', '');
      const stdioShape = { 'agent-hq__agent-11': { env: { AGENT_HQ_MCP_UPSTREAM: JSON.stringify({ command: 'node', args: [], env: { AGENT_HQ_MCP_API_KEY: key } }) } } };
      expect(upstreamOf(await fetchAssignedMcpServers(db, 11, stdioShape)).headers.Authorization).toBe(`Bearer ${key}`);
      expect(await keyCount()).toBe(1);
    });
  });
});
