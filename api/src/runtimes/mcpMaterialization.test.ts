// Synthetic paths in this suite are intentionally not installed executables.
jest.mock('../domains/execution/dependencies',()=>({dependencyPins:()=>[],checkDependencyPins:()=>{}}));
import fs from 'fs';
import os from 'os';
import path from 'path';
import { getDb } from '../db/client';
import { setupTestDb, teardownTestDb } from '../db/testDb';
import {
  ensureOpenClawMcpWorkspaceBundleEnabled,
  openClawMcpBundleId,
  openClawMcpServerName,
  openClawRunIdentityPath,
  openClawMcpServerPrefix,
  materializeAgentMcpConfig as actualMaterializeAgentMcpConfig,
  materializeHermesMcpConfig as actualMaterializeHermesMcpConfig,
  materializeOpenClawGlobalMcpConfig,
  syncAssignedMcpForAgent as actualSyncAssignedMcpForAgent,
  syncAssignedMcpForServer as actualSyncAssignedMcpForServer,
} from './mcpMaterialization';
import { readRunIdentityFile } from '../lib/agentRunIdentity';


// These materialization fixtures explicitly approve their source definitions. Denial,
// revocation and immutable-source behavior are exercised against the real broker separately.
import {createExecutableDraft,publishExecutable,bindExecutable} from '../domains/execution/authority';
import {grantAgentMcpCapabilities} from '../lib/mcpApiAuth';
async function approveMcpFixtureDefinitions() {
  if(!registryFixtureReady)return;
  const db=getDb();
  const rows=await db.all<{agent_id:number;mcp_server_id:number;tenant_id:number}>(`SELECT a.agent_id,a.mcp_server_id,x.tenant_id FROM agent_mcp_assignments a JOIN agents x ON x.id=a.agent_id JOIN mcp_servers s ON s.id=a.mcp_server_id WHERE a.enabled=1 AND s.enabled=1 AND s.tenant_id=x.tenant_id`);
  for(const row of rows) {
    // Through the versioned permission policy, as executionFixtures does: launch checks read its grants.
    await grantAgentMcpCapabilities(db,row.agent_id,['host.execute','tools.execute'],'test-fixture');
    const revision=await createExecutableDraft(db,row.tenant_id,'mcp_server',row.mcp_server_id,'test-fixture');
    await publishExecutable(db,row.tenant_id,String(revision!.id),String(revision!.digest),'test-fixture');
    await bindExecutable(db,row.tenant_id,'agent',row.agent_id,String(revision!.id),'test-fixture');
  }
}
async function materializeAgentMcpConfig(params:Parameters<typeof actualMaterializeAgentMcpConfig>[0]){await approveMcpFixtureDefinitions();return actualMaterializeAgentMcpConfig(params);}
async function materializeHermesMcpConfig(params:Parameters<typeof actualMaterializeHermesMcpConfig>[0]){await approveMcpFixtureDefinitions();return actualMaterializeHermesMcpConfig(params);}
async function syncAssignedMcpForAgent(params:Parameters<typeof actualSyncAssignedMcpForAgent>[0]){await approveMcpFixtureDefinitions();return actualSyncAssignedMcpForAgent(params);}
async function syncAssignedMcpForServer(params:Parameters<typeof actualSyncAssignedMcpForServer>[0]){await approveMcpFixtureDefinitions();return actualSyncAssignedMcpForServer(params);}

// Existing path/credential assertions inspect the approved upstream. The dedicated gateway
// test below inspects the actual wrapper and checks that secrets are absent from argv.
function readConfigForAssertions(file:string):any {
  const visit=(value:any):any=>{
    if(Array.isArray(value))return value.map(visit);
    if(!value||typeof value!=='object')return value;
    if(value.env?.AGENT_HQ_MCP_UPSTREAM) {
      const upstream=JSON.parse(value.env.AGENT_HQ_MCP_UPSTREAM);
      const runEnv=Object.fromEntries(Object.entries(value.env).filter(([k])=>['AGENT_HQ_INSTANCE_ID','AGENT_HQ_DURABLE_RUN_ID','AGENT_HQ_RUN_IDENTITY_FILE'].includes(k)));
      return {...value,...upstream,env:{...upstream.env,...runEnv}};
    }
    return Object.fromEntries(Object.entries(value).map(([k,v])=>[k,visit(v)]));
  };
  return visit(JSON.parse(fs.readFileSync(file,'utf8')));
}

const ORIGINAL_OPENCLAW_CONFIG_PATH = process.env.OPENCLAW_CONFIG_PATH;
const ORIGINAL_DISABLE_OPENCLAW_PLUGIN_REGISTRY_REFRESH = process.env.AGENT_HQ_DISABLE_OPENCLAW_PLUGIN_REGISTRY_REFRESH;

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function readBundleConfig(workspace: string): any {
  const raw = readConfigForAssertions(path.join(workspace, '.openclaw', 'extensions', 'agent-hq-mcp', '.mcp.json'));
  if (!raw.agentHqServerNames) return raw;
  return { ...raw, mcpServers: Object.fromEntries(Object.entries(raw.agentHqServerNames).map(([name, alias]) => [name, raw.mcpServers[String(alias)]])) };
}

function hermesUpstreams(yaml:string):any[] {
  return [...yaml.matchAll(/"AGENT_HQ_MCP_UPSTREAM": (".*")/g)].map(match=>JSON.parse(JSON.parse(match[1])));
}
let registryFixtureReady = false;

async function createRegistryTables(): Promise<void> {
  if (registryFixtureReady) return;
  await setupTestDb();
  registryFixtureReady = true;
  await getDb().run(`INSERT INTO tenants (id, name, slug, is_default) VALUES (1, 'Test', 'test', 1)`);
  await getDb().run(`
    INSERT INTO app_settings (key, value)
    VALUES ('default_tenant_id', '1'), ('active_tenant_id', '1')
  `);
}

