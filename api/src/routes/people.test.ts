import express from 'express';
import type { Server } from 'node:http';
import { setupTestDb, teardownTestDb } from '../db/testDb';
import type { Db } from '../db/adapter/types';
import { authenticateTestApiRequest, operatorFetch } from '../lib/testApiAuth';
import {
  authorizeMcpApiRequestIfPresent,
  issueMcpApiKeyForAgent,
  replaceAgentMcpPermissionPolicy,
} from '../lib/mcpApiAuth';
import agentsRouter from './agents';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import artifactsRouter from './artifacts';
import chatRouter from './chat';
import projectFilesRouter from './project-files';
import projectsRouter from './projects';
import teamsRouter from './teams';
import tasksRouter from './tasks';
import workflowFilesRouter from './workflow-files';
import manifest from '../domains/access/operations.generated.json';
import { peopleRouter, publicAccountRouter } from './people';
import { AgentHqApiClient } from '../mcp/apiClient';
import { registerPeopleTools } from '../mcp/domains/people';
import type { McpToolHandler } from '../mcp/registrar';

let server: Server, db: Db, base: string;
beforeEach(async () => {
  db = await setupTestDb();
  await db.exec(`INSERT INTO tenants(id,name,slug,is_default) VALUES(1,'Agency','agency',1),(2,'Elsewhere','elsewhere',0);
    INSERT INTO app_settings(key,value) VALUES('default_tenant_id','1'),('active_tenant_id','1');
    INSERT INTO projects(id,tenant_id,name) VALUES(1,1,'Agency'),(2,1,'Market'),(3,2,'Private');
    INSERT INTO workflows(id,tenant_id,project_id,name) VALUES(11,1,1,'Sales'),(12,1,1,'Intake'),(13,2,3,'Private');
    INSERT INTO tasks(id,tenant_id,project_id,workflow_id,title) VALUES(21,1,1,11,'Sales task'),(22,1,1,12,'Intake task'),(23,2,3,13,'Private task');
    INSERT INTO agents(id,tenant_id,project_id,name,session_key) VALUES(31,1,1,'Test client','people-client')`);
  const app = express();
  app.use(express.json());
  app.use('/api/v1/account', publicAccountRouter);
  app.use('/api/v1', authenticateTestApiRequest());
  app.use('/api/v1', authorizeMcpApiRequestIfPresent);
  app.use('/api/v1/people', peopleRouter);
  app.use('/api/v1/projects/:id/files', projectFilesRouter);
  app.use('/api/v1/projects/:projectId/workflows/:workflowId/files', workflowFilesRouter);
  app.use('/api/v1/projects', projectsRouter);
  app.use('/api/v1/artifacts', artifactsRouter);
  app.use('/api/v1/chat', chatRouter);
  app.use('/api/v1/agents', agentsRouter);
  app.use('/api/v1/teams', teamsRouter);
  app.use('/api/v1/tasks', tasksRouter);
  server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  base = 'http://127.0.0.1:' + (server.address() as { port: number }).port;
});
afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await teardownTestDb();
});
async function api(path: string, method = 'GET', body?: object, token?: string) {
  const res = await operatorFetch(base + '/api/v1/' + path, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return {
    status: res.status,
    body: (await res.json()) as {
      id: number;
      invitation: string;
      token: string;
      workflows: { id: number }[];
      tasks: {id:number}[];
      dashboards: {id:string;editable:boolean}[];
      total:number;
    },
  };
}
async function account(name: string, owner = false) {
  const email = name + '@example.org',
    password = 'test-password-long-enough';
  const created = await api('people/users', 'POST', { email, name, owner });
  expect(created.status).toBe(200);
  const login = await api('account/login', 'POST', { email, password, invitation: created.body.invitation });
  expect(login.status).toBe(200);
  expect(
    (await api('account/login', 'POST', { email, password, invitation: created.body.invitation })).status,
  ).toBe(401);
  return { token: login.body.token, id: created.body.id };
}
it('isolates workflow-only readers and enforces live role edits, revocation, authorship and ownership', async () => {
  const jamie = await account('Jamie'),
    owner = await account('Owner', true);
  const created = await api(
    'people/roles',
    'POST',
    { name: 'Reviewer', permissions: ['tasks.note'] },
    owner.token,
  );
  const role_id = created.body.id;
  expect(created.status).toBe(200);
  expect(
    (await api('people/assignments', 'POST', { role_id, person_id: jamie.id, workflow_id: 13 }, owner.token))
      .status,
  ).toBe(404);
  expect(
    (await api('people/assignments', 'POST', { role_id, person_id: jamie.id, workflow_id: 11 }, owner.token))
      .status,
  ).toBe(200);
  const work = await api('people/work', 'GET', undefined, jamie.token);
  expect(work.body.workflows.map((w: { id: number }) => w.id)).toEqual([11]);
  const overview = await api('people/work?overview=true', 'GET', undefined, jamie.token);
  expect(overview.body.workflows).toEqual([
    expect.objectContaining({id:11,project_name:'Agency',task_count:1}),
  ]);
  expect((await api('people/work/12', 'GET', undefined, jamie.token)).status).toBe(403);
  expect((await api('people/files/projects/1', 'GET', undefined, jamie.token)).status).toBe(403);
  expect((await api('agents', 'GET', undefined, jamie.token)).status).toBe(403);
  expect(
    (
      await api(
        'people/work/11/action',
        'POST',
        { action: 'tasks.note', task_id: 22, content: 'wrong task' },
        jamie.token,
      )
    ).status,
  ).toBe(404);
  expect(
    (
      await api(
        'people/work/11/action',
        'POST',
        { action: 'tasks.note', task_id: 21, author: 'operator', content: 'checked' },
        jamie.token,
      )
    ).status,
  ).toBe(200);
  expect(await db.value('SELECT author FROM task_notes WHERE task_id=21')).toBe('user:' + jamie.id);
  expect((await api('people/work/11?task_id=21', 'GET', undefined, jamie.token)).body).toMatchObject({
    notes: [{ author: 'user:' + jamie.id, author_display_name: 'Jamie', content: 'checked' }],
  });
  expect(
    (
      await api(
        'people/roles/' + role_id,
        'PUT',
        { revision: 1, name: 'Reviewer', permissions: ['work.read'] },
        owner.token,
      )
    ).status,
  ).toBe(200);
  expect(
    (
      await api(
        'people/work/11/action',
        'POST',
        { action: 'tasks.note', task_id: 21, content: 'removed' },
        jamie.token,
      )
    ).status,
  ).toBe(403);
  expect((await api('people/users/' + owner.id, 'PUT', { operation: 'disable' }, owner.token)).status).toBe(
    409,
  );
  expect((await api('people/users/' + jamie.id, 'DELETE', undefined, owner.token)).status).toBe(200);
  expect((await api('people/me', 'GET', undefined, jamie.token)).status).toBe(401);
});
it('runs user CRUD through the registered MCP handlers, checks explicit grants and redacts account secrets', async () => {
  const key = (await issueMcpApiKeyForAgent(db, 31)).apiKey;
  const handlers = new Map<string, McpToolHandler>();
  registerPeopleTools({
    api: new AgentHqApiClient(base, key, null),
    registerResource: () => {},
    registerTool: ([name], _description, _schema, handler) => {
      handlers.set(name, handler);
    },
    wrap: (fn) => async () => ({ content: [{ type: 'text', text: JSON.stringify(await fn()) }] }),
  });
  async function tool(name: string, args: object = {}) {
    return JSON.parse((await handlers.get('agent_hq_' + name)!(args)).content[0].text);
  }
  await replaceAgentMcpPermissionPolicy(db, 31, ['admin.full_access']);
  await expect(tool('list_users')).rejects.toThrow();
  await replaceAgentMcpPermissionPolicy(db, 31, ['people.read', 'people.manage', 'people.roles_manage']);
  const user = await tool('create_user', { email: 'mobile@example.org', name: 'Mobile user' });
  expect(Object.keys(user).sort()).toEqual(['id', 'pending']);
  expect(await tool('get_user', { id: user.id })).toEqual({
    id: user.id,
    name: 'Mobile user',
    email: 'mobile@example.org',
    owner: false,
    tenant_operator: false,
    disabled: false,
    pending: true,
  });
  await tool('update_user', { id: user.id, operation: 'rename', name: 'Jamie' });
  expect(await tool('list_users')).toEqual([expect.objectContaining({ id: user.id, name: 'Jamie' })]);
  const role = await tool('create_people_role', { name: 'Intake', permissions: ['tasks.note'] });
  await tool('assign_people_role', { role_id: role.id, person_id: user.id, project_id: 1 });
  const grants = await tool('list_people_assignments');
  expect(grants).toHaveLength(1);
  await tool('remove_people_assignment', { id: grants[0].id });
  await tool('delete_people_role', { id: role.id });
  await tool('delete_user', { id: user.id });
  expect(await tool('list_users')).toEqual([]);
  expect(await db.value("SELECT count(*) FROM people_audit WHERE actor='operator'")).toBe(0);
});

it('inherits project grants, limits delegation to that project and revokes sessions on recovery', async () => {
  const lead = await account('Lead'),
    member = await account('Member');
  const created = await api('people/roles', 'POST', {
    name: 'Project reviewer',
    permissions: ['files.read'],
  });
  const grant = { role_id: created.body.id, person_id: lead.id, project_id: 1, delegable: true };
  expect((await api('people/assignments', 'POST', grant)).status).toBe(200);
  expect((await api('people/assignments', 'POST', grant)).status).toBe(409);
  const work = await api('people/work', 'GET', undefined, lead.token);
  expect(work.body.workflows.map((w) => w.id).sort()).toEqual([11, 12]);
  expect((await api('people/files/projects/1', 'GET', undefined, lead.token)).status).toBe(200);
  expect((await api('people/files/projects/2', 'GET', undefined, lead.token)).status).toBe(403);
  const assignment = { role_id: grant.role_id, person_id: member.id };
  for (const extra of [{}, { project_id: 2 }, { workflow_id: 11, delegable: true }]) {
    expect((await api('people/assignments', 'POST', { ...assignment, ...extra }, lead.token)).status).toBe(
      403,
    );
  }
  expect(
    (await api('people/assignments', 'POST', { ...assignment, workflow_id: 12 }, lead.token)).status,
  ).toBe(200);
  expect((await api('people/files/workflows/1/12', 'GET', undefined, member.token)).status).toBe(200);
  expect((await api('people/files/projects/1', 'GET', undefined, member.token)).status).toBe(403);
  expect(
    (
      await api(
        'people/users',
        'POST',
        { name: 'Higher', email: 'higher@example.org', owner: true },
        lead.token,
      )
    ).status,
  ).toBe(403);
  const path = 'people/users/' + member.id;
  const reset = await api(path, 'PUT', { operation: 'reset' });
  expect((await api('people/me', 'GET', undefined, member.token)).status).toBe(401);
  const email = 'member@example.org',
    password = 'new-example-password';
  expect((await api('account/login', 'POST', { email, password: 'test-password-long-enough' })).status).toBe(
    401,
  );
  expect(
    (await api('account/login', 'POST', { email, password, invitation: reset.body.invitation })).status,
  ).toBe(200);
  const session = await api('account/login', 'POST', { email, password });
  expect(session.status).toBe(200);
  expect((await api('people/logout', 'POST', {}, session.body.token)).status).toBe(200);
  expect((await api('people/me', 'GET', undefined, session.body.token)).status).toBe(401);
});

it('allows a customized account administrator to manage ordinary users and protects owners and other administrators', async () => {
  const owner = await account('WorkspaceOwner', true),
    admin = await account('AccountAdmin'),
    member = await account('Ordinary');
  const role = await api('people/roles', 'POST', { name: 'Account support', permissions: ['people.manage'] });
  const grant = { person_id: admin.id, role_id: role.body.id };
  expect((await api('people/assignments', 'POST', { ...grant, workflow_id: 11 })).status).toBe(400);
  expect((await api('people/assignments', 'POST', grant)).status).toBe(200);
  const path = 'people/users/' + member.id;
  expect((await api(path, 'PUT', { operation: 'rename', name: 'New name' }, admin.token)).status).toBe(200);
  expect((await api(path, 'PUT', { operation: 'make_owner' }, admin.token)).status).toBe(403);
  expect((await api(path, 'PUT', { operation: 'reset' }, admin.token)).status).toBe(403);
  expect((await api('people/users/' + owner.id, 'PUT', { operation: 'disable' }, admin.token)).status).toBe(
    403,
  );
  expect((await api('people/users/' + admin.id, 'DELETE', undefined, admin.token)).status).toBe(409);
  expect((await api(path, 'DELETE', undefined, admin.token)).status).toBe(200);
});

it('scopes assignment, viewer-relative filters and shared dashboards to each named account', async () => {
  const jamie = await account('Jamie'),
    lee = await account('Lee');
  const role = await api('people/roles', 'POST', { name: 'Stage reviewer', permissions: ['tasks.edit'] });
  for (const person of [jamie, lee]) {
    expect(
      (
        await api('people/assignments', 'POST', {
          person_id: person.id,
          role_id: role.body.id,
          workflow_id: 11,
        })
      ).status,
    ).toBe(200);
  }
  const assign = (id: number, token?: string) =>
    api('people/tasks/' + id + '/assignee', 'PUT', { assignee: 'person:' + jamie.id }, token);
  expect((await assign(21, jamie.token)).status).toBe(403);
  expect((await assign(22)).status).toBe(400);
  expect((await assign(21)).status).toBe(200);
  const list = (filter: string, token: string) =>
    api('people/tasks?limit=1&assignee=' + filter, 'GET', undefined, token);
  expect((await list('me', jamie.token)).body).toMatchObject({ total: 1, tasks: [{ id: 21 }] });
  expect((await list('me&person_id=' + jamie.id, lee.token)).body).toMatchObject({ total: 0, tasks: [] });
  expect((await list('person:' + jamie.id, lee.token)).body.total).toBe(1);
  expect((await list('agent:' + jamie.id, lee.token)).body.total).toBe(0);
  expect((await list('unassigned', jamie.token)).body.total).toBe(0);
  await db.run(
    "INSERT INTO workflow_types(tenant_id,key,name) SELECT tenant_id,workflow_type,'Review workflow' FROM workflows WHERE id=11 ON CONFLICT DO NOTHING",
  );
  const definition = {
    version: 1,
    scope: { workflow_id: 11, project_id: 1 },
    share_with_people: true,
    metrics: [],
    timezone: 'UTC',
    appearance: { width: 'wide', density: 'comfortable' },
    sections: [
      {
        id: 's',
        title: 'Work',
        columns: [
          {
            id: 'c',
            width: 12,
            blocks: [{ id: 'b', type: 'task_list', statuses: [], assignee: 'me', limit: 10 }],
          },
        ],
      },
    ],
  };
  const saved = await api('people/dashboards', 'POST', { name: 'Assigned to me', definition }, jamie.token);
  expect(saved.status).toBe(200);
  expect((await api('people/dashboards', 'GET', undefined, lee.token)).body.dashboards).toEqual([
    expect.objectContaining({ id: saved.body.id, editable: false }),
  ]);
  expect(
    (await api('people/dashboards/' + saved.body.id, 'PUT', { name: 'Rename', definition }, lee.token))
      .status,
  ).toBe(403);
  await db.run('DELETE FROM person_role_assignments WHERE person_id=?', lee.id);
  expect((await list('person:' + jamie.id, lee.token)).body.total).toBe(0);
  expect((await api('people/dashboards', 'GET', undefined, lee.token)).body.dashboards).toEqual([]);
  await db.run(`INSERT INTO workflow_type_task_statuses(tenant_id,workflow_type_key,status_key,label,terminal)
    SELECT 1,workflow_type,'done','Done',1 FROM workflows WHERE id=11`);
  await db.run(`INSERT INTO workflow_task_transitions(tenant_id,project_id,workflow_id,workflow_type,from_status,outcome,to_status)
    SELECT 1,1,11,w.workflow_type,t.status,'reviewed','done' FROM workflows w JOIN tasks t ON t.workflow_id=w.id WHERE t.id=21`);
  const decision = {
    action: 'tasks.outcome',
    task_id: 21,
    outcome: 'reviewed',
    summary: 'Ready for the next stage',
  };
  expect(await api('people/work/11/action', 'POST', decision, jamie.token)).toMatchObject({
    status: 200,
    body: expect.not.objectContaining({ error: expect.anything() }),
  });
  expect(await db.value('SELECT status FROM tasks WHERE id=21')).toBe('done');
  expect((await list('me', jamie.token)).body.total).toBe(0);
});

it('shows the operator and named people in the UI while keeping stable authors for agents', async () => {
  const person = await account('Sam');
  await api('people/users/' + person.id, 'PUT', { operation: 'make_operator' });
  const path = 'tasks/21/notes';
  const author = 'user:' + person.id;
  expect(await api(path, 'POST', { content: 'First', author })).toMatchObject({
    status: 201, body: { author: 'operator', author_display_name: 'Operator' },
  });
  expect(await api(path, 'POST', { content: 'Second', author: 'operator' }, person.token)).toMatchObject({
    status: 201, body: { author, author_display_name: 'Sam' },
  });
  await db.run("UPDATE people SET name='Sam Lee' WHERE id=?", person.id);
  expect((await api(path + '?limit=2')).body).toMatchObject({
    items: [{ author: 'operator', author_display_name: 'Operator' }, { author, author_display_name: 'Sam Lee' }],
  });
  const key = await issueMcpApiKeyForAgent(db, 31);
  await replaceAgentMcpPermissionPolicy(db, 31, ['tasks.read_project_context']);
  const agent = await api(path, 'GET', undefined, key.apiKey);
  expect(agent.status).toBe(200);
  expect(agent.body).toMatchObject([{ author: 'operator' }, { author }]);
  expect(JSON.stringify(agent.body)).not.toContain('Sam Lee');
});

it('confines named operators to their assigned tenant across role changes and console operations', async () => {
  const operator = await account('Manager'), owner = await account('WorkspaceOwner', true);
  const path = 'people/users/' + operator.id;
  expect((await api(path, 'PUT', { operation:'make_operator' }, owner.token)).status).toBe(403);
  expect((await api(path, 'PUT', { operation:'make_operator' })).status).toBe(200);
  expect((await api(path, 'PUT', { operation:'reset' }, owner.token)).status).toBe(403);
  expect((await api('people/users','POST',{name:'Another',email:'another@example.org',tenant_operator:true},owner.token)).status).toBe(403);
  expect((await api(path, 'DELETE', undefined, owner.token)).status).toBe(409);
  await db.run("UPDATE app_settings SET value='2' WHERE key='active_tenant_id'");
  const mine = (url:string, method='GET', body?:object) => api(url,method,body,operator.token);
  expect((await mine('people/me')).body).toMatchObject({tenant_operator:true,tenant_id:1});
  expect((await mine('projects/1')).status).toBe(200);
  expect((await mine('projects/3')).status).toBe(404);
  expect((await mine('projects/1','PUT',{description:'Updated by manager'})).status).toBe(200);
  expect((await mine('projects/3','PUT',{description:'Forbidden'})).status).toBe(404);
  expect((await mine('teams','POST',{name:'Tenant team',project_id:3})).status).toBe(403);
  expect((await mine('projects?tenant_id=2')).status).toBe(403);
  expect((await mine('teams','POST',{name:'Tenant team',project_id:1})).status).toBe(201);
  expect((await mine('tasks/21/notes','POST',{content:'Confirmed',author:'operator'})).status).toBe(201);
  expect(await db.value("SELECT author FROM task_notes WHERE content='Confirmed'")).toBe('user:'+operator.id);
  expect(await db.value('SELECT access.person_can_work_task(?,1,1,11)',operator.id)).toBe(true);
  const policy = 'agents/31/mcp-permissions';
  expect((await mine(policy,'PUT',{enabled_capabilities:['projects.read_all']})).status).toBe(200);
  expect((await mine(policy,'PUT',{enabled_capabilities:['host.execute']})).status).toBe(403);
  expect((await mine(policy,'PUT',{enabled_capabilities:['admin.cross_tenant']})).status).toBe(403);
  for (const [url,method] of [['tenants','GET'],['companies/2/select','POST'],['settings/gateway/restart','POST'],
    ['tasks/backfill-release-integrity','POST'],['execution/approvals','POST']]) {
    expect((await mine(url,method)).status).toBe(403);
  }
  expect((await mine(path,'PUT',{operation:'remove_operator'})).status).toBe(200);
  expect((await mine('projects/1')).status).toBe(403);
  expect(await db.value('SELECT access.person_can_work_task(?,1,1,11)',operator.id)).toBe(false);
});

it('lets named operators edit agent runtime settings but not what runs on the host', async () => {
  const operator = await account('RuntimeEditor');
  expect((await api('people/users/' + operator.id, 'PUT', { operation:'make_operator' })).status).toBe(200);
  await db.run(`INSERT INTO provider_connections (tenant_id, provider_slug, auth_mode, runtime_type, external_ref, status)
    VALUES (1, 'anthropic', 'subscription', 'claude-code', 'claude-code:default', 'connected')`);
  await db.run(`UPDATE agents SET runtime_type='claude-code', preferred_provider='anthropic', runtime_config=? WHERE id=31`,
    JSON.stringify({ workingDirectory: '/srv/agency', effort: 'medium', allowedTools: ['Read'] }));
  const edit = (body: object) => api('agents/31', 'PUT', body, operator.token);

  const saved = await edit({ timeout_seconds: 7200, hooks_url: 'https://gateway.example.org',
    runtime_config: { workingDirectory: '/srv/agency', allowedTools: ['Read'], effort: 'high', maxTurns: 40 } });
  expect(saved.status).toBe(200);
  expect(saved.body).toMatchObject({ hooks_url: 'https://gateway.example.org', execution_held_for_approval: true,
    runtime_config: expect.objectContaining({ effort: 'high', maxTurns: 40, workingDirectory: '/srv/agency' }) });

  for (const body of [
    { runtime_config: { workingDirectory: '/elsewhere', allowedTools: ['Read'], effort: 'high' } },
    { runtime_config: { effort: 'high' } },
    { runtime_config: { workingDirectory: '/srv/agency', allowedTools: ['Read', 'Bash'], effort: 'high' } },
    { workspace_path: '/elsewhere' },
    { runtime_type: 'codex' },
    { hooks_auth_header: 'Bearer secret' },
  ]) expect((await edit(body)).status).toBe(403);
  expect(JSON.parse(await db.value('SELECT runtime_config FROM agents WHERE id=31') as string))
    .toMatchObject({ workingDirectory: '/srv/agency', allowedTools: ['Read'] });
});

it('replaces the original activation link when a pending account becomes a tenant operator', async () => {
  const owner = await account('Inviter', true);
  const email = 'new-operator@example.org';
  const pending = await api('people/users', 'POST', {name:'New operator', email}, owner.token);
  const promoted = await api('people/users/' + pending.body.id, 'PUT', {operation:'make_operator'});
  expect(promoted.status).toBe(200);
  expect(promoted.body.invitation).toEqual(expect.any(String));
  const activate = (invitation:string) => api('account/login', 'POST', {email, password:'test-password-long-enough', invitation});
  expect((await activate(pending.body.invitation)).status).toBe(401);
  const session = await activate(promoted.body.invitation);
  expect(session.status).toBe(200);
  expect((await api('people/me', 'GET', undefined, session.body.token)).body).toMatchObject({tenant_operator:true, tenant_id:1});
});

it('opens only tenant-owned agent files and conversations with the named login', async () => {
  const manager = await account('Morgan');
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'named-workspaces-'));
  const previous = process.env.AGENT_HQ_WORKSPACE_PARENT;
  process.env.AGENT_HQ_WORKSPACE_PARENT = parent;
  try {
    const root = path.join(parent, 'agency');
    const other = path.join(parent, 'elsewhere');
    fs.mkdirSync(root);
    fs.mkdirSync(other);
    fs.writeFileSync(path.join(root, 'notes.md'), 'first draft');
    fs.symlinkSync(path.join(other, 'absent'), path.join(root, 'linked'));
    fs.writeFileSync(path.join(root, '.mcp.json'), 'private');
    await db.run("UPDATE agents SET workspace_path=?, session_key='agent:agency:main' WHERE id=31",root);
    await db.run("INSERT INTO agents(id,tenant_id,name,session_key,workspace_path) VALUES(32,2,'Elsewhere','agent:elsewhere:main',?)",other);
    const mine = (url: string, method = 'GET', body?: object) => api(url,method,body,manager.token);
    expect((await mine('artifacts/tree?agentId=31')).status).toBe(403);
    expect((await mine('chat/sessions')).status).toBe(403);
    await api('people/users/'+manager.id,'PUT',{operation:'make_operator'});
    await db.run("UPDATE app_settings SET value='2' WHERE key='active_tenant_id'");
    expect((await mine('artifacts/tree?agentId=31')).body).toMatchObject({children:[{name:'notes.md'}]});
    expect((await mine('artifacts/file?agentId=31&path=notes.md','PUT',{content:'edited'})).status).toBe(200);
    expect((await mine('artifacts/rename?agentId=31','POST',{oldPath:'notes.md',newPath:'draft.md'})).status).toBe(200);
    expect((await mine('artifacts/file?agentId=31&path=draft.md')).body).toMatchObject({content:'edited'});
    expect((await mine('artifacts/raw?agentId=31&path=.mcp.json')).status).toBe(403);
    expect((await mine('artifacts/file?agentId=31&path=linked','PUT',{content:'denied'})).status).toBe(403);
    expect(fs.existsSync(path.join(other,'absent'))).toBe(false);
    expect((await mine('artifacts/tree?agentId=32')).status).toBe(404);
    await db.run('UPDATE agents SET workspace_path=? WHERE id=32',path.join(root,'nested'));
    expect((await mine('artifacts/tree?agentId=31')).status).toBe(403);
    await db.run("UPDATE agents SET workspace_path='',openclaw_agent_id=NULL WHERE id=31");
    expect((await mine('artifacts/tree?agentId=31')).body).toMatchObject({root:'',children:[]});
    expect((await mine('chat/canonical-session/31')).status).toBe(200);
    expect((await mine('chat/canonical-session/32')).status).toBe(404);
    expect((await mine('chat/agents/32/chat-session/rotate','POST',{})).status).toBe(404);
    expect((await mine('chat/agents/32/runtime-transcript')).status).toBe(404);
    await db.run(`INSERT INTO chat_messages(id,tenant_id,agent_id,session_key,role,content,timestamp)
      VALUES('own',1,31,'same-key','user','own','2026-01-01'),
            ('other',2,32,'same-key','assistant','other','2026-01-02'),
            ('conflict',2,31,'same-key','assistant','conflicting ownership','2026-01-03')`);
    expect((await mine('chat/sessions/0/messages?session_key=same-key')).body).toEqual([expect.objectContaining({id:'own'})]);
    expect((await mine('chat/sessions')).body).toEqual([expect.objectContaining({last_message:'own'})]);
    await db.run('INSERT INTO agent_additional_projects(agent_id,project_id,tenant_id) VALUES(31,2,1)');
    for (const projectId of [1,2]) {
      expect((await mine('chat/sessions?project_id='+projectId)).body).toEqual([expect.objectContaining({agent_id:31,last_message:'own'})]);
    }
  } finally {
    if (previous === undefined) delete process.env.AGENT_HQ_WORKSPACE_PARENT;
    else process.env.AGENT_HQ_WORKSPACE_PARENT = previous;
    fs.rmSync(parent, {recursive:true,force:true});
  }
});
it('gives owners agent contract CRUD and role holders the contracts their grant covers', async () => {
  await db.exec(`INSERT INTO workflow_types(tenant_id,key,name,project_id,is_system) VALUES
    (1,'sales','Sales',NULL,0),(1,'intake','Intake',1,0),(1,'market','Market',2,0),(2,'sales','Private sales',NULL,0)`);
  const owner = await account('ContractOwner', true),
    reader = await account('ContractReader'),
    editor = await account('ContractEditor'),
    worker = await account('Worker');
  const keys = async (token?: string) => {
    const res = await api('people/agent-contracts', 'GET', undefined, token);
    return res.status === 200
      ? (res.body as unknown as { workflow_types: { key: string; can_edit: boolean }[] }).workflow_types
          .map((t) => t.key + (t.can_edit ? ':edit' : ':read')).sort()
      : res.status;
  };
  const body = (res: { body: unknown }) => res.body as { content: string; source: string; can_edit: boolean; deleted?: boolean; updated_by: string };

  // The installation operator and named owners: every type in the tenant, with CRUD.
  expect(await keys()).toEqual(['intake:edit', 'market:edit', 'sales:edit']);
  // Each type lists the projects using or owning it, for the page's project filter.
  await db.exec(`UPDATE workflows SET workflow_type='sales' WHERE id=11; UPDATE workflows SET workflow_type='intake' WHERE id=12;
    INSERT INTO projects(id,tenant_id,name,archived_at) VALUES(4,1,'Old',now()); INSERT INTO workflows(id,tenant_id,project_id,name,workflow_type) VALUES(14,1,4,'Old sales','sales')`);
  const listing = (await api('people/agent-contracts', 'GET', undefined, owner.token)).body as unknown as {
    workflow_types: { key: string; project_ids: number[] }[]; projects: { id: number; name: string }[];
  };
  expect(Object.fromEntries(listing.workflow_types.map((t) => [t.key, t.project_ids]))).toEqual({ intake: [1], market: [2], sales: [1] });
  expect(listing.projects).toEqual([{ id: 1, name: 'Agency' }, { id: 2, name: 'Market' }]);
  expect(await keys(owner.token)).toEqual(['intake:edit', 'market:edit', 'sales:edit']);
  const saved = await api('people/agent-contracts/sales', 'PUT', { content: 'Owner contract {{taskId}}' }, owner.token);
  expect(saved.status).toBe(200);
  expect(body(saved)).toMatchObject({ content: 'Owner contract {{taskId}}', source: 'workflow_type', updated_by: 'user:' + owner.id });
  expect((await api('people/agent-contracts/sales', 'PUT', { content: 7 }, owner.token)).status).toBe(400);
  expect((await api('people/agent-contracts/missing', 'GET', undefined, owner.token)).status).toBe(404);
  expect(await db.value("SELECT count(*) FROM people_audit WHERE action='agent_contract.save'")).toBe(1);
  expect((await api('people/me', 'GET', undefined, owner.token)).body).toMatchObject({ contracts: 'edit' });

  // The other tenant's type with the same key is untouched.
  expect(await db.value(`SELECT count(*) FROM workflow_type_contracts c JOIN workflow_types t ON t.id=c.workflow_type_id WHERE t.tenant_id=2`)).toBe(0);

  // No contract permission: no list, no reads, no sidebar entry.
  expect(await keys(worker.token)).toBe(403);
  expect((await api('people/agent-contracts/sales', 'GET', undefined, worker.token)).status).toBe(403);
  expect((await api('people/me', 'GET', undefined, worker.token)).body).toMatchObject({ contracts: null });

  // A workspace reader sees every type and may not write.
  const readRole = await api('people/roles', 'POST', { name: 'Contract reader', permissions: ['contracts.read'] });
  expect((await api('people/assignments', 'POST', { role_id: readRole.body.id, person_id: reader.id })).status).toBe(200);
  expect(await keys(reader.token)).toEqual(['intake:read', 'market:read', 'sales:read']);
  expect(body(await api('people/agent-contracts/sales', 'GET', undefined, reader.token))).toMatchObject({ content: 'Owner contract {{taskId}}', can_edit: false });
  expect((await api('people/agent-contracts/sales', 'PUT', { content: 'nope' }, reader.token)).status).toBe(403);
  expect((await api('people/agent-contracts/sales', 'DELETE', undefined, reader.token)).status).toBe(403);
  expect((await api('people/me', 'GET', undefined, reader.token)).body).toMatchObject({ contracts: 'read' });

  // An editor granted on project 1 reaches only that project's type; edit implies read.
  const editRole = await api('people/roles', 'POST', { name: 'Contract editor', permissions: ['contracts.edit'] });
  expect((await api('people/assignments', 'POST', { role_id: editRole.body.id, person_id: editor.id, project_id: 1 })).status).toBe(200);
  expect(await keys(editor.token)).toEqual(['intake:edit']);
  expect((await api('people/agent-contracts', 'GET', undefined, editor.token)).body).toMatchObject({
    workflow_types: [expect.objectContaining({ key: 'intake', project_ids: [1] })], projects: [{ id: 1, name: 'Agency' }],
  });
  expect((await api('people/agent-contracts/sales', 'GET', undefined, editor.token)).status).toBe(403);
  expect((await api('people/agent-contracts/market', 'PUT', { content: 'nope' }, editor.token)).status).toBe(403);
  expect(body(await api('people/agent-contracts/intake', 'GET', undefined, editor.token))).toMatchObject({ source: 'default', can_edit: true });
  expect((await api('people/agent-contracts/intake', 'PUT', { content: 'Intake contract' }, editor.token)).status).toBe(200);
  const reverted = await api('people/agent-contracts/intake', 'DELETE', undefined, editor.token);
  expect(body(reverted)).toMatchObject({ deleted: true, source: 'default' });
  expect(body(await api('people/agent-contracts/intake', 'DELETE', undefined, editor.token))).toMatchObject({ deleted: false });

  // The operator token edits and reverts too, recorded as the operator.
  expect(body(await api('people/agent-contracts/market', 'PUT', { content: 'Market contract' }))).toMatchObject({ updated_by: 'operator' });
  expect(body(await api('people/agent-contracts/sales', 'DELETE'))).toMatchObject({ deleted: true, source: 'default' });
});
it('lets workflow members organize their workflow folder but not move files out of it', async () => {
  const uploads = fs.mkdtempSync(path.join(os.tmpdir(), 'people-files-'));
  const saved = [process.env.AGENT_HQ_PROJECT_UPLOADS_DIR, process.env.AGENT_HQ_WORKFLOW_UPLOADS_DIR];
  process.env.AGENT_HQ_PROJECT_UPLOADS_DIR = path.join(uploads, 'projects');
  process.env.AGENT_HQ_WORKFLOW_UPLOADS_DIR = path.join(uploads, 'workflows');
  try {
    const member = await account('FolderMember'),
      lead = await account('FolderLead');
    const role = await api('people/roles', 'POST', { name: 'Files', permissions: ['files.upload', 'files.delete'] });
    expect((await api('people/assignments', 'POST', { role_id: role.body.id, person_id: member.id, workflow_id: 11 })).status).toBe(200);
    expect((await api('people/assignments', 'POST', { role_id: role.body.id, person_id: lead.id, project_id: 1 })).status).toBe(200);
    const send = async (url: string, method: string, token: string, body: FormData) => {
      const res = await fetch(base + '/api/v1/people/' + url, { method, headers: { authorization: 'Bearer ' + token }, body });
      return { status: res.status, body: await res.json() as { id: number; path: string; current_version: number } };
    };
    const form = (content: string) => {
      const data = new FormData();
      data.append('file', new Blob([content]), 'brief.md');
      data.append('folder', 'Specs');
      return data;
    };
    const uploaded = await send('files/workflows/1/11', 'POST', member.token, form('one'));
    expect(uploaded).toMatchObject({ status: 201, body: { path: 'Specs/brief.md' } });
    const id = uploaded.body.id;
    expect((await send('files/workflows/1/11/' + id, 'PUT', member.token, form('two'))).body.current_version).toBe(2);

    const mine = (url: string, method: string, body?: object) => api('people/files/workflows/1/11' + url, method, body, member.token);
    expect((await mine('/' + id, 'PATCH', { name: 'brief-final.md' })).status).toBe(200);
    expect((await mine('/folders', 'POST', { path: 'Archive' })).status).toBe(201);
    expect((await mine('/' + id, 'PATCH', { workflow_id: null })).status).toBe(403);
    expect((await mine('/' + id, 'PATCH', { workflow_id: 12 })).status).toBe(403);
    expect((await mine('/' + id, 'PATCH', { workflow_id: 13 })).status).toBe(404);

    // A project-wide grant covers the project's own files and every workflow folder.
    expect((await api('people/files/workflows/1/11/' + id, 'PATCH', { workflow_id: 12 }, lead.token)).status).toBe(200);
    expect((await api('people/files/workflows/1/12/' + id, 'PATCH', { workflow_id: null }, lead.token)).status).toBe(200);
    expect((await api('people/files/projects/1/folders', 'GET', undefined, lead.token)).body).toMatchObject({
      workflows: [expect.objectContaining({ id: 12 }), expect.objectContaining({ id: 11 })],
    });
  } finally {
    process.env.AGENT_HQ_PROJECT_UPLOADS_DIR = saved[0];
    process.env.AGENT_HQ_WORKFLOW_UPLOADS_DIR = saved[1];
    if (saved[0] == null) delete process.env.AGENT_HQ_PROJECT_UPLOADS_DIR;
    if (saved[1] == null) delete process.env.AGENT_HQ_WORKFLOW_UPLOADS_DIR;
    fs.rmSync(uploads, { recursive: true, force: true });
  }
});
it('opens every project file and folder route to the tenant operator, in their own tenant only', async () => {
  const operator = await account('FilesOperator');
  expect((await api('people/users/' + operator.id, 'PUT', { operation: 'make_operator' })).status).toBe(200);
  const mine = (url: string, method = 'GET', body?: object) => api(url, method, body, operator.token);

  expect((await mine('projects/1/files/folders', 'POST', { path: 'Specs' })).status).toBe(201);
  expect((await mine('projects/1/files/folders')).body).toMatchObject({ folders: [{ path: 'Specs' }] });
  expect((await mine('projects/1/workflows/11/files/folders')).status).toBe(200);
  expect((await mine('projects/3/files/folders')).status).toBe(404);

  // Each registered file route, so one added later cannot miss the operator's path rules.
  const routes = manifest.operations.filter(route => /^\/api\/v1\/projects\/.*\/files(?:\/|$)/.test(route.path));
  expect(routes.length).toBeGreaterThanOrEqual(24);
  for (const route of routes) {
    const url = route.path.replace('/api/v1/', '').replace(/:(?:id|projectId)\b/, '1').replace(':workflowId', '11').replace(':fileId', '999');
    const { status } = await mine(url, route.method, ['GET', 'DELETE'].includes(route.method) ? undefined : {});
    expect([route.method, url, status]).not.toEqual([route.method, url, 403]);
  }
});
