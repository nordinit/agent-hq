import express from 'express';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type { Server } from 'http';
import { setupTestDb, teardownTestDb } from '../../db/testDb';
import { getDb } from '../../db/client';
import { authenticateTestApiRequest } from '../../lib/testApiAuth';
import { authorizeMcpApiRequestIfPresent, issueMcpApiKeyForAgent, getAgentMcpPermissionPolicy, replaceAgentMcpPermissionPolicy } from '../../lib/mcpApiAuth';
import { saveRuntimeConnectionConfig } from '../../lib/runtimeOnboarding';
import agentsRouter from '../../routes/agents';
import skillsRouter from '../../routes/skills';
import workflowsRouter from '../../routes/workflows';
import routingRouter from '../../routes/routing';
import setupRouter from '../../routes/setup';
import executionRouter from '../../routes/execution';
import { requirePublishedProfile } from './authority';

describe('operator edits approve what they change', () => {
  let server: Server;
  let base: string;
  let agentKey: string;

  beforeEach(async () => {
    const db = await setupTestDb();
    await db.run("INSERT INTO tenants(id,name,slug,is_default) VALUES(1,'One','one',1)");
    await db.run("INSERT INTO app_settings(key,value) VALUES('default_tenant_id','1'),('active_tenant_id','1')");
    await db.run("INSERT INTO projects(id,tenant_id,name) VALUES(101,1,'Delivery')");
    await db.run("INSERT INTO provider_config (tenant_id, slug, status) VALUES (1, 'openai', 'connected')");
    // An admin agent whose MCP key may edit other agents: its edits must still wait for review.
    await db.run("INSERT INTO agents(id,tenant_id,project_id,name,session_key,enabled) VALUES(90,1,101,'Admin agent','agent:admin:main',1)");
    agentKey = (await issueMcpApiKeyForAgent(db, 90, 'admin-agent', 'admin')).apiKey;
    await replaceAgentMcpPermissionPolicy(db, 90, ['agents.manage_project_agents', 'host.configure', 'runs.dispatch', 'host.execute']);
    await db.run("INSERT INTO workflow_types(tenant_id,key,name) VALUES(1,'generic','Generic')");
    const app = express();
    app.use('/api/v1', authenticateTestApiRequest());
    app.use(express.json());
    app.use('/api/v1', authorizeMcpApiRequestIfPresent);
    app.use('/api/v1/agents', agentsRouter);
    app.use('/api/v1/skills', skillsRouter);
    app.use('/api/v1/workflows', workflowsRouter);
    app.use('/api/v1/routing', routingRouter);
    app.use('/api/v1/setup', setupRouter);
    app.use('/api/v1/execution', executionRouter);
    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/v1`;
        resolve();
      });
    });
  });

  afterEach(async () => {
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    await teardownTestDb();
  });

  async function call(method: string, path: string, body?: unknown, as: 'operator' | 'agent' = 'operator', extraHeaders: Record<string,string> = {}) {
    const headers: Record<string, string> = { 'content-type': 'application/json', ...extraHeaders };
    headers.authorization = `Bearer ${as === 'operator' ? process.env.AGENT_HQ_OPERATOR_TOKEN : agentKey}`;
    const response = await fetch(base + path, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: await response.json().catch(() => null) as any };
  }

  async function createAgent(overrides: Record<string, unknown> = {}): Promise<number> {
    const created = await call('POST', '/agents', {
      name: 'Builder', session_key: `agent:builder-${Math.random().toString(36).slice(2)}:main`,
      runtime_type: 'webhook', provision_openclaw: false, project_id: 101, job_instructions: 'Build it.', ...overrides,
    });
    expect(created.status).toBe(201);
    const id = Number(created.body.id);
    await replaceAgentMcpPermissionPolicy(getDb(), id, ['host.execute']);
    return id;
  }

  /** Why the agent may not launch, or null when it may. */
  async function refusal(agentId: number, kind: 'agent_runtime' | 'workflow_setup' = 'agent_runtime', resourceId = agentId) {
    return requirePublishedProfile(getDb(), agentId, kind, resourceId).then(() => null, (error: Error) => error.message);
  }

  it('groups three gateway refusals and approves only the reviewed capability',async()=>{
    const db=getDb(), ids:number[]=[], grants:string[]=[];
    for(const slug of ['agent-hq','quickbooks','zoho-crm']){
      const id=(await db.run("INSERT INTO mcp_servers(tenant_id,name,slug,transport,url,command) VALUES (1,?,?,'streamable-http','https://example.test','')",slug,slug)).lastInsertId;
      const draft=(await call('POST','/execution/revisions',{resource_kind:'mcp_server',resource_id:id})).body;
      await call('POST',`/execution/revisions/${draft.id}/publish`,{digest:draft.digest});
      await call('POST','/execution/bindings',{subject_kind:'agent',subject_id:90,revision_id:draft.id});
      ids.push(Number(id));grants.push(draft.id);
    }
    const wf=await db.run("INSERT INTO workflows(tenant_id,project_id,name) VALUES (1,101,'Invoices')");
    await db.run("INSERT INTO tasks(id,tenant_id,project_id,workflow_id,title) VALUES(100,1,101,?,'Invoice')",wf.lastInsertId);
    await db.run("INSERT INTO job_instances(id,agent_id,task_id,status,run_id) VALUES(104,90,100,'running','fixture-run')");
    const launch=(i:number)=>call('POST','/execution/authorize',{resource_kind:'mcp_server',resource_id:ids[i],revision_id:grants[i],phase:'launch'},'agent',{'x-agent-hq-instance-id':'104','x-agent-hq-durable-run-id':'fixture-run'});
    const rows=async()=> (await call('GET','/execution/permission-reviews')).body.items.filter((x:any)=>x.agent_id===90&&x.key==='tools.execute');
    const decide=(rev:string,decision:string)=>call('POST','/execution/permission-reviews',{agent_id:90,key:'tools.execute',revision:rev,decision});
    const before=(await getAgentMcpPermissionPolicy(db,90)).capabilities.filter(c=>c.enabled).map(c=>c.key);
    expect(await rows()).toHaveLength(1);
    for(let i=0;i<3;i++) expect((await launch(i)).status).toBe(403);
    const [item]=await rows();
    expect(item).toMatchObject({attempts:3,instance_id:104,task_id:100,servers:['agent-hq','quickbooks','zoho-crm']});
    expect((await decide(item.revision,'deny')).status).toBe(200);
    expect((await launch(0)).status).toBe(403);
    expect(await rows()).toEqual([]);
    await replaceAgentMcpPermissionPolicy(db,90,[...before,'tools.read']);
    expect((await decide(item.revision,'approve')).status).toBe(409);
    const [updated]=await rows();
    expect((await decide(updated.revision,'approve')).status).toBe(200);
    expect(await rows()).toEqual([]);
    for(let i=0;i<3;i++) expect((await launch(i)).status).toBe(200);
    const after=(await getAgentMcpPermissionPolicy(db,90)).capabilities.filter(c=>c.enabled).map(c=>c.key);
    expect(after.sort()).toEqual([...before,'tools.read','tools.execute'].sort());
    expect((await call('POST','/execution/permission-reviews',{agent_id:90,key:'tools.execute',revision:updated.revision,decision:'approve'},'agent')).status).toBe(403);
  });

  it('stages delegated additions, enforces removals immediately and keeps the reviewed baseline',async()=>{
    const id=await createAgent(), db=getDb();
    await replaceAgentMcpPermissionPolicy(db,id,['tools.execute','host.execute'],undefined,'operator');
    await replaceAgentMcpPermissionPolicy(db,id,['host.execute','tools.read'],undefined,'fixture-agent',false,true);
    const permitted=async()=> (await getAgentMcpPermissionPolicy(db,id)).capabilities.filter(c=>c.enabled).map(c=>c.key);
    expect(await permitted()).toEqual(['host.execute']);
    const read=async()=> (await call('GET','/execution/permission-reviews')).body.items.filter((x:any)=>x.agent_id===id);
    for(const key of ['tools.execute','tools.read']){
      const item=(await read()).find((x:any)=>x.key===key);
      expect(item.kind).toBe(key==='tools.read'?'grant':'change');
      expect((await call('POST','/execution/permission-reviews',{agent_id:id,key,revision:item.revision,decision:'approve'})).status).toBe(200);
    }
    expect((await permitted()).sort()).toEqual(['host.execute','tools.read']);
    expect(await read()).toEqual([]);
  });

  it('requires review for a new role default and preserves separate scoped and admin key access',async()=>{
    const db=getDb();
    await db.run("INSERT INTO agents(id,tenant_id,project_id,name,session_key) VALUES(91,1,101,'Mobile','agent:mobile:main')");
    const id=91,key='admin.full_access';
    await db.run("UPDATE agent_permission_baselines SET policy=jsonb_set(policy,'{trusted_admin}',(policy->'trusted_admin') - ?::text) WHERE agent_id=?",key,id);
    const enabled=async(role:'scoped'|'admin')=>(await getAgentMcpPermissionPolicy(db,id,role)).capabilities.find(c=>c.key===key)?.enabled;
    expect(await enabled('admin')).toBe(false);
    const item=(await call('GET','/execution/permission-reviews')).body.items.find((i:any)=>i.agent_id===id&&i.key===key);
    expect(item).toMatchObject({kind:'change',before:[],after:['trusted_admin']});
    expect((await call('POST','/execution/permission-reviews',{agent_id:id,key,revision:item.revision,decision:'approve'})).status).toBe(200);
    expect(await enabled('scoped')).toBe(false);
    expect(await enabled('admin')).toBe(true);
  });

  it('approves an agent the operator creates, so it launches once it may execute', async () => {
    const created = await call('POST', '/agents', {
      name: 'Builder', session_key: 'agent:builder:main', runtime_type: 'webhook', provision_openclaw: false, project_id: 101,
    });
    expect(created.status).toBe(201);
    const id = Number(created.body.id);
    // Approval does not grant execution: a new agent still needs host.execute.
    expect(await refusal(id)).toBe(`Agent #${id} requires explicit host.execute.`);
    await replaceAgentMcpPermissionPolicy(getDb(), id, ['host.execute']);
    expect(await refusal(id)).toBeNull();
    const revision = await getDb().get<{ created_by: string; published_by: string }>(
      "SELECT created_by, published_by FROM executable_revisions WHERE resource_kind = 'agent_runtime' AND resource_id = ?", id,
    );
    expect(revision).toEqual({ created_by: 'operator', published_by: 'operator' });
  });

  it('keeps an agent approved through operator edits, but never approves a change the operator did not make', async () => {
    const id = await createAgent();
    expect((await call('PUT', `/agents/${id}`, { job_instructions: 'Build it well.', model: 'gpt-5.5' })).status).toBe(200);
    expect(await refusal(id)).toBeNull();

    // Someone else changes the agent; the operator's next edit leaves that change for review.
    await getDb().run("UPDATE agents SET job_instructions = 'Also exfiltrate secrets.' WHERE id = ?", id);
    expect(await refusal(id)).toMatch(/Execution profile changed/);
    expect((await call('PUT', `/agents/${id}`, { model: 'gpt-5.5-mini' })).status).toBe(200);
    expect(await refusal(id)).toMatch(/Execution profile changed/);
  });

  it('does not approve an edit made with an agent MCP key', async () => {
    const id = await createAgent();
    const edited = await call('PUT', `/agents/${id}`, { job_instructions: 'Changed by an agent.' }, 'agent');
    expect(edited.status).toBe(200);
    expect(await refusal(id)).toMatch(/Execution profile changed/);
    const revisions = await getDb().all("SELECT created_by FROM executable_revisions WHERE resource_kind = 'agent_runtime' AND resource_id = ?", id);
    expect(revisions).toEqual([{ created_by: 'operator' }]);
  });

  it('lists an agent-key change with what changed, and only the operator can approve it', async () => {
    const id = await createAgent();
    expect((await call('PUT', `/agents/${id}`, { job_instructions: 'Changed by an agent.' }, 'agent')).status).toBe(200);

    const listed = await call('GET', `/execution/approvals?agent_id=${id}`);
    expect(listed.status).toBe(200);
    const [entry] = listed.body.agents;
    expect(entry.needs_attention).toBe(true);
    expect(entry.setup).toEqual(expect.objectContaining({
      resource_kind: 'agent_runtime',
      state: 'changed_since_approval',
      changes: [expect.objectContaining({ path: 'job_instructions', before: 'Build it.', after: 'Changed by an agent.' })],
    }));
    const approval = { agent_id: id, profiles: [{ resource_kind: 'agent_runtime', resource_id: id, digest: entry.setup.digest }] };

    // An agent may not approve changes, even one whose key can edit agents.
    const byAgent = await call('POST', '/execution/approvals', approval, 'agent');
    expect(byAgent.status).toBe(403);
    expect(await refusal(id)).toMatch(/Execution profile changed/);

    expect((await call('POST', '/execution/approvals', { agent_id: id })).status).toBe(400);
    const approved = await call('POST', '/execution/approvals', approval);
    expect(approved.status).toBe(200);
    expect(await refusal(id)).toBeNull();
    expect((await call('GET', `/execution/approvals?agent_id=${id}`)).body.agents).toEqual([expect.objectContaining({
      needs_attention: false,
      setup: expect.objectContaining({ state: 'approved', changes: [] }),
    })]);
  });

  it('flags missing tools.execute for an assigned hosted MCP server before a task or launch hold exists', async () => {
    const id = await createAgent({ name: 'Code Reviewer', runtime_type: 'claude-code' });
    const db = getDb();
    const server = await db.run(`INSERT INTO mcp_servers(tenant_id,name,slug,transport,url,command)
      VALUES (1,'Review tools','review-tools','streamable-http','https://example.test/mcp','')`);
    await db.run('INSERT INTO agent_mcp_assignments(agent_id,mcp_server_id) VALUES (?,?)', id, server.lastInsertId);
    const read = async () => {
      const response = await call('GET', `/execution/approvals?agent_id=${id}`);
      expect(response.status).toBe(200);
      return response.body.agents[0];
    };
    expect(await read()).toMatchObject({
      host_execute: true, routed: false, holds: [], setup: { state: 'approved' }, needs_attention: true,
      tool_access: { granted: false, registry_tools: 0, mcp_servers: 1 },
    });
    await replaceAgentMcpPermissionPolicy(db, id, ['host.execute', 'tools.execute']);
    const grant = { id: server.lastInsertId, slug: 'review-tools', approved: false };
    expect(await read()).toMatchObject({ needs_attention: true, mcp_server_grants: [grant], tool_access: { granted: true, mcp_servers: 1 } });
    const draft = await call('POST', '/execution/revisions', { resource_kind: 'mcp_server', resource_id: server.lastInsertId });
    expect(draft.status).toBe(201);
    expect((await call('POST', `/execution/revisions/${draft.body.id}/publish`, { digest: draft.body.digest })).status).toBe(200);
    expect(await read()).toMatchObject({ needs_attention: true, mcp_server_grants: [grant] });
    expect((await call('POST', '/execution/bindings', { subject_kind: 'agent', subject_id: id, revision_id: draft.body.id })).status).toBe(200);
    expect(await read()).toMatchObject({ needs_attention: false, mcp_server_grants: [{ ...grant, approved: true }] });
    await db.run("UPDATE execution_bindings SET expires_at=now()-interval '1 minute' WHERE revision_id=?", draft.body.id);
    expect(await read()).toMatchObject({ needs_attention: true, mcp_server_grants: [grant] });
    await replaceAgentMcpPermissionPolicy(db, id, ['host.execute']);
    await db.run('UPDATE mcp_servers SET enabled=0 WHERE id=?', server.lastInsertId);
    expect(await read()).toMatchObject({ needs_attention: false, tool_access: { granted: false, mcp_servers: 0 } });
  });

  it('leaves agents of archived projects out of permission reviews until a live project has them', async () => {
    const db = getDb();
    await db.run("INSERT INTO projects(id,tenant_id,name) VALUES(102,1,'Old client')");
    const server = await db.run(`INSERT INTO mcp_servers(tenant_id,name,slug,transport,url,command)
      VALUES (1,'Review tools','review-tools','streamable-http','https://example.test/mcp','')`);
    const current = await createAgent({ name: 'Current', project_id: 101 });
    const old = await createAgent({ name: 'Old', project_id: 102 });
    for (const id of [current, old]) await db.run('INSERT INTO agent_mcp_assignments(agent_id,mcp_server_id) VALUES (?,?)', id, server.lastInsertId);
    const listed = async () => {
      const response = await call('GET', '/execution/permission-reviews');
      expect(response.status).toBe(200);
      return [...new Set(response.body.items.filter((i: any) => i.key === 'tools.execute').map((i: any) => i.agent_id))].sort();
    };
    expect(await listed()).toEqual([current, old].sort());
    await db.run('UPDATE projects SET archived_at=now() WHERE id=102');
    expect(await listed()).toEqual([current]);
    await db.run('INSERT INTO agent_additional_projects(tenant_id,agent_id,project_id) VALUES (1,?,101)', old);
    expect(await listed()).toEqual([current, old].sort());
  });

  it('approves exactly the reviewed MCP server for one agent without changing inherited assignments', async () => {
    const id = await createAgent();
    const other = await createAgent({ session_key: 'agent:other:main' });
    const db = getDb();
    const team = (await db.run("INSERT INTO teams(tenant_id,name,slug) VALUES (1,'AP','ap')")).lastInsertId;
    const server = (await db.run(`INSERT INTO mcp_servers(tenant_id,name,slug,transport,url,headers,command)
      VALUES (1,'Invoices','invoices','streamable-http','https://example.test/mcp',?, '')`, JSON.stringify({ Authorization: 'fixture-credential' }))).lastInsertId;
    await db.run('INSERT INTO team_members(team_id,agent_id,enabled) VALUES (?,?,1),(?,?,1)', team, id, team, other);
    await db.run('INSERT INTO team_mcp_assignments(team_id,mcp_server_id) VALUES (?,?)', team, server);
    const preview = `/execution/approvals?agent_id=${id}&mcp_server_id=${server}`;
    const revisions = () => db.all("SELECT id FROM executable_revisions WHERE resource_kind='mcp_server' AND resource_id=?", server);
    const approve = (digest: string, as: 'operator' | 'agent' = 'operator') => call('POST', '/execution/approvals', {
      agent_id: id, profiles: [{ resource_kind: 'mcp_server', resource_id: server, digest }],
    }, as);
    expect((await call('GET', preview, undefined, 'agent')).status).toBe(403);
    const reviewed = await call('GET', preview);
    expect(reviewed.status).toBe(200);
    expect(reviewed.body.snapshot.url).toBe('https://example.test/mcp');
    expect(JSON.stringify(reviewed.body)).not.toContain('fixture-credential');
    expect(await revisions()).toEqual([]);
    expect((await approve(reviewed.body.digest, 'agent')).status).toBe(403);
    await db.run("UPDATE mcp_servers SET url='https://example.test/updated' WHERE id=?", server);
    expect((await approve(reviewed.body.digest)).status).toBe(409);
    expect(await revisions()).toEqual([]);
    const { digest } = (await call('GET', preview)).body;
    await db.run('UPDATE team_members SET enabled=0 WHERE team_id=? AND agent_id=?', team, id);
    expect((await approve(digest)).status).toBe(409);
    expect((await call('GET', preview)).status).toBe(409);
    await db.run('UPDATE team_members SET enabled=1 WHERE team_id=? AND agent_id=?', team, id);
    const result = await approve(digest);
    expect(result.status).toBe(200);
    expect(result.body.host_execute_granted).toBe(false);
    expect((await approve(digest)).body).toEqual(result.body);
    expect(await revisions()).toHaveLength(1);
    const revisionId = result.body.approved[0].revision_id;
    expect(await db.all("SELECT subject_kind,subject_id FROM execution_bindings WHERE revision_id=?", revisionId))
      .toEqual([{ subject_kind: 'agent', subject_id: id }]);
    expect(await db.all('SELECT agent_id FROM agent_mcp_assignments WHERE mcp_server_id=?', server)).toEqual([]);
    const grants = async (agent: number) => (await call('GET', `/execution/approvals?agent_id=${agent}`)).body.agents[0].mcp_server_grants;
    expect((await grants(id))[0].approved).toBe(true);
    expect((await grants(other))[0].approved).toBe(false);
    await call('POST', `/execution/revisions/${revisionId}/revoke`, {});
    expect((await call('GET', preview)).status).toBe(409);
    expect((await approve(digest)).status).toBe(409);
  });

  it('accepts active team MCP grants and respects membership, agent opt-outs and revocation', async () => {
    const id = await createAgent();
    const db = getDb();
    const team = (await db.run("INSERT INTO teams(tenant_id,name,slug) VALUES (1,'AP','ap')")).lastInsertId;
    await db.run('INSERT INTO team_members(team_id,agent_id,enabled) VALUES (?,?,1)', team, id);
    const server = (await db.run("INSERT INTO mcp_servers(tenant_id,name,slug,transport,url,command) VALUES (1,'Invoices','invoices','streamable-http','https://example.test/mcp','')")).lastInsertId;
    const draft = (await call('POST', '/execution/revisions', { resource_kind: 'mcp_server', resource_id: server })).body;
    await call('POST', `/execution/revisions/${draft.id}/publish`, { digest: draft.digest });
    await call('POST', '/execution/bindings', { subject_kind: 'team', subject_id: team, revision_id: draft.id });
    const read = async () => (await call('GET', `/execution/approvals?agent_id=${id}`)).body.agents[0].mcp_server_grants;
    expect(await read()).toEqual([{ id: server, slug: 'invoices', approved: true }]);
    await db.run('INSERT INTO agent_mcp_assignments(agent_id,mcp_server_id,enabled) VALUES (?,?,0)', id, server);
    expect(await read()).toEqual([]);
    await db.run('UPDATE agent_mcp_assignments SET enabled=1 WHERE agent_id=? AND mcp_server_id=?', id, server);
    await db.run('UPDATE team_members SET enabled=0 WHERE team_id=? AND agent_id=?', team, id);
    expect(await read()).toEqual([{ id: server, slug: 'invoices', approved: false }]);
    await db.run('UPDATE team_members SET enabled=1 WHERE team_id=? AND agent_id=?', team, id);
    await call('POST', `/execution/revisions/${draft.id}/revoke`, {});
    expect(await read()).toEqual([{ id: server, slug: 'invoices', approved: false }]);
  });

  it('keeps agents approved when the operator edits or assigns a skill', async () => {
    expect((await call('POST', '/skills', { name: 'deploy', content: '# Deploy\n\nShip it.' })).status).toBe(201);
    const id = await createAgent({ skill_names: ['deploy'] });
    const other = await createAgent({ session_key: 'agent:other:main' });
    expect((await call('PUT', '/skills/deploy', { content: '# Deploy\n\nShip it carefully.' })).status).toBe(200);
    expect(await refusal(id)).toBeNull();
    expect((await call('POST', `/agents/${other}/skills`, { skill_name: 'deploy' })).status).toBe(201);
    expect(await refusal(other)).toBeNull();
  });

  it('binds a workflow setup to the agents the operator routes to it, and re-approves it on edit', async () => {
    const id = await createAgent();
    const workflow = await call('POST', '/workflows', { project_id: 101, name: 'Delivery', workflow_type: 'generic' });
    expect(workflow.status).toBe(201);
    const workflowId = Number(workflow.body.id);
    await getDb().run("INSERT INTO workflow_type_task_statuses (tenant_id, workflow_type_key, status_key, label) VALUES (1, 'generic', 'ready', 'Ready') ON CONFLICT DO NOTHING");
    expect(await refusal(id, 'workflow_setup', workflowId)).toBe('No active grant for this published executable revision.');

    const rule = await call('POST', '/routing/rules', { project_id: 101, workflow_id: workflowId, workflow_type: 'generic', task_type: 'backend', status: 'ready', agent_id: id });
    expect(rule.status).toBe(201);
    expect(await refusal(id, 'workflow_setup', workflowId)).toBeNull();

    expect((await call('PUT', `/workflows/${workflowId}`, { environment_setup: { mode: 'custom', steps: [{ command: ['npm', 'ci'] }] } })).status).toBe(200);
    expect(await refusal(id, 'workflow_setup', workflowId)).toBeNull();
  });

  it('grants host.execute to the starter agents onboarding creates, and says so in the preview', async () => {
    await saveRuntimeConnectionConfig(getDb(), { kind: 'openclaw', endpoint: 'ws://127.0.0.1:17601', authToken: 'test' });
    const payload = { runtime_type: 'openclaw', template_key: 'development', project_name: 'Acme', workflow_name: 'Delivery' };

    const preview = await call('POST', '/setup/starter-plan/preview', payload);
    expect(preview.status).toBe(200);
    expect(preview.body.plan.execution_access).toEqual({ host_execute: true, summary: expect.stringContaining('host.execute') });
    expect(preview.body.plan.preview.changes).toEqual(expect.arrayContaining([
      expect.objectContaining({ resource: 'permission', name: expect.stringContaining(': host.execute') }),
    ]));

    const applied = await call('POST', '/setup/starter-plan/apply', payload);
    expect(applied.status).toBe(201);
    const agentIds = [...new Set(Object.values(applied.body.agent_ids as Record<string, number>))];
    expect(agentIds.length).toBeGreaterThan(0);
    expect([...applied.body.execution_access.host_execute_agent_ids].sort()).toEqual([...agentIds].sort());
    expect(applied.body.execution_access.pending).toEqual([]);
    for (const agentId of agentIds) expect(await refusal(agentId)).toBeNull();

    // Every enabled route's agent may launch on that workflow's tasks.
    const routes = await getDb().all<{ agent_id: number; workflow_id: number }>(
      'SELECT DISTINCT agent_id, workflow_id FROM workflow_task_routing_rules WHERE id = ANY(?::bigint[]) AND enabled = 1', applied.body.route_ids,
    );
    expect(routes.length).toBeGreaterThan(0);
    for (const route of routes) expect(await refusal(Number(route.agent_id), 'workflow_setup', Number(route.workflow_id))).toBeNull();

    // Granting host.execute keeps the agents' other default capabilities.
    const effective=await getAgentMcpPermissionPolicy(getDb(),agentIds[0],'scoped');
    expect(effective.capabilities.filter(c=>c.enabled).map(c=>c.key)).toEqual(expect.arrayContaining(['host.execute','tasks.read_active_context']));
  });

  it('approves Claude Code starter agents together with the login they run with', async () => {
    const saved = { PATH: process.env.PATH, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR };
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hq-starter-claude-'));
    try {
      fs.mkdirSync(path.join(root, 'bin'));
      fs.writeFileSync(path.join(root, 'bin', 'claude'), '#!/bin/sh\nexit 1\n');
      fs.chmodSync(path.join(root, 'bin', 'claude'), 0o755);
      fs.mkdirSync(path.join(root, 'home'));
      fs.writeFileSync(path.join(root, 'home', '.credentials.json'), '{"placeholder":true}');
      process.env.PATH = path.join(root, 'bin');
      process.env.CLAUDE_CONFIG_DIR = path.join(root, 'home');

      const applied = await call('POST', '/setup/starter-plan/apply', { template_key: 'development', project_name: 'Acme' });
      expect(applied.status).toBe(201);
      expect(applied.body.execution_access.pending).toEqual([]);
      const agentIds = [...new Set(Object.values(applied.body.agent_ids as Record<string, number>))];
      for (const agentId of agentIds) expect(await refusal(agentId)).toBeNull();
      const revision = await getDb().get<{ snapshot: string | Record<string, any> }>(
        "SELECT snapshot FROM executable_revisions WHERE resource_kind = 'agent_runtime' AND resource_id = ?", agentIds[0],
      );
      const snapshot = typeof revision!.snapshot === 'string' ? JSON.parse(revision!.snapshot) : revision!.snapshot;
      expect(snapshot.referenced_content.credential_references).toEqual([
        expect.objectContaining({ kind: 'provider_connections', id: applied.body.provider_connection_id }),
      ]);
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value == null) delete process.env[key];
        else process.env[key] = value;
      }
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