describe('materializeAgentMcpConfig', () => {
  beforeEach(() => {
    registryFixtureReady = false;
    process.env.OPENCLAW_CONFIG_PATH = path.join(makeTempDir('agent-hq-openclaw-config-'), 'openclaw.json');
    process.env.AGENT_HQ_DISABLE_OPENCLAW_PLUGIN_REGISTRY_REFRESH = '1';
  });
  afterEach(async () => {
    if (ORIGINAL_OPENCLAW_CONFIG_PATH === undefined) delete process.env.OPENCLAW_CONFIG_PATH;
    else process.env.OPENCLAW_CONFIG_PATH = ORIGINAL_OPENCLAW_CONFIG_PATH;
    if (ORIGINAL_DISABLE_OPENCLAW_PLUGIN_REGISTRY_REFRESH === undefined) delete process.env.AGENT_HQ_DISABLE_OPENCLAW_PLUGIN_REGISTRY_REFRESH;
    else process.env.AGENT_HQ_DISABLE_OPENCLAW_PLUGIN_REGISTRY_REFRESH = ORIGINAL_DISABLE_OPENCLAW_PLUGIN_REGISTRY_REFRESH;
    if (registryFixtureReady) await teardownTestDb();
  });

  it('publishes each OpenClaw dispatch through the identity file without changing the bundle', async () => {
    await createRegistryTables();
    await getDb().run(`INSERT INTO agents (id,tenant_id,name,session_key) VALUES (1,1,'Agent','agent:test-1:main')`);
    await getDb().run(`INSERT INTO mcp_servers (id,tenant_id,name,slug,command,args) VALUES (40,1,'HQ','agent-hq','node','["server.js"]')`);
    await getDb().run(`INSERT INTO agent_mcp_assignments (agent_id,mcp_server_id) VALUES (1,40)`);
    const workspace = makeTempDir('ahq-run-identity-');
    const identityFile = openClawRunIdentityPath(workspace);
    const first = await materializeAgentMcpConfig({ db: getDb(), agentId: 1, workingDirectory: workspace,
      runIdentity: { instanceId: 42, durableRunId: 'run-42' } });
    expect(first.ok).toBe(true);
    const bundle = fs.readFileSync(first.bundlePath, 'utf8');
    const env = readBundleConfig(workspace).mcpServers['agent-hq__agent-1'].env;
    expect(env).toMatchObject({ AGENT_HQ_RUN_IDENTITY_FILE: identityFile, AGENT_HQ_MCP_API_KEY: expect.any(String) });
    expect(env).not.toHaveProperty('AGENT_HQ_INSTANCE_ID');
    expect(env).not.toHaveProperty('AGENT_HQ_DURABLE_RUN_ID');
    expect(readRunIdentityFile(identityFile)).toEqual({ instanceId: 42, durableRunId: 'run-42' });
    const sync = await materializeAgentMcpConfig({ db: getDb(), agentId: 1, workingDirectory: workspace });
    expect(sync.changed).toBe(false);
    expect(readRunIdentityFile(identityFile)).toEqual({ instanceId: 42, durableRunId: 'run-42' });
    const next = await materializeAgentMcpConfig({ db: getDb(), agentId: 1, workingDirectory: workspace,
      runIdentity: { instanceId: 43, durableRunId: 'run-43' } });
    expect(next.changed).toBe(false);
    expect(fs.readFileSync(next.bundlePath, 'utf8')).toBe(bundle);
    expect(readRunIdentityFile(identityFile)).toEqual({ instanceId: 43, durableRunId: 'run-43' });
  });

  it('moves a run pinned by an older release into the identity file during ordinary sync', async () => {
    await createRegistryTables();
    await getDb().run(`INSERT INTO agents (id,tenant_id,name,session_key) VALUES (1,1,'Agent','agent:test-1:main')`);
    await getDb().run(`INSERT INTO mcp_servers (id,tenant_id,name,slug,command,args) VALUES (40,1,'HQ','agent-hq','node','["server.js"]')`);
    await getDb().run(`INSERT INTO agent_mcp_assignments (agent_id,mcp_server_id) VALUES (1,40)`);
    const workspace = makeTempDir('ahq-run-identity-legacy-');
    const first = await materializeAgentMcpConfig({ db: getDb(), agentId: 1, workingDirectory: workspace });
    const legacy = readConfigForAssertions(first.path);
    const server = legacy.mcpServers['agent-hq__agent-1'];
    delete server.env.AGENT_HQ_RUN_IDENTITY_FILE;
    server.env = { ...server.env, AGENT_HQ_INSTANCE_ID: '41', AGENT_HQ_DURABLE_RUN_ID: 'run-41' };
    fs.writeFileSync(first.path, JSON.stringify(legacy));
    await materializeAgentMcpConfig({ db: getDb(), agentId: 1, workingDirectory: workspace });
    expect(readRunIdentityFile(openClawRunIdentityPath(workspace))).toEqual({ instanceId: 41, durableRunId: 'run-41' });
    const env = readBundleConfig(workspace).mcpServers['agent-hq__agent-1'].env;
    expect(env).not.toHaveProperty('AGENT_HQ_INSTANCE_ID');
    expect(env.AGENT_HQ_MCP_API_KEY).toBe(server.env.AGENT_HQ_MCP_API_KEY);
  });

  it('preserves nonempty files, mtimes and credentials across ten unchanged publications', async () => {
    await createRegistryTables();
    await getDb().run(`INSERT INTO agents (id,tenant_id,name,session_key) VALUES (1,1,'Agent','agent:test-1:main')`);
    await getDb().run(`INSERT INTO mcp_servers (id,tenant_id,name,slug,command,args) VALUES (40,1,'HQ','agent-hq','node','["server.js"]')`);
    await getDb().run(`INSERT INTO agent_mcp_assignments (agent_id,mcp_server_id) VALUES (1,40)`);
    const workspace = makeTempDir('ahq-noop-');
    const first = await materializeAgentMcpConfig({ db: getDb(), agentId: 1, workingDirectory: workspace });
    expect(first.ok).toBe(true);
    const files = [first.path, first.bundlePath, path.join(path.dirname(first.bundlePath), '.claude-plugin', 'plugin.json')];
    const before = files.map(file => [fs.readFileSync(file, 'utf8'), fs.statSync(file).mtimeMs]);
    const keys = await getDb().value('SELECT count(*) FROM mcp_api_keys');
    for (let i = 0; i < 10; i++) {
      const next = await materializeAgentMcpConfig({ db: getDb(), agentId: 1, workingDirectory: workspace });
      expect(next.ok).toBe(true); expect(next.changed).toBe(false);
    }
    expect(files.map(file => [fs.readFileSync(file, 'utf8'), fs.statSync(file).mtimeMs])).toEqual(before);
    expect(await getDb().value('SELECT count(*) FROM mcp_api_keys')).toBe(keys);
    await getDb().run('DELETE FROM agent_mcp_assignments WHERE agent_id = 1');
    const empty = await materializeAgentMcpConfig({ db: getDb(), agentId: 1, workingDirectory: workspace });
    expect(empty.count).toBe(0); expect(empty.changed).toBe(true);
    expect(readBundleConfig(workspace).mcpServers).toEqual({});
    expect(fs.existsSync(files[2])).toBe(true);
  });

  it('launches the OpenClaw Agent HQ client from the running release instead of a stale registry path', async () => {
    await createRegistryTables();
    await getDb().run(`INSERT INTO agents (id,tenant_id,name,session_key,runtime_type) VALUES (1,1,'Agent','agent:test-1:main','openclaw')`);
    await getDb().run(`INSERT INTO mcp_servers (id,tenant_id,name,slug,command,args,cwd)
      VALUES (40,1,'HQ','agent-hq','/old/node','["/old/api/dist/mcp/server.js"]','/old/api')`);
    await getDb().run(`INSERT INTO agent_mcp_assignments (agent_id,mcp_server_id) VALUES (1,40)`);
    const workspace = makeTempDir('ahq-release-client-');
    const result = await materializeAgentMcpConfig({ db: getDb(), agentId: 1, workingDirectory: workspace,
      runIdentity: { instanceId: 42, durableRunId: 'run-42' } });
    expect(result.ok).toBe(true);
    const published = readBundleConfig(workspace).mcpServers['agent-hq__agent-1'];
    expect(published).toMatchObject({
      command: process.execPath,
      args: [path.resolve(__dirname, '../mcp/server.js')],
      cwd: path.resolve(__dirname, '../..'),
      env: { AGENT_HQ_RUN_IDENTITY_FILE: openClawRunIdentityPath(workspace) },
    });
    expect(JSON.stringify(published)).not.toContain('/old/');
    expect(readConfigForAssertions(result.path).mcpServers['agent-hq__agent-1']).toEqual(published);
  });

  it.each(['list', 'entries'])('denies foreign namespaces and preserves manual policies with agents.%s', shape => {
    const configPath = process.env.OPENCLAW_CONFIG_PATH!;
    const first = makeTempDir('ahq-scope-a-'); const second = makeTempDir('ahq-scope-b-');
    const list = [{ id: 'a', workspace: first, tools: { deny: ['exec'] } }, { id: 'b', workspace: second }];
    fs.writeFileSync(configPath, JSON.stringify({ agents: shape === 'list' ? { list } : { entries: Object.fromEntries(list.map(({ id, ...entry }) => [id, entry])) } }));
    expect(ensureOpenClawMcpWorkspaceBundleEnabled(configPath, openClawMcpBundleId(first)).ok).toBe(true);
    const config = readConfigForAssertions(configPath);
    const entries = shape === 'list' ? config.agents.list : Object.values(config.agents.entries) as any[];
    expect(entries[0].tools.deny).toEqual(['exec', `${openClawMcpServerPrefix(second)}*`]);
    expect(entries[1].tools.deny).toEqual([`${openClawMcpServerPrefix(first)}*`]);
    expect(ensureOpenClawMcpWorkspaceBundleEnabled(configPath, openClawMcpBundleId(first)).changed).toBe(false);
    const longName = 'dev-environment-lease-manager__agent-123456';
    expect(openClawMcpServerName(first, longName).length).toBeLessThanOrEqual(30);
    expect(openClawMcpServerName(first, longName)).not.toBe(openClawMcpServerName(second, longName));
  });

  it('uses the same allowlist for discovery and the opt-in invocation gateway without putting credentials in launch arguments', async () => {
    await createRegistryTables();
    await getDb().run(`INSERT INTO agents (id, tenant_id, name, session_key) VALUES (1, 1, 'Agent', 'agent:test-1:main')`);
    await getDb().run(`INSERT INTO mcp_servers (id, tenant_id, name, slug, command, args) VALUES (40, 1, 'CRM', 'crm', '/bin/bash', '["/crm/run-mcp.sh"]')`);
    await getDb().run(`INSERT INTO agent_mcp_assignments (agent_id, mcp_server_id, overrides) VALUES (1,40,?)`, JSON.stringify({
      enforce_tool_allowlist: true, tool_allowlist: ['correction'],
    }));
    await getDb().run('UPDATE mcp_servers SET env=? WHERE id=40',JSON.stringify({CRM_AGENT_KEY_FILE:'/private/keys/sales-agent.env'}));
    const workingDirectory = makeTempDir('agent-hq-gateway-');
    const result = await materializeAgentMcpConfig({ db: getDb(), agentId: 1, workingDirectory });
    expect(result.ok).toBe(true);
    const config = JSON.parse(fs.readFileSync(path.join(workingDirectory, '.mcp.json'), 'utf8'));
    const server = Object.values(config.mcpServers)[0] as any;
    expect(server.args[0]).toMatch(/mcp-tool-gateway\.js$/);
    expect(server.args.join(' ')).not.toContain('/private/keys');
    expect(JSON.parse(server.env.AGENT_HQ_MCP_UPSTREAM)).toMatchObject({ command: '/bin/bash', args: ['/crm/run-mcp.sh'], allowedTools: ['correction'] });
    expect(server.env.CRM_AGENT_KEY_FILE).toBeUndefined();
    expect(JSON.parse(server.env.AGENT_HQ_MCP_UPSTREAM).env.CRM_AGENT_KEY_FILE).toBe('/private/keys/sales-agent.env');
    expect(server.toolFilter.include).toEqual(['correction']);
    expect(server.enforce_tool_allowlist).toBeUndefined();
  });

  it('does not materialize assigned capability tools as an OpenClaw MCP bridge', async () => {
    await createRegistryTables();
    await getDb().run(`INSERT INTO agents (id, tenant_id, name, session_key) VALUES (1, 1, 'Agent', 'agent:test-1:main')`);
    await getDb().run(`INSERT INTO tools (id, name, slug, implementation_type, implementation_body) VALUES (10, 'Tool', 'custom_tool', 'bash', 'echo ok')`);
    await getDb().run(`INSERT INTO agent_tool_assignments (agent_id, tool_id) VALUES (1, 10)`);
    const workingDirectory = makeTempDir('agent-hq-mcp-tools-');

    const result = await materializeAgentMcpConfig({
          db: getDb(),
          agentId: 1,
          workingDirectory,
          materializeOpenClawGlobalConfig: true,
        });

    expect(result.ok).toBe(true);
    expect(result.count).toBe(0);
    expect(fs.existsSync(path.join(workingDirectory, '.mcp.json'))).toBe(false);
    expect(fs.existsSync(path.join(workingDirectory, '.openclaw', 'extensions', 'agent-hq-mcp', '.mcp.json'))).toBe(false);
    if (fs.existsSync(process.env.OPENCLAW_CONFIG_PATH!)) {
      const openClawConfig = readConfigForAssertions(process.env.OPENCLAW_CONFIG_PATH!);
      expect(openClawConfig.mcp?.servers).toBeUndefined();
    }
  });

  it('materializes explicitly assigned MCP servers into workspace bundle files and retires stale global overrides', async () => {
    await createRegistryTables();
    await getDb().run(`INSERT INTO agents (id, tenant_id, name, session_key, openclaw_agent_id) VALUES (1, 1, 'Agent', 'agent:cinder-backend:main', 'cinder-backend')`);
    await getDb().run(`INSERT INTO mcp_servers (id, tenant_id, name, slug, command, args) VALUES (30, 1, 'Agent HQ', 'agent-hq', 'node', '["server.js"]')`);
    await getDb().run(`INSERT INTO mcp_servers (id, tenant_id, name, slug, command, args) VALUES (31, 1, 'Lease Manager', 'dev-environment-lease-manager', '.venv/bin/dev-env-lease-mcp', '["--config","config/environments.json"]')`);
    await getDb().run(`INSERT INTO agent_mcp_assignments (agent_id, mcp_server_id) VALUES (1, 30)`);
    await getDb().run(`INSERT INTO agent_mcp_assignments (agent_id, mcp_server_id) VALUES (1, 31)`);
    await getDb().run(`UPDATE mcp_servers SET env = ? WHERE id = 30`, JSON.stringify({ AGENT_HQ_MCP_TOOL_PROFILE: 'full', AGENT_HQ_MCP_HTTP_TOOL_PROFILE: 'mobile' }));
    const workingDirectory = makeTempDir('agent-hq-mcp-servers-');
    fs.mkdirSync(path.dirname(process.env.OPENCLAW_CONFIG_PATH!), { recursive: true });
    fs.writeFileSync(process.env.OPENCLAW_CONFIG_PATH!, JSON.stringify({
      mcp: {
        servers: {
          'agent-hq__agent-1': { command: 'node', args: ['stale.js'], env: { AGENT_HQ_MCP_API_KEY: 'stale' } },
          'custom__agent-1': { command: 'node', args: ['operator.js'] },
        },
      },
    }), 'utf8');

    const result = await materializeAgentMcpConfig({
          db: getDb(),
          agentId: 1,
          workingDirectory,
          materializeOpenClawGlobalConfig: true,
        });
    const config = readConfigForAssertions(path.join(workingDirectory, '.mcp.json'));
    const bundleConfig = readBundleConfig(workingDirectory);
    const bundleManifest = readConfigForAssertions(path.join(workingDirectory, '.openclaw', 'extensions', 'agent-hq-mcp', '.claude-plugin', 'plugin.json'));
    const openClawConfig = fs.existsSync(process.env.OPENCLAW_CONFIG_PATH!)
      ? readConfigForAssertions(process.env.OPENCLAW_CONFIG_PATH!)
      : {};

    expect(result.ok).toBe(true);
    expect(config.mcpServers['agent-hq__agent-1']).toMatchObject({ command: 'node', args: ['server.js'] });
    expect(config.mcpServers['dev-environment-lease-manager__agent-1']).toMatchObject({ command: '.venv/bin/dev-env-lease-mcp', args: ['--config', 'config/environments.json'] });
    expect(bundleConfig.mcpServers['agent-hq__agent-1']).toMatchObject({ command: 'node', args: ['server.js'] });
    expect(config.mcpServers['agent-hq__agent-1'].env.AGENT_HQ_MCP_API_KEY).toMatch(/^ahq_mcp_/);
    expect(config.mcpServers['agent-hq__agent-1'].env.AGENT_HQ_MCP_TOOL_PROFILE).toBeUndefined();
    expect(config.mcpServers['agent-hq__agent-1'].env.AGENT_HQ_MCP_HTTP_TOOL_PROFILE).toBeUndefined();
    expect(config.mcpServers['dev-environment-lease-manager__agent-1'].env.AGENT_HQ_MCP_API_KEY).toBe(config.mcpServers['agent-hq__agent-1'].env.AGENT_HQ_MCP_API_KEY);
    expect(bundleConfig.mcpServers['agent-hq__agent-1'].env.AGENT_HQ_MCP_API_KEY).toBe(config.mcpServers['agent-hq__agent-1'].env.AGENT_HQ_MCP_API_KEY);
    expect(bundleConfig.mcpServers['dev-environment-lease-manager__agent-1'].env.AGENT_HQ_MCP_API_KEY).toBe(config.mcpServers['agent-hq__agent-1'].env.AGENT_HQ_MCP_API_KEY);
    expect(config.mcpServers['agent-hq']).toBeUndefined();
    expect(config.mcpServers['dev-environment-lease-manager']).toBeUndefined();
    expect(config.mcpServers['agent-local-tool-mcp']).toBeUndefined();
    expect(config.mcpServers.custom).toBeUndefined();
    expect(config.mcpServers['custom__agent-1']).toBeUndefined();
    expect(bundleConfig.mcpServers['agent-local-tool-mcp']).toBeUndefined();
    expect(bundleManifest).toMatchObject({ name: openClawMcpBundleId(workingDirectory), mcpServers: ['.mcp.json'] });
    expect(openClawConfig.mcp?.servers['agent-hq__agent-1']).toBeUndefined();
    expect(openClawConfig.mcp?.servers['dev-environment-lease-manager__agent-1']).toBeUndefined();
    expect(openClawConfig.mcp?.servers['custom__agent-1']).toBeDefined();
  });

  it('applies CRM MCP assignment override allowlists exactly for each role', async () => {
    await createRegistryTables();
    const crmToolsByRole = {
      salesAgent: [
        'crm_search_accounts',
        'crm_get_account',
        'crm_search_leads',
        'crm_get_lead',
        'crm_list_opportunities',
        'crm_get_opportunity',
        'crm_add_note',
        'crm_schedule_follow_up',
        'crm_update_lead_status',
        'crm_log_activity',
      ],
      salesLead: [
        'crm_search_accounts',
        'crm_get_account',
        'crm_list_opportunities',
        'crm_get_opportunity',
      ],
      salesOps: [
        'crm_search_accounts',
        'crm_get_account',
        'crm_search_leads',
        'crm_get_lead',
        'crm_list_opportunities',
        'crm_get_opportunity',
        'crm_add_note',
        'crm_schedule_follow_up',
        'crm_update_lead_status',
        'crm_log_activity',
        'crm_submit_proposal_to_platform',
        'crm_submit_marketplace_bid',
      ],
      developmentQa: [
        'crm_search_accounts',
        'crm_get_account',
        'crm_search_leads',
        'crm_get_lead',
        'crm_list_opportunities',
        'crm_get_opportunity',
        'crm_add_note',
        'crm_schedule_follow_up',
        'crm_log_activity',
      ],
    };
    const agents = [
      { id: 101, name: 'Sales Agent', assignmentId: 79886, tools: crmToolsByRole.salesAgent },
      { id: 102, name: 'Sales Lead', assignmentId: 79887, tools: crmToolsByRole.salesLead },
      { id: 103, name: 'Sales Ops', assignmentId: 79888, tools: crmToolsByRole.salesOps },
      { id: 104, name: 'Development QA', assignmentId: 79889, tools: crmToolsByRole.developmentQa },
    ];
    await getDb().run(`INSERT INTO mcp_servers (id, tenant_id, name, slug, command, args) VALUES (40, 1, 'Example CRM', 'example-crm', 'node', '["crm-mcp.js"]')`);
    const effectiveToolsByRole = new Map<string, string[]>();

    for (const agent of agents) {
      await getDb().run(`
        INSERT INTO agents (id, tenant_id, name, session_key)
        VALUES (?, 1, ?, ?)
      `, agent.id, agent.name, `agent:test-${agent.id}:main`);
      await getDb().run(`
        INSERT INTO agent_mcp_assignments (id, agent_id, mcp_server_id, overrides)
        VALUES (?, ?, 40, ?)
      `, agent.assignmentId, agent.id, JSON.stringify({ allowed_tools: agent.tools }));
      const workingDirectory = makeTempDir(`agent-hq-crm-${agent.id}-`);

      const result = await materializeAgentMcpConfig({
              db: getDb(),
              agentId: agent.id,
              workingDirectory,
            });
      const config = readConfigForAssertions(path.join(workingDirectory, '.mcp.json'));
      const server = config.mcpServers[`example-crm__agent-${agent.id}`];
      effectiveToolsByRole.set(agent.name, server.toolFilter.include);

      expect(result.ok).toBe(true);
      expect(server.toolFilter.include).toEqual([...agent.tools].sort());
      expect(server.toolFilter.include).toHaveLength(agent.tools.length);
      expect(server.agentHqAssignment).toMatchObject({
        id: agent.assignmentId,
        mcpServerSlug: 'example-crm',
        toolAllowlist: {
          source: 'assignment_override',
          malformed: false,
          count: agent.tools.length,
          tools: [...agent.tools].sort(),
        },
      });
    }

    expect(effectiveToolsByRole.get('Sales Agent')).toHaveLength(10);
    expect(effectiveToolsByRole.get('Sales Lead')).toHaveLength(4);
    expect(effectiveToolsByRole.get('Sales Ops')).toHaveLength(12);
    expect(effectiveToolsByRole.get('Development QA')).toHaveLength(9);
    expect(effectiveToolsByRole.get('Sales Ops')).toEqual(expect.arrayContaining([
      'crm_submit_proposal_to_platform',
      'crm_submit_marketplace_bid',
    ]));
    expect(effectiveToolsByRole.get('Development QA')).not.toEqual(expect.arrayContaining([
      'crm_upsert_lead',
      'crm_record_approval',
      'crm_submit_proposal_to_platform',
      'crm_submit_marketplace_bid',
    ]));
  });

  it('fails closed for non-Agent-HQ MCP assignments with missing or malformed tool allowlists', async () => {
    await createRegistryTables();
    await getDb().run(`
      INSERT INTO agents (id, tenant_id, name, session_key)
      VALUES (1, 1, 'Missing', 'agent:missing:main'), (2, 1, 'Malformed', 'agent:malformed:main')
    `);
    await getDb().run(`INSERT INTO mcp_servers (id, tenant_id, name, slug, command, args) VALUES (40, 1, 'Example CRM', 'example-crm', 'node', '["crm-mcp.js"]')`);
    await getDb().run(`INSERT INTO agent_mcp_assignments (agent_id, mcp_server_id, overrides) VALUES (1, 40, '{}')`);
    await getDb().run(`INSERT INTO agent_mcp_assignments (agent_id, mcp_server_id, overrides) VALUES (2, 40, '{"allowed_tools":"crm_search_leads"}')`);

    for (const agentId of [1, 2]) {
      const workingDirectory = makeTempDir(`agent-hq-crm-fail-closed-${agentId}-`);
      const result = await materializeAgentMcpConfig({
              db: getDb(),
              agentId,
              workingDirectory,
            });
      const config = readConfigForAssertions(path.join(workingDirectory, '.mcp.json'));
      const server = config.mcpServers[`example-crm__agent-${agentId}`];

      expect(result.ok).toBe(true);
      expect(server.toolFilter.include).toEqual(['__agent_hq_no_allowed_mcp_tools__']);
      expect(server.agentHqAssignment.toolAllowlist.count).toBe(0);
      expect(server.agentHqAssignment.toolAllowlist.tools).toEqual([]);
      expect(server.agentHqAssignment.toolAllowlist).toMatchObject(
        agentId === 1
          ? { source: 'missing_assignment_override', malformed: false }
          : { source: 'assignment_override', malformed: true },
      );
    }
  });

  it('does not materialize disabled MCP assignments or disabled MCP servers', async () => {
    await createRegistryTables();
    await getDb().run(`INSERT INTO agents (id, tenant_id, name, session_key) VALUES (1, 1, 'Agent', 'agent:test-1:main')`);
    await getDb().run(`INSERT INTO mcp_servers (id, tenant_id, name, slug, command, args, enabled) VALUES (40, 1, 'Example CRM', 'example-crm', 'node', '["crm-mcp.js"]', 1)`);
    await getDb().run(`INSERT INTO mcp_servers (id, tenant_id, name, slug, command, args, enabled) VALUES (41, 1, 'Disabled CRM', 'disabled-crm', 'node', '["crm-mcp.js"]', 0)`);
    await getDb().run(`
      INSERT INTO agent_mcp_assignments (agent_id, mcp_server_id, overrides, enabled)
      VALUES
        (1, 40, '{"allowed_tools":["crm_search_leads"]}', 0),
        (1, 41, '{"allowed_tools":["crm_search_leads"]}', 1)
    `);
    const workingDirectory = makeTempDir('agent-hq-crm-disabled-');

    const result = await materializeAgentMcpConfig({
          db: getDb(),
          agentId: 1,
          workingDirectory,
        });

    expect(result.ok).toBe(true);
    expect(result.count).toBe(0);
    expect(fs.existsSync(path.join(workingDirectory, '.mcp.json'))).toBe(false);
  });

  it('reuses an existing valid materialized Agent HQ MCP key for the same agent', async () => {
    await createRegistryTables();
    await getDb().run(`INSERT INTO agents (id, tenant_id, name, session_key) VALUES (1, 1, 'Agent', 'agent:agent:main')`);
    await getDb().run(`INSERT INTO mcp_servers (id, tenant_id, name, slug, command, args) VALUES (30, 1, 'Agent HQ', 'agent-hq', 'node', '["server.js"]')`);
    await getDb().run(`INSERT INTO agent_mcp_assignments (agent_id, mcp_server_id) VALUES (1, 30)`);
    const workingDirectory = makeTempDir('agent-hq-mcp-reuse-');

    const first = await materializeAgentMcpConfig({
          db: getDb(),
          agentId: 1,
          workingDirectory,
          materializeOpenClawGlobalConfig: true,
        });
    const firstConfig = readConfigForAssertions(path.join(workingDirectory, '.mcp.json'));
    const firstKey = firstConfig.mcpServers['agent-hq__agent-1'].env.AGENT_HQ_MCP_API_KEY;
    const second = await materializeAgentMcpConfig({
          db: getDb(),
          agentId: 1,
          workingDirectory,
          materializeOpenClawGlobalConfig: true,
        });
    const secondConfig = readConfigForAssertions(path.join(workingDirectory, '.mcp.json'));

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    expect(secondConfig.mcpServers['agent-hq__agent-1'].env.AGENT_HQ_MCP_API_KEY).toBe(firstKey);
    const openClawConfig = fs.existsSync(process.env.OPENCLAW_CONFIG_PATH!)
      ? readConfigForAssertions(process.env.OPENCLAW_CONFIG_PATH!)
      : {};
    expect(openClawConfig.mcp?.servers['agent-hq__agent-1']).toBeUndefined();
    const keyCount = await getDb().get(`SELECT COUNT(*) as count FROM mcp_api_keys WHERE agent_id = 1`) as { count: number };
    expect(keyCount.count).toBe(1);
  });

  it('syncs OpenClaw MCP config into the agent workspace without touching global config by default', async () => {
    await createRegistryTables();
    const workspaceDirectory = makeTempDir('agent-hq-openclaw-workspace-');
    const taskWorktreeDirectory = path.join(workspaceDirectory, 'task-449');
    fs.mkdirSync(taskWorktreeDirectory, { recursive: true });
    await getDb().run(`INSERT INTO agents (id, tenant_id, name, session_key, openclaw_agent_id, runtime_type, workspace_path) VALUES (1, 1, 'Agent', 'agent:cinder-backend:main', 'cinder-backend', 'openclaw', ?)`, workspaceDirectory);
    await getDb().run(`INSERT INTO mcp_servers (id, tenant_id, name, slug, command, args) VALUES (30, 1, 'Lease Manager', 'dev-environment-lease-manager', '.venv/bin/dev-env-lease-mcp', '["--config","config/environments.json"]')`);
    await getDb().run(`INSERT INTO agent_mcp_assignments (agent_id, mcp_server_id) VALUES (1, 30)`);

    const result = await syncAssignedMcpForAgent({
          db: getDb(),
          agentId: 1,
          workingDirectory: taskWorktreeDirectory,
        });

    expect(result.ok).toBe(true);
    expect(result.workingDirectory).toBe(workspaceDirectory);
    expect(fs.existsSync(path.join(workspaceDirectory, '.mcp.json'))).toBe(true);
    expect(fs.existsSync(path.join(workspaceDirectory, '.openclaw', 'extensions', 'agent-hq-mcp', '.mcp.json'))).toBe(true);
    expect(fs.existsSync(path.join(workspaceDirectory, '.openclaw', 'extensions', 'agent-hq-mcp', '.claude-plugin', 'plugin.json'))).toBe(true);
    const config = readConfigForAssertions(path.join(workspaceDirectory, '.mcp.json'));
    expect(config.mcpServers['dev-environment-lease-manager__agent-1'].env.AGENT_HQ_MCP_API_KEY).toMatch(/^ahq_mcp_/);
    expect(fs.existsSync(path.join(taskWorktreeDirectory, '.mcp.json'))).toBe(false);
    expect(fs.existsSync(path.join(taskWorktreeDirectory, '.openclaw', 'extensions', 'agent-hq-mcp', '.mcp.json'))).toBe(false);
    const openClawConfig = fs.existsSync(process.env.OPENCLAW_CONFIG_PATH!)
      ? readConfigForAssertions(process.env.OPENCLAW_CONFIG_PATH!)
      : {};
    expect(openClawConfig.mcp?.servers).toBeUndefined();
  });

  it('refreshes the OpenClaw plugin registry once after successful OpenClaw MCP sync', async () => {
    await createRegistryTables();
    const workspaceDirectory = makeTempDir('agent-hq-openclaw-refresh-');
    await getDb().run(`INSERT INTO agents (id, tenant_id, name, session_key, runtime_type, workspace_path) VALUES (1, 1, 'Agent', 'agent:test-1:main', 'openclaw', ?)`, workspaceDirectory);
    await getDb().run(`INSERT INTO mcp_servers (id, tenant_id, name, slug, command, args) VALUES (30, 1, 'Agent HQ', 'agent-hq', 'node', '["server.js"]')`);
    await getDb().run(`INSERT INTO agent_mcp_assignments (agent_id, mcp_server_id) VALUES (1, 30)`);
    const refreshOpenClawPluginRegistry = jest.fn(() => ({
      ok: true,
      command: 'openclaw',
      args: ['plugins', 'registry', '--refresh'],
      status: 0,
    }));

    const result = await syncAssignedMcpForAgent({
          db: getDb(),
          agentId: 1,
          materializeOpenClawGlobalConfig: true,
          refreshOpenClawPluginRegistry,
        });

    expect(result.ok).toBe(true);
    expect(refreshOpenClawPluginRegistry).toHaveBeenCalledTimes(1);
    expect(refreshOpenClawPluginRegistry).toHaveBeenCalledWith(expect.objectContaining({
      agentId: 1,
      workingDirectory: workspaceDirectory,
      materializedCount: 1,
    }));
  });

  it('does not refresh the OpenClaw plugin registry for failed or no-op syncs', async () => {
    await createRegistryTables();
    const workspaceDirectory = makeTempDir('agent-hq-openclaw-noop-');
    await getDb().run(`
      INSERT INTO agents (id, tenant_id, name, session_key, runtime_type, workspace_path)
      VALUES
        (1, 1, 'Agent', 'agent:test-1:main', 'openclaw', ?),
        (2, 1, 'No Workspace', 'agent:test-2:main', 'openclaw', '')
    `, workspaceDirectory);
    const refreshOpenClawPluginRegistry = jest.fn(() => ({
      ok: true,
      command: 'openclaw',
      args: ['plugins', 'registry', '--refresh'],
      status: 0,
    }));

    const noop = await syncAssignedMcpForAgent({
          db: getDb(),
          agentId: 1,
          refreshOpenClawPluginRegistry,
        });
    const failed = await syncAssignedMcpForAgent({
          db: getDb(),
          agentId: 2,
          refreshOpenClawPluginRegistry,
        });

    expect(noop.ok).toBe(true);
    expect(noop.count).toBe(0);
    expect(failed.ok).toBe(false);
    expect(failed.skipped).toBe('missing_workspace');
    expect(refreshOpenClawPluginRegistry).not.toHaveBeenCalled();
  });

  it('keeps the workspace bundle plugin enabled even when an OpenClaw global sync has zero assigned MCP servers', async () => {
    await createRegistryTables();
    const workspaceDirectory = makeTempDir('agent-hq-openclaw-zero-count-');
    const configPath = process.env.OPENCLAW_CONFIG_PATH!;
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, JSON.stringify({
      plugins: {
        entries: {
          'agent-hq-mcp': { enabled: true, config: { timeoutSeconds: 180 } },
          operator: { enabled: true },
        },
      },
    }), 'utf8');
    await getDb().run(`INSERT INTO agents (id, tenant_id, name, session_key, runtime_type, workspace_path) VALUES (1, 1, 'Agent', 'agent:test-1:main', 'openclaw', ?)`, workspaceDirectory);
    const refreshOpenClawPluginRegistry = jest.fn(() => ({
      ok: true,
      command: 'openclaw',
      args: ['plugins', 'registry', '--refresh'],
      status: 0,
    }));

    const result = await syncAssignedMcpForAgent({
          db: getDb(),
          agentId: 1,
          materializeOpenClawGlobalConfig: true,
          refreshOpenClawPluginRegistry,
        });
    const openClawConfig = readConfigForAssertions(configPath);

    expect(result.ok).toBe(true);
    expect(result.count).toBe(0);
    expect(fs.existsSync(path.join(workspaceDirectory, '.mcp.json'))).toBe(false);
    expect(fs.existsSync(path.join(workspaceDirectory, '.openclaw', 'extensions', 'agent-hq-mcp', '.mcp.json'))).toBe(false);
    expect(openClawConfig.plugins.entries['agent-hq-mcp']).toEqual({ enabled: true, config: { timeoutSeconds: 180 } });
    expect(openClawConfig.plugins.entries.operator).toEqual({ enabled: true });
    expect(refreshOpenClawPluginRegistry).not.toHaveBeenCalled();
  });

  it('surfaces OpenClaw plugin registry refresh failures as sync failures with actionable context', async () => {
    await createRegistryTables();
    const workspaceDirectory = makeTempDir('agent-hq-openclaw-refresh-fail-');
    await getDb().run(`INSERT INTO agents (id, tenant_id, name, session_key, runtime_type, workspace_path) VALUES (1, 1, 'Agent', 'agent:test-1:main', 'openclaw', ?)`, workspaceDirectory);
    await getDb().run(`INSERT INTO mcp_servers (id, tenant_id, name, slug, command, args) VALUES (30, 1, 'Agent HQ', 'agent-hq', 'node', '["server.js"]')`);
    await getDb().run(`INSERT INTO agent_mcp_assignments (agent_id, mcp_server_id) VALUES (1, 30)`);
    const refreshOpenClawPluginRegistry = jest.fn(() => ({
      ok: false,
      command: 'openclaw',
      args: ['plugins', 'registry', '--refresh'],
      status: 1,
      stderr: 'registry locked',
      error: 'registry locked',
    }));

    const result = await syncAssignedMcpForAgent({
          db: getDb(),
          agentId: 1,
          materializeOpenClawGlobalConfig: true,
          refreshOpenClawPluginRegistry,
        });

    expect(result.ok).toBe(false);
    expect(result.error).toContain('OpenClaw plugin registry refresh failed');
    expect(result.error).toContain('openclaw plugins registry --refresh');
    expect(result.error).toContain('registry locked');
    expect(result.warnings).toEqual(expect.arrayContaining([expect.stringContaining('registry locked')]));
  });

  it('does not refresh the OpenClaw plugin registry for a workspace-only multi-agent server sync batch', async () => {
    await createRegistryTables();
    const firstWorkspace = makeTempDir('agent-hq-openclaw-batch-one-');
    const secondWorkspace = makeTempDir('agent-hq-openclaw-batch-two-');
    await getDb().run(`
      INSERT INTO agents (id, tenant_id, name, session_key, runtime_type, workspace_path)
      VALUES
        (1, 1, 'One', 'agent:one:main', 'openclaw', ?),
        (2, 1, 'Two', 'agent:two:main', 'openclaw', ?)
    `, firstWorkspace, secondWorkspace);
    await getDb().run(`INSERT INTO mcp_servers (id, tenant_id, name, slug, command, args) VALUES (30, 1, 'Agent HQ', 'agent-hq', 'node', '["server.js"]')`);
    await getDb().run(`INSERT INTO agent_mcp_assignments (agent_id, mcp_server_id) VALUES (1, 30), (2, 30)`);
    const refreshOpenClawPluginRegistry = jest.fn(() => ({
      ok: true,
      command: 'openclaw',
      args: ['plugins', 'registry', '--refresh'],
      status: 0,
    }));

    const results = await syncAssignedMcpForServer({
          db: getDb(),
          mcpServerId: 30,
          refreshOpenClawPluginRegistry,
        });

    expect(results).toHaveLength(2);
    expect(results.every(result => result.ok)).toBe(true);
    expect(refreshOpenClawPluginRegistry).not.toHaveBeenCalled();
  });

  it('keeps assigned MCP entries isolated in each workspace with distinct plugin identities', async () => {
    await createRegistryTables();
    const firstWorkspace = makeTempDir('agent-hq-mcp-agent-one-');
    const secondWorkspace = makeTempDir('agent-hq-mcp-agent-two-');
    await getDb().run(`INSERT INTO agents (id, tenant_id, name, session_key, openclaw_agent_id, runtime_type, workspace_path) VALUES (1, 1, 'Cinder', 'agent:cinder-backend:main', 'cinder-backend', 'openclaw', ?)`, firstWorkspace);
    await getDb().run(`INSERT INTO agents (id, tenant_id, name, session_key, openclaw_agent_id, runtime_type, workspace_path) VALUES (2, 1, 'Beacon', 'agent:beacon-pm:main', 'beacon-pm', 'openclaw', ?)`, secondWorkspace);
    await getDb().run(`INSERT INTO mcp_servers (id, tenant_id, name, slug, command, args) VALUES (30, 1, 'Agent HQ', 'agent-hq', 'node', '["server.js"]')`);
    await getDb().run(`INSERT INTO agent_mcp_assignments (agent_id, mcp_server_id) VALUES (1, 30), (2, 30)`);

    const first = await syncAssignedMcpForAgent({
          db: getDb(),
          agentId: 1,
          materializeOpenClawGlobalConfig: true,
        });
    const second = await syncAssignedMcpForAgent({
          db: getDb(),
          agentId: 2,
          materializeOpenClawGlobalConfig: true,
        });
    const openClawConfig = fs.existsSync(process.env.OPENCLAW_CONFIG_PATH!)
      ? readConfigForAssertions(process.env.OPENCLAW_CONFIG_PATH!)
      : {};
    const firstConfig = readBundleConfig(firstWorkspace);
    const secondConfig = readBundleConfig(secondWorkspace);
    const firstServer = firstConfig.mcpServers['agent-hq__agent-1'];
    const secondServer = secondConfig.mcpServers['agent-hq__agent-2'];
    const firstOpenClawServer = openClawConfig.mcp?.servers['agent-hq__agent-1'];
    const secondOpenClawServer = openClawConfig.mcp?.servers['agent-hq__agent-2'];

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    expect(firstServer.env.AGENT_HQ_MCP_API_KEY).toMatch(/^ahq_mcp_/);
    expect(secondServer.env.AGENT_HQ_MCP_API_KEY).toMatch(/^ahq_mcp_/);
    expect(firstServer.env.AGENT_HQ_MCP_API_KEY).not.toBe(secondServer.env.AGENT_HQ_MCP_API_KEY);
    expect(firstConfig.mcpServers['agent-hq__agent-2']).toBeUndefined();
    expect(secondConfig.mcpServers['agent-hq__agent-1']).toBeUndefined();
    expect(firstOpenClawServer).toBeUndefined();
    expect(secondOpenClawServer).toBeUndefined();
    expect(first.bundlePluginId).not.toBe(second.bundlePluginId);
  });

  it('projects only the active Agent HQ and lease-manager MCP servers for each OpenClaw agent workspace', async () => {
    await createRegistryTables();
    const agents = [
      { id: 94, name: 'Cinder', slug: 'cinder-backend' },
      { id: 95, name: 'Prism', slug: 'prism-frontend' },
      { id: 96, name: 'Talon', slug: 'talon-qa' },
      { id: 97, name: 'Anchor', slug: 'anchor-devops' },
    ];
    await getDb().run(`INSERT INTO mcp_servers (id, tenant_id, name, slug, command, args) VALUES (30, 1, 'Agent HQ', 'agent-hq', 'node', '["server.js"]')`);
    await getDb().run(`INSERT INTO mcp_servers (id, tenant_id, name, slug, command, args) VALUES (31, 1, 'Lease Manager', 'dev-environment-lease-manager', 'dev-env-lease-mcp', '["--stdio"]')`);

    const workspaces = new Map<number, string>();
    for (const agent of agents) {
      const workspace = makeTempDir(`agent-hq-${agent.slug}-`);
      workspaces.set(agent.id, workspace);
      await getDb().run(`
        INSERT INTO agents (id, tenant_id, name, session_key, openclaw_agent_id, runtime_type, workspace_path)
        VALUES (?, 1, ?, ?, ?, 'openclaw', ?)
      `, agent.id, agent.name, `agent:${agent.slug}:main`, agent.slug, workspace);
      await getDb().run(`INSERT INTO agent_mcp_assignments (agent_id, mcp_server_id) VALUES (?, 30), (?, 31)`, agent.id, agent.id);
    }

    for (const agent of agents) {
      const result = await syncAssignedMcpForAgent({
              db: getDb(),
              agentId: agent.id,
              materializeOpenClawGlobalConfig: true,
            });
      expect(result.ok).toBe(true);
      const workspace = workspaces.get(agent.id)!;
      const bundleConfig = readBundleConfig(workspace);
      const visibleServerNames = Object.keys(bundleConfig.mcpServers).sort();
      expect(visibleServerNames).toEqual([
        `agent-hq__agent-${agent.id}`,
        `dev-environment-lease-manager__agent-${agent.id}`,
      ]);
      for (const other of agents.filter(other => other.id !== agent.id)) {
        expect(visibleServerNames).not.toContain(`agent-hq__agent-${other.id}`);
        expect(visibleServerNames).not.toContain(`dev-environment-lease-manager__agent-${other.id}`);
      }
      const agentHqKey = bundleConfig.mcpServers[`agent-hq__agent-${agent.id}`].env.AGENT_HQ_MCP_API_KEY;
      expect(agentHqKey).toMatch(/^ahq_mcp_/);
      expect(bundleConfig.mcpServers[`dev-environment-lease-manager__agent-${agent.id}`].env.AGENT_HQ_MCP_API_KEY).toBe(agentHqKey);
    }

    const openClawConfig = fs.existsSync(process.env.OPENCLAW_CONFIG_PATH!)
      ? readConfigForAssertions(process.env.OPENCLAW_CONFIG_PATH!)
      : {};
    const globalServerNames = Object.keys(openClawConfig.mcp?.servers ?? {}).sort();
    expect(globalServerNames).toEqual([]);
  });

  it('removes the active agent Agent HQ scoped MCP entries from shared OpenClaw global config while preserving others', () => {
    const configPath = process.env.OPENCLAW_CONFIG_PATH!;
    fs.writeFileSync(configPath, JSON.stringify({
      mcp: {
        servers: {
          'agent-hq__agent-1': { command: 'node', args: ['old.js'], codex: { agents: ['cinder-backend'] } },
          'agent-hq__agent-2': { command: 'node', args: ['other.js'], codex: { agents: ['beacon-pm'] } },
          'custom__agent-42': { command: 'node', args: ['operator-scoped.js'] },
          operator: { command: 'node', args: ['operator.js'] },
        },
      },
    }), 'utf8');

    const result = materializeOpenClawGlobalMcpConfig({
      agentId: 1,
      agentSlug: 'cinder-backend',
      desiredServers: {},
      configPath,
    });
    const openClawConfig = readConfigForAssertions(configPath);

    expect(result.ok).toBe(true);
    expect(openClawConfig.mcp.servers['agent-hq__agent-1']).toBeUndefined();
    expect(openClawConfig.mcp.servers['agent-hq__agent-2']).toBeDefined();
    expect(openClawConfig.mcp.servers['custom__agent-42']).toBeDefined();
    expect(openClawConfig.mcp.servers.operator).toBeDefined();
  });

  it('syncs Hermes MCP config into the prepared runtime directory with an Agent HQ key', async () => {
    await createRegistryTables();
    const workspaceDirectory = makeTempDir('agent-hq-hermes-workspace-');
    const hermesProfileDirectory = makeTempDir('agent-hq-hermes-profile-');
    await getDb().run(`INSERT INTO agents (id, tenant_id, name, session_key, runtime_type, workspace_path) VALUES (1, 1, 'Hermes Agent', 'agent:hermes:main', 'hermes', ?)`, workspaceDirectory);
    await getDb().run(`INSERT INTO mcp_servers (id, tenant_id, name, slug, command, args) VALUES (30, 1, 'Agent HQ', 'agent-hq', 'node', '["server.js"]')`);
    await getDb().run(`INSERT INTO agent_mcp_assignments (agent_id, mcp_server_id) VALUES (1, 30)`);

    const result = await syncAssignedMcpForAgent({
          db: getDb(),
          agentId: 1,
          workingDirectory: hermesProfileDirectory,
        });

    expect(result.ok).toBe(true);
    expect(result.runtimeType).toBe('hermes');
    expect(result.workingDirectory).toBe(hermesProfileDirectory);
    const config = readConfigForAssertions(path.join(hermesProfileDirectory, '.mcp.json'));
    expect(config.mcpServers['agent-hq__agent-1']).toMatchObject({ command: 'node', args: ['server.js'] });
    expect(config.mcpServers['agent-hq__agent-1'].env.AGENT_HQ_MCP_API_KEY).toMatch(/^ahq_mcp_/);
    expect(fs.existsSync(path.join(hermesProfileDirectory, '.openclaw', 'extensions', 'agent-hq-mcp', '.mcp.json'))).toBe(true);
    if (fs.existsSync(process.env.OPENCLAW_CONFIG_PATH!)) {
      const openClawConfig = readConfigForAssertions(process.env.OPENCLAW_CONFIG_PATH!);
      expect(openClawConfig.mcp?.servers).toBeUndefined();
    }
  });

  it('removes stale scoped global OpenClaw MCP entries when an agent no longer uses OpenClaw runtime', async () => {
    await createRegistryTables();
    const configPath = process.env.OPENCLAW_CONFIG_PATH!;
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, JSON.stringify({
      mcp: {
        servers: {
          'agent-hq__agent-1': { command: 'node', args: ['old.js'], env: { AGENT_HQ_MCP_API_KEY: 'old-key' } },
          'dev-environment-lease-manager__agent-1': { command: 'lease-mcp', env: { AGENT_HQ_MCP_API_KEY: 'old-key' } },
          'agent-hq__agent-2': { command: 'node', args: ['other.js'], env: { AGENT_HQ_MCP_API_KEY: 'other-key' } },
        },
      },
    }), 'utf8');
    const hermesHome = makeTempDir('agent-hq-hermes-cleanup-');
    await getDb().run(`INSERT INTO agents (id, tenant_id, name, session_key, openclaw_agent_id, runtime_type, workspace_path) VALUES (1, 1, 'Tooling PM', 'agent:tooling-pm:main', 'tooling-pm', 'hermes', ?)`, hermesHome);
    await getDb().run(`INSERT INTO mcp_servers (id, tenant_id, name, slug, command, args) VALUES (30, 1, 'Agent HQ', 'agent-hq', 'node', '["server.js"]')`);
    await getDb().run(`INSERT INTO agent_mcp_assignments (agent_id, mcp_server_id) VALUES (1, 30)`);

    const result = await syncAssignedMcpForAgent({
          db: getDb(),
          agentId: 1,
          materializeOpenClawGlobalConfig: true,
        });
    const openClawConfig = readConfigForAssertions(configPath);

    expect(result.ok).toBe(true);
    expect(result.runtimeType).toBe('hermes');
    expect(openClawConfig.mcp.servers['agent-hq__agent-1']).toBeUndefined();
    expect(openClawConfig.mcp.servers['dev-environment-lease-manager__agent-1']).toBeUndefined();
    expect(openClawConfig.mcp.servers['agent-hq__agent-2']).toMatchObject({ command: 'node', args: ['other.js'] });
  });

  it('materializes assigned MCP servers into Hermes config.yaml while preserving external servers', async () => {
    await createRegistryTables();
    const hermesHome = makeTempDir('agent-hq-hermes-native-');
    const configPath = path.join(hermesHome, 'config.yaml');
    fs.writeFileSync(configPath, [
      'model:',
      '  default: gpt-5',
      'mcp_servers:',
      '  operator:',
      '    command: operator-mcp',
      '  agent-hq__agent-1:',
      '    command: stale-node',
      'agent_hq_managed_mcp_servers:',
      '  - agent-hq__agent-1',
      '',
    ].join('\n'), 'utf8');
    await getDb().run("INSERT INTO agents (id, tenant_id, name, session_key, runtime_type) VALUES (1, 1, 'Hermes Agent', 'agent:hermes:main', 'hermes')");
    await getDb().run("INSERT INTO mcp_servers (id, tenant_id, name, slug, command, args) VALUES (30, 1, 'Agent HQ', 'agent-hq', 'node', '[\"server.js\"]')");
    await getDb().run("INSERT INTO mcp_servers (id, tenant_id, name, slug, command, args) VALUES (31, 1, 'Lease Manager', 'dev-environment-lease-manager', 'dev-env-lease-mcp', '[\"--stdio\"]')");
    await getDb().run("INSERT INTO agent_mcp_assignments (agent_id, mcp_server_id) VALUES (1, 30), (1, 31)");

    const result = await materializeHermesMcpConfig({
          db: getDb(),
          agentId: 1,
          hermesHome,
        });
    const yaml = fs.readFileSync(configPath, 'utf8');

    expect(result.ok).toBe(true);
    expect(result.count).toBe(2);
    expect(result.serverNames).toEqual([
      'agent-hq__agent-1',
      'dev-environment-lease-manager__agent-1',
    ]);
    expect(yaml).toContain('model:\n  default: gpt-5');
    expect(yaml).toContain('  operator:\n    command: operator-mcp');
    expect(yaml).toContain('  "agent-hq__agent-1":');
    expect(hermesUpstreams(yaml).some(server=>server.command==='node')).toBe(true);
    expect(hermesUpstreams(yaml).some(server=>server.args.includes('server.js'))).toBe(true);
    expect(yaml).toContain('  "dev-environment-lease-manager__agent-1":');
    expect(yaml).toContain('agent_hq_managed_mcp_servers:\n  - "agent-hq__agent-1"\n  - "dev-environment-lease-manager__agent-1"');
    expect(hermesUpstreams(yaml).every(server=>server.env.AGENT_HQ_MCP_API_KEY.startsWith('ahq_mcp_'))).toBe(true);
    expect(yaml).not.toContain('stale-node');
  });

  it('resolves relative path-style Hermes MCP command and args against cwd', async () => {
    await createRegistryTables();
    const hermesHome = makeTempDir('agent-hq-hermes-relcmd-');
    const leaseDir = makeTempDir('agent-hq-lease-mgr-');
    const absoluteArg = path.join(leaseDir, 'already-absolute.json');
    await getDb().run("INSERT INTO agents (id, tenant_id, name, session_key, runtime_type) VALUES (1, 1, 'Hermes Agent', 'agent:hermes:main', 'hermes')");
    // Relative path-style command (would fail with ENOENT in Hermes) plus a cwd...
    await getDb().run("INSERT INTO mcp_servers (id, tenant_id, name, slug, command, args, cwd) VALUES (31, 1, 'Lease Manager', 'dev-environment-lease-manager', '.venv/bin/dev-env-lease-mcp', ?, ?)", JSON.stringify(['--config', 'config/environments.json', '--stdio', 'bare-value', absoluteArg]), leaseDir);
    // ...and a bare PATH-resolved command which must be left untouched.
    await getDb().run("INSERT INTO mcp_servers (id, tenant_id, name, slug, command, args) VALUES (30, 1, 'Agent HQ', 'agent-hq', 'node', '[\"server.js\"]')");
    await getDb().run("INSERT INTO agent_mcp_assignments (agent_id, mcp_server_id) VALUES (1, 30), (1, 31)");

    await materializeHermesMcpConfig({ db: getDb(), agentId: 1, hermesHome });
    const yaml = fs.readFileSync(path.join(hermesHome, 'config.yaml'), 'utf8');

    expect(hermesUpstreams(yaml).find(server=>server.cwd===leaseDir).command).toBe(path.join(leaseDir,'.venv/bin/dev-env-lease-mcp'));
    expect(yaml).not.toContain('".venv/bin/dev-env-lease-mcp"');
    expect(hermesUpstreams(yaml).find(server=>server.cwd===leaseDir).args).toContain(path.join(leaseDir,'config/environments.json'));
    expect(yaml).not.toContain('- "config/environments.json"');
    expect(hermesUpstreams(yaml).find(server=>server.cwd===leaseDir).args).toContain('--config');
    expect(hermesUpstreams(yaml).find(server=>server.cwd===leaseDir).args).toContain('--stdio');
    expect(hermesUpstreams(yaml).find(server=>server.cwd===leaseDir).args).toContain('bare-value');
    expect(hermesUpstreams(yaml).find(server=>server.cwd===leaseDir).args).toContain(absoluteArg);
    // Bare executable name stays as-is for PATH lookup.
    expect(hermesUpstreams(yaml).some(server=>server.command==='node')).toBe(true);
  });

  it('rewrites the Agent HQ MCP node binary, entrypoint, and cwd to the running process', async () => {
    await createRegistryTables();
    const hermesHome = makeTempDir('agent-hq-hermes-portable-');
    await getDb().run("INSERT INTO agents (id, tenant_id, name, session_key, runtime_type) VALUES (1, 1, 'Hermes Agent', 'agent:hermes:main', 'hermes')");
    await getDb().run("INSERT INTO mcp_servers (id, tenant_id, name, slug, command, args, cwd) VALUES (30, 1, 'Agent HQ', 'agent-hq', '/fake/host/bin/node', '[\"/fake/host/agent-hq/api/dist/mcp/server.js\"]', '/fake/host/agent-hq/api')");
    await getDb().run("INSERT INTO agent_mcp_assignments (agent_id, mcp_server_id) VALUES (1, 30)");

    await materializeHermesMcpConfig({ db: getDb(), agentId: 1, hermesHome });
    const yaml = fs.readFileSync(path.join(hermesHome, 'config.yaml'), 'utf8');

    // Host-specific node binary -> the node running this process.
    expect(yaml).toContain(`"command": ${JSON.stringify(process.execPath)}`);
    expect(yaml).not.toContain('/fake/host/bin/node');
    // Host-specific server.js path -> resolved against this build's dist dir; absolute, ends in mcp/server.js.
    expect(yaml).not.toContain('/fake/host/agent-hq/api/dist/mcp/server.js');
    expect(hermesUpstreams(yaml)[0].args[0]).toMatch(/\/mcp\/server\.js$/);
    // Host-specific cwd is rewritten away.
    expect(yaml).not.toContain('"cwd": "/fake/host/agent-hq/api"');
  });

  it('enables the agent-hq-mcp workspace bundle plugin idempotently', () => {
    const configPath = path.join(makeTempDir('agent-hq-openclaw-config-'), 'openclaw.json');
    fs.writeFileSync(configPath, JSON.stringify({
      plugins: {
        allow: ['existing'],
        entries: {
          existing: { enabled: true },
        },
      },
    }), 'utf8');

    const first = ensureOpenClawMcpWorkspaceBundleEnabled(configPath);
    const second = ensureOpenClawMcpWorkspaceBundleEnabled(configPath);
    const config = readConfigForAssertions(configPath);

    expect(first.ok).toBe(true);
    expect(first.changed).toBe(true);
    expect(second.ok).toBe(true);
    expect(second.changed).toBe(false);
    expect(config.plugins.entries.existing.enabled).toBe(true);
    expect(config.plugins.entries['agent-hq-mcp']).toEqual({ enabled: true });
    expect(config.plugins.allow).toEqual(['existing', 'agent-hq-mcp']);
  });

  it('preserves existing agent-hq-mcp plugin entry config when enabling it', () => {
    const configPath = path.join(makeTempDir('agent-hq-openclaw-config-'), 'openclaw.json');
    fs.writeFileSync(configPath, JSON.stringify({
      plugins: {
        entries: {
          'agent-hq-mcp': { enabled: false, config: { timeoutSeconds: 180 } },
        },
      },
    }), 'utf8');

    const result = ensureOpenClawMcpWorkspaceBundleEnabled(configPath);
    const config = readConfigForAssertions(configPath);

    expect(result.ok).toBe(true);
    expect(result.changed).toBe(true);
    expect(config.plugins.entries['agent-hq-mcp']).toEqual({ enabled: true, config: { timeoutSeconds: 180 } });
  });

  it('does not create a global OpenClaw config only to register the workspace bundle plugin', () => {
    const configPath = path.join(makeTempDir('agent-hq-openclaw-config-'), 'openclaw.json');

    const result = ensureOpenClawMcpWorkspaceBundleEnabled(configPath);

    expect(result.ok).toBe(true);
    expect(result.changed).toBe(false);
    expect(fs.existsSync(configPath)).toBe(false);
  });

  it('materializes the OpenClaw bundle into the workspace configured for the dispatch slug', async () => {
    await createRegistryTables();
    const root = makeTempDir('agent-hq-openclaw-dispatch-slug-');
    const openClawWorkspace = path.join(root, 'ws-lumen');
    const staleWorkspace = path.join(root, 'ws-stale');
    fs.mkdirSync(openClawWorkspace, { recursive: true });
    fs.mkdirSync(staleWorkspace, { recursive: true });
    const configPath = process.env.OPENCLAW_CONFIG_PATH!;
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, JSON.stringify({
      agents: {
        defaults: { workspace: path.join(root, 'ws-default') },
        list: [
          { id: 'main', default: true },
          { id: 'lumen-frontend', workspace: openClawWorkspace },
        ],
      },
    }), 'utf8');
    await getDb().run(`INSERT INTO agents (id, tenant_id, name, session_key, openclaw_agent_id, runtime_type, workspace_path)
       VALUES (1, 1, 'Lumen', 'agent:pool-client:lumen-frontend:frontend-engineer:main', 'globex-frontend', 'openclaw', ?)`, staleWorkspace);
    await getDb().run(`INSERT INTO mcp_servers (id, tenant_id, name, slug, command, args) VALUES (30, 1, 'Agent HQ', 'agent-hq', 'node', '["server.js"]')`);
    await getDb().run(`INSERT INTO agent_mcp_assignments (agent_id, mcp_server_id) VALUES (1, 30)`);

    const result = await syncAssignedMcpForAgent({
          db: getDb(),
          agentId: 1,
          dispatchAgentSlug: 'lumen-frontend',
        });

    expect(result.ok).toBe(true);
    expect(result.workingDirectory).toBe(openClawWorkspace);
    expect(fs.existsSync(path.join(openClawWorkspace, '.openclaw', 'extensions', 'agent-hq-mcp', '.mcp.json'))).toBe(true);
    expect(fs.existsSync(path.join(staleWorkspace, '.mcp.json'))).toBe(false);
    expect(result.warnings).toEqual(expect.arrayContaining([
      expect.stringContaining('differs from the OpenClaw workspace'),
    ]));
  });

  it('retires scoped global MCP config for assigned OpenClaw agents outside dispatch', async () => {
    await createRegistryTables();
    const root = makeTempDir('agent-hq-openclaw-routed-bundle-');
    const openClawWorkspace = path.join(root, 'ws-orion');
    const storedWorkspace = path.join(root, 'stored-orion');
    fs.mkdirSync(openClawWorkspace, { recursive: true });
    fs.mkdirSync(storedWorkspace, { recursive: true });
    const configPath = process.env.OPENCLAW_CONFIG_PATH!;
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, JSON.stringify({
      agents: {
        defaults: { workspace: path.join(root, 'ws-default') },
        list: [
          { id: 'main', default: true },
          { id: 'tooling-pm', workspace: openClawWorkspace },
        ],
      },
      mcp: {
        servers: {
          'agent-hq__agent-94': {
            command: 'node',
            args: ['server.js'],
            env: { AGENT_HQ_MCP_API_KEY: 'other-agent-key' },
            codex: { agents: ['cinder-backend'] },
          },
        },
      },
    }), 'utf8');
    await getDb().run(`INSERT INTO agents (id, tenant_id, name, session_key, openclaw_agent_id, runtime_type, workspace_path)
       VALUES (4444, 1, 'Tooling PM', 'agent:tooling-pm:main', 'tooling-pm', 'openclaw', ?)`, storedWorkspace);
    await getDb().run(`INSERT INTO mcp_servers (id, tenant_id, name, slug, command, args) VALUES (30, 1, 'Agent HQ', 'agent-hq', 'node', '["server.js"]')`);
    await getDb().run(`INSERT INTO agent_mcp_assignments (agent_id, mcp_server_id) VALUES (4444, 30)`);
    const refreshOpenClawPluginRegistry = jest.fn(() => ({
      ok: true,
      command: 'openclaw',
      args: ['plugins', 'registry', '--refresh'],
      status: 0,
    }));

    const result = await syncAssignedMcpForAgent({
          db: getDb(),
          agentId: 4444,
          materializeOpenClawGlobalConfig: true,
          refreshOpenClawPluginRegistry,
        });
    const bundleConfig = readBundleConfig(openClawWorkspace);
    const openClawConfig = readConfigForAssertions(configPath);

    expect(result.ok).toBe(true);
    expect(result.workingDirectory).toBe(openClawWorkspace);
    expect(bundleConfig.mcpServers['agent-hq__agent-4444'].env.AGENT_HQ_MCP_API_KEY).toMatch(/^ahq_mcp_/);
    expect(fs.existsSync(path.join(storedWorkspace, '.openclaw', 'extensions', 'agent-hq-mcp', '.mcp.json'))).toBe(false);
    expect(openClawConfig.plugins.entries[openClawMcpBundleId(openClawWorkspace)]).toEqual({ enabled: true });
    expect(openClawConfig.mcp.servers['agent-hq__agent-4444']).toBeUndefined();
    expect(openClawConfig.mcp.servers['agent-hq__agent-94'].env.AGENT_HQ_MCP_API_KEY).toBe('other-agent-key');
    expect(refreshOpenClawPluginRegistry).toHaveBeenCalledTimes(1);
    expect(refreshOpenClawPluginRegistry).toHaveBeenCalledWith(expect.objectContaining({
      agentId: 4444,
      workingDirectory: openClawWorkspace,
      materializedCount: 1,
    }));
  });

  it('falls back to the session-key agent slug when openclaw_agent_id is not a configured OpenClaw agent', async () => {
    await createRegistryTables();
    const root = makeTempDir('agent-hq-openclaw-slug-fallback-');
    const openClawWorkspace = path.join(root, 'ws-lumen');
    fs.mkdirSync(openClawWorkspace, { recursive: true });
    const configPath = process.env.OPENCLAW_CONFIG_PATH!;
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, JSON.stringify({
      agents: {
        defaults: { workspace: path.join(root, 'ws-default') },
        list: [{ id: 'lumen-frontend', workspace: openClawWorkspace }],
      },
    }), 'utf8');
    await getDb().run(`INSERT INTO agents (id, tenant_id, name, session_key, openclaw_agent_id, runtime_type, workspace_path)
       VALUES (1, 1, 'Lumen', 'agent:pool-client:lumen-frontend:frontend-engineer:main', 'globex-frontend', 'openclaw', ?)`, openClawWorkspace);
    await getDb().run(`INSERT INTO mcp_servers (id, tenant_id, name, slug, command, args) VALUES (30, 1, 'Agent HQ', 'agent-hq', 'node', '["server.js"]')`);
    await getDb().run(`INSERT INTO agent_mcp_assignments (agent_id, mcp_server_id) VALUES (1, 30)`);

    const result = await syncAssignedMcpForAgent({
          db: getDb(),
          agentId: 1,
        });

    expect(result.ok).toBe(true);
    expect(result.workingDirectory).toBe(openClawWorkspace);
    expect(fs.existsSync(path.join(openClawWorkspace, '.openclaw', 'extensions', 'agent-hq-mcp', '.mcp.json'))).toBe(true);
  });

  it('fails closed instead of materializing an OpenClaw bundle into a workspace shared by another agent', async () => {
    await createRegistryTables();
    const sharedWorkspace = makeTempDir('agent-hq-openclaw-shared-');
    await getDb().run(`
      INSERT INTO agents (id, tenant_id, name, session_key, runtime_type, workspace_path)
      VALUES
        (1, 1, 'One', 'agent:one:main', 'openclaw', ?),
        (2, 1, 'Two', 'agent:two:main', 'openclaw', ?)
    `, sharedWorkspace, sharedWorkspace);
    await getDb().run(`INSERT INTO mcp_servers (id, tenant_id, name, slug, command, args) VALUES (30, 1, 'Agent HQ', 'agent-hq', 'node', '["server.js"]')`);
    await getDb().run(`INSERT INTO agent_mcp_assignments (agent_id, mcp_server_id) VALUES (1, 30)`);

    const result = await syncAssignedMcpForAgent({
          db: getDb(),
          agentId: 1,
        });

    expect(result.ok).toBe(false);
    expect(result.skipped).toBe('shared_workspace');
    expect(result.error).toContain('shared with agent(s) #2');
    expect(fs.existsSync(path.join(sharedWorkspace, '.mcp.json'))).toBe(false);
    expect(fs.existsSync(path.join(sharedWorkspace, '.openclaw', 'extensions', 'agent-hq-mcp', '.mcp.json'))).toBe(false);
  });
});
