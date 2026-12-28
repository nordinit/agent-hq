import express from 'express';
import { stageRequestAnswer, requestContext } from '../domains/decisions/context';
import { deliverRequests } from '../services/requestDelivery';
import { getMatchingAssignmentRules } from '../services/dispatch/routing/assignmentRules';
import { runDispatcher, type DispatchInstanceParams } from '../services/dispatcher';
import { ExecutionDenied, requirePublishedProfile } from '../domains/execution/authority';

jest.mock('../domains/execution/authority', () => ({
  ...jest.requireActual('../domains/execution/authority'), requirePublishedProfile: jest.fn(async () => ({})),
}));
jest.mock('../services/dispatchTrigger', () => ({ triggerDispatch: jest.fn() }));
import type { Server } from 'node:http';
import { setupTestDb, teardownTestDb } from '../db/testDb';
import type { Db } from '../db/adapter/types';
import { authenticateTestApiRequest, operatorFetch } from '../lib/testApiAuth';
import {
  authorizeMcpApiRequestIfPresent, issueMcpApiKeyForAgent, replaceAgentMcpPermissionPolicy,
} from '../lib/mcpApiAuth';
import { peopleRouter, publicAccountRouter } from './people';
import decisions from './decisions';

let server: Server, db: Db, base: string;

beforeEach(async () => {
  db = await setupTestDb();
  await db.exec(`INSERT INTO tenants(id,name,slug,is_default) VALUES(1,'Agency','agency',1),(2,'Elsewhere','elsewhere',0);
    INSERT INTO app_settings(key,value) VALUES('default_tenant_id','1'),('active_tenant_id','1');
    INSERT INTO projects(id,tenant_id,name) VALUES(1,1,'Agency'),(2,1,'Market'),(3,2,'Private');
    INSERT INTO workflows(id,tenant_id,project_id,name) VALUES(11,1,1,'Sales'),(12,1,2,'Intake'),(13,2,3,'Private');
    INSERT INTO tasks(id,tenant_id,project_id,workflow_id,title) VALUES(21,1,1,11,'Sales task'),(22,1,2,12,'Intake task'),(23,2,3,13,'Private task');
    INSERT INTO agents(id,tenant_id,project_id,name,session_key) VALUES(31,1,1,'Test client','decision-client')`);
  const app = express();
  app.use(express.json());
  app.use('/api/v1/account', publicAccountRouter);
  app.use('/api/v1', authenticateTestApiRequest());
  app.use('/api/v1', authorizeMcpApiRequestIfPresent);
  app.use('/api/v1/people', peopleRouter);
  app.use('/api/v1/decisions', decisions);
  server = await new Promise<Server>(resolve => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  base = 'http://127.0.0.1:' + (server.address() as { port: number }).port + '/api/v1/';
});

afterEach(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()));
  await teardownTestDb();
});

async function api(path: string, body?: object, token?: string) {
  const result = await operatorFetch(base + path, {
    method: body ? 'POST' : 'GET',
    headers: { 'Content-Type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) },
    body: body && JSON.stringify(body),
  });
  return { status: result.status, data: await result.json() as { id: number; token: string; invitation: string; total: number } };
}

const question = { kind: 'question', prompt: 'Which region?' };
const keyedQuestion = { prompt: 'May I prepare a draft?', request_key: 'prepare' };

it('rejects retired request kinds from operators and agents without creating tasks, notes, holds or runs', async () => {
  const key = (await issueMcpApiKeyForAgent(db, 31)).apiKey;
  await replaceAgentMcpPermissionPolicy(db, 31, ['tasks.write_project_notes', 'tasks.delegate_requests', 'tasks.create']);
  for (const kind of ['approval', 'handoff', 'work']) {
    for (const caller of [undefined, key]) {
      const result = await api('decisions/task/21', {
        kind, prompt: 'Review the draft', ...(kind === 'work' ? { recipient_agent_id: 31, blocking: true } : {}),
      }, caller);
      expect(result).toMatchObject({ status: 400, data: { error: expect.stringContaining('Only questions') } });
    }
  }
  expect(await db.value('SELECT count(*) FROM task_decisions')).toBe(0);
  expect(await db.value('SELECT count(*) FROM task_notes')).toBe(0);
  expect(await db.value('SELECT count(*) FROM tasks')).toBe(3);
  expect(await db.value('SELECT count(*) FROM job_instances')).toBe(0);
});

it('keeps existing approvals and handoffs readable and resolvable with their original actions', async () => {
  await db.exec(`INSERT INTO task_decisions(id,tenant_id,task_id,kind,prompt,requested_by) VALUES
    (701,1,21,'approval','Review the draft','operator'),(702,1,21,'handoff','Check the contact','operator')`);
  expect((await api('decisions/task/21?status=pending')).data).toMatchObject({
    decisions: [{ kind: 'handoff', can_resolve: true }, { kind: 'approval', can_resolve: true }],
  });
  const resolve = (id: number, action: string) => api('decisions/' + id + '/resolve', { action });
  expect((await resolve(701, 'changes_requested')).status).toBe(400);
  expect((await resolve(702, 'approved')).status).toBe(400);
  expect((await resolve(701, 'approved')).status).toBe(200);
  expect((await resolve(702, 'completed')).status).toBe(200);
  expect((await api('decisions/task/21?status=resolved')).data).toMatchObject({ total: 2 });
  expect(await db.value('SELECT status FROM tasks WHERE id=21')).toBe('todo');
});

it('records one decision and two notes through concurrent retries, without changing task state', async () => {
  const create = () => api('decisions/task/21', keyedQuestion);
  const pair = await Promise.all([create(), create()]);
  expect(pair.map(r => r.status).sort()).toEqual([200, 201]);
  const id = pair[0].data.id;
  expect(pair[1].data.id).toEqual(id);
  expect((await api('decisions/task/21', { ...keyedQuestion, prompt: 'Different?' })).status).toBe(409);
  expect((await api('decisions?status=pending')).data).toMatchObject({
    total: 1, decisions: [{ id, kind: 'question', task_title: 'Sales task', can_resolve: true, requester_name: 'Operator' }],
  });
  expect((await api('decisions?status=pending&limit=0')).data).toEqual({ total: 1, decisions: [] });
  const resolve = (response: string) => api('decisions/' + id + '/resolve', { action: 'answered', response });
  const responses = await Promise.all([resolve('Yes'), resolve('No')]);
  expect(responses.map(r => r.status).sort()).toEqual([200, 409]);
  const winner = responses[0].status === 200 ? 'Yes' : 'No';
  expect((await resolve(winner)).status).toBe(200);
  expect((await create()).data.id).toBe(id);
  expect((await api('decisions/task/21?status=resolved')).data).toMatchObject({
    total: 1, decisions: [{ id, action: 'answered', response: winner, can_resolve: false, resolver_name: 'Operator' }],
  });
  expect(await db.value('SELECT count(*) FROM task_notes WHERE task_id=21')).toBe(2);
  expect(await db.value('SELECT status FROM tasks WHERE id=21')).toBe('todo');
});

it('enforces correct responses, tenant isolation, unkeyed retries and request field limits', async () => {
  expect((await api('decisions/task/23', question)).status).toBe(404);
  expect((await api('decisions/task/not-a-task', question)).data).toMatchObject({ code: 'invalid_id' });
  expect((await api('decisions/not-an-id/resolve', { action: 'cancelled' })).data).toMatchObject({ code: 'invalid_id' });
  expect((await api('decisions/task/21', { ...question, requested_by: 'operator' })).status).toBe(400);
  expect((await api('decisions/task/21', { ...question, prompt: ' '.repeat(10) })).status).toBe(400);
  expect((await api('decisions/task/21', { ...question, prompt: 'x'.repeat(2001) })).status).toBe(400);
  const { id } = (await api('decisions/task/21', question)).data;
  expect((await api('decisions/task/21', question)).data.id).toBe(id);
  const reply = 'decisions/' + id + '/resolve';
  expect((await api(reply, { action: 'approved' })).status).toBe(400);
  expect((await api(reply, { action: 'answered' })).status).toBe(400);
  expect((await api(reply, { action: 'answered', response: 'West' })).status).toBe(200);
  const other = await api('decisions/task/22', question);
  expect((await api('decisions/' + other.data.id + '/resolve', { action: 'answered', response: 'East' })).status).toBe(200);
  expect((await api('decisions?status=pending')).data.total).toBe(0);
  expect((await api('decisions?status=resolved&limit=1&offset=1')).data).toMatchObject({ total: 2, decisions: [{ id }] });
});

async function member(name: string, permissions: string[]) {
  const email = name + '@example.org';
  const { data } = await api('people/users', { name, email });
  const { token } = (await api('account/login', { email, password: 'a-long-test-password', invitation: data.invitation })).data;
  const role = await api('people/roles', { name: name + ' role', permissions });
  expect((await api('people/assignments', { person_id: data.id, role_id: role.data.id, workflow_id: 11 })).status).toBe(200);
  return { token, id: data.id };
}

it('limits scoped reads, requests and named recipients independently', async () => {
  const reviewer = await member('Reviewer', ['tasks.edit']);
  const colleague = await member('Colleague', ['tasks.edit', 'tasks.note']);
  const requester = await member('Requester', ['tasks.note']);
  await api('decisions/task/22', question);
  expect((await api('decisions/task/21', { ...question, recipient_id: requester.id })).status).toBe(400);
  expect((await api('decisions/task/22', keyedQuestion, colleague.token)).status).toBe(403);
  expect((await api('decisions/task/21', keyedQuestion, reviewer.token)).status).toBe(403);
  const result = await api('decisions/task/21', { ...question, recipient_id: reviewer.id }, requester.token);
  expect(result.status).toBe(201);
  expect((await api('decisions', undefined, reviewer.token)).data).toMatchObject({
    total: 1, decisions: [{ can_resolve: true, recipient_name: 'Reviewer', requester_name: 'Requester' }],
  });
  const reply = 'decisions/' + result.data.id + '/resolve';
  const answer = { action: 'answered', response: 'East' };
  for (const person of [colleague, requester]) expect((await api(reply, answer, person.token)).status).toBe(403);
  expect((await api(reply, answer, reviewer.token)).data).toMatchObject({ resolved_by: 'user:' + reviewer.id });
});

it('allows authorized agent requests and task reads, but never human resolution or broad listing', async () => {
  const key = (await issueMcpApiKeyForAgent(db, 31)).apiKey;
  await replaceAgentMcpPermissionPolicy(db, 31, ['tasks.read_project_context', 'tasks.write_project_notes']);
  const result = await api('decisions/task/21', keyedQuestion, key);
  expect(result.status).toBe(201);
  expect((await api('decisions/task/21', undefined, key)).data).toMatchObject({
    decisions: [{ requested_by: 'agent:31', can_resolve: false }],
  });
  expect((await api('decisions/task/22', question, key)).status).toBe(403);
  expect((await api('decisions/task/22', undefined, key)).status).toBe(403);
  expect((await api('decisions', undefined, key)).status).toBe(403);
  await replaceAgentMcpPermissionPolicy(db, 31, ['admin.full_access']);
  expect((await api('decisions/' + result.data.id + '/resolve', { action: 'answered', response: 'Yes' }, key)).status).toBe(403);
  expect(await db.value('SELECT count(*) FROM task_decisions WHERE action IS NOT NULL')).toBe(0);
});

it('distinguishes active-run and multi-project grants', async () => {
  const key = (await issueMcpApiKeyForAgent(db, 31)).apiKey;
  await replaceAgentMcpPermissionPolicy(db, 31, ['tasks.read_active_context', 'tasks.write_active_lifecycle']);
  expect((await api('decisions/task/21', question, key)).status).toBe(403);
  await db.exec(`INSERT INTO job_instances(id,tenant_id,task_id,agent_id,status) VALUES(1001,1,21,31,'running');
    UPDATE tasks SET active_instance_id=1001 WHERE id=21`);
  expect((await api('decisions/task/21', question, key)).status).toBe(201);
  expect((await api('decisions/task/21', undefined, key)).data.total).toBe(1);
  await db.exec(`UPDATE tasks SET active_instance_id=NULL WHERE id=21;
    UPDATE job_instances SET status='done' WHERE id=1001`);
  expect((await api('decisions/task/21', undefined, key)).status).toBe(403);
  await replaceAgentMcpPermissionPolicy(db, 31, ['tasks.read_project_context', 'tasks.write_project_notes']);
  await db.run('INSERT INTO agent_additional_projects(tenant_id,agent_id,project_id) VALUES(1,31,2)');
  expect((await api('decisions/task/22', keyedQuestion, key)).status).toBe(201);
  expect((await api('decisions/task/22', undefined, key)).data.total).toBe(1);
  expect((await api('decisions/task/21', undefined, key)).data.total).toBe(1);
  await db.run('DELETE FROM agent_additional_projects WHERE agent_id=31');
  expect((await api('decisions/task/22', undefined, key)).status).toBe(403);
});

it('allows any eligible task editor to resolve unaddressed requests and honors revocation', async () => {
  const reviewer = await member('Editor', ['tasks.edit']);
  const open = (await api('decisions/task/21', keyedQuestion)).data;
  const assigned = (await api('decisions/task/21', { ...question, recipient_id: reviewer.id })).data;
  expect((await api('decisions?recipient=me', undefined, reviewer.token)).data).toMatchObject({
    total: 1, decisions: [{ id: assigned.id }],
  });
  expect((await api('decisions/' + open.id + '/resolve', { action: 'answered', response: 'Yes' }, reviewer.token)).status).toBe(200);
  await db.run('DELETE FROM person_role_assignments WHERE person_id=?', reviewer.id);
  expect((await api('decisions', undefined, reviewer.token)).data.total).toBe(0);
  const reply = 'decisions/' + assigned.id + '/resolve';
  const answer = { action: 'answered', response: 'West' };
  expect((await api(reply, answer, reviewer.token)).status).toBe(403);
  expect((await api(reply, answer)).status).toBe(200);
});

it('shares one resolution between task and queue readers when two people reply concurrently', async () => {
  const taskReader = await member('TaskReader', ['tasks.edit']);
  const queueReader = await member('QueueReader', ['tasks.edit']);
  const { id } = (await api('decisions/task/21', question)).data;
  await api('decisions/task/22', question); // Outside the two readers' project.
  for (const [url, token] of [
    ['decisions/task/21', taskReader.token],
    ['decisions', queueReader.token],
  ]) {
    expect((await api(url + '?status=pending', undefined, token)).data)
      .toMatchObject({ total: 1, decisions: [{ id, can_resolve: true }] });
  }
  const replies = await Promise.all([taskReader, queueReader].map(reader =>
    api('decisions/' + id + '/resolve', { action: 'answered', response: 'West' }, reader.token)));
  expect(replies.map(r => r.status).sort()).toEqual([200, 409]);
  const winner = replies[0].status === 200 ? taskReader : queueReader;
  const task = await api('decisions/task/21?status=resolved', undefined, taskReader.token);
  const queue = await api('decisions?status=resolved', undefined, queueReader.token);
  expect(task.data).toEqual(queue.data);
  expect(queue.data).toMatchObject({
    total: 1, decisions: [{ id, action: 'answered', response: 'West', resolved_by: 'user:' + winner.id, can_resolve: false }],
  });
  expect((await api('decisions?status=pending&limit=0', undefined, queueReader.token)).data.total).toBe(0);
  expect(await db.value('SELECT count(*) FROM task_notes WHERE task_id=21')).toBe(2);
  expect(await db.value('SELECT status FROM tasks WHERE id=21')).toBe('todo');
});

async function setupRequests() {
  await db.exec(`UPDATE workflows SET status='active' WHERE id=11;
    UPDATE agents SET runtime_type='codex',enabled=1,workspace_path='/tmp/questions/codex' WHERE id=31;
    INSERT INTO agents(id,tenant_id,project_id,name,session_key,runtime_type,enabled)
      VALUES (32,1,1,'Backup','backup','claude-code',1),(33,1,2,'Outside','outsider','codex',1);
    UPDATE agents SET workspace_path='/tmp/questions/claude' WHERE id=32;
    INSERT INTO workflow_type_task_statuses(tenant_id,workflow_type_key,status_key,label,terminal,is_default_entry)
      VALUES (1,'generic','todo','To do',0,1),(1,'generic','closed','Closed',1,0);`);
}

const agentQuestion = { ...question, recipient_agent_id: 31, include_context: true, blocking: true, request_key: 'one' };
const available = async () => false;

it('counts both tabs for the visible task across pages, holds, replies and cancellations', async () => {
  const reviewer = await member('Reviewer', ['tasks.edit']);
  const read = (query: string) => api('decisions/task/21?include_options=1&' + query, undefined, reviewer.token);
  expect((await read('status=resolved')).data).toMatchObject({ total: 0, counts: { pending: 0, resolved: 0 } });
  await api('decisions/task/22', question);
  const first = await api('decisions/task/21', { ...question, recipient_id: reviewer.id, blocking: true });
  const second = await api('decisions/task/21', { ...question, prompt: 'When?' });
  const third = await api('decisions/task/21', { ...question, prompt: 'Where?' });
  expect((await read('status=pending&limit=1&offset=1')).data).toMatchObject({
    total: 3, counts: { pending: 3, resolved: 0 }, decisions: [{ id: second.data.id }],
  });
  await api('decisions/' + first.data.id + '/resolve', { action: 'answered', response: 'West' }, reviewer.token);
  await api('decisions/' + third.data.id + '/resolve', { action: 'cancelled' });
  const counts = { pending: 1, resolved: 2 };
  expect((await read('status=pending')).data).toMatchObject({ total: 1, counts, decisions: [{ id: second.data.id }] });
  expect((await read('status=resolved&limit=0')).data).toMatchObject({ total: 2, counts, decisions: [] });
  expect((await read('limit=1')).data).toMatchObject({ total: 3, counts });
  expect((await read('status=pending&recipient=me')).data).toMatchObject({
    total: 0, counts: { pending: 0, resolved: 1 }, decisions: [],
  });
  // The same user cannot see the other project's pending question.
  const across = (query: string) => api('decisions?include_options=1&limit=0&' + query, undefined, reviewer.token);
  expect((await across('status=pending')).data).toEqual({ total: 1, counts, decisions: [] });
  expect((await across('status=resolved&recipient=me')).data).toEqual({
    total: 1, counts: { pending: 0, resolved: 1 }, decisions: [],
  });
  expect((await api('decisions?include_options=1&limit=0')).data).toEqual({
    total: 4, counts: { pending: 2, resolved: 2 }, decisions: [],
  });
});

it('limits delegation and waiting independently of note access and only offers question options', async () => {
  await setupRequests();
  const options = (await api('decisions/task/21?include_options=1')).data;
  expect(options).toMatchObject({ total: 0, request_options: { ask_agent: true, wait: true } });
  expect(options).not.toHaveProperty('request_options.work');
  expect(options).not.toHaveProperty('request_options.entry_status');
  expect(options).not.toHaveProperty('request_options.agents.0.work');
  const requester = await member('Asker', ['tasks.note']);
  expect((await api('decisions/task/21', agentQuestion, requester.token)).status).toBe(403);
  expect((await api('decisions/task/21', { ...question, blocking: true }, requester.token)).status).toBe(403);
  expect((await api('decisions/task/21', { ...agentQuestion, recipient_id: requester.id })).status).toBe(400);
  expect((await api('decisions/task/21', { ...agentQuestion, recipient_agent_id: 33 })).status).toBe(400);
  expect((await api('decisions/task/21', { ...question, include_context: true })).status).toBe(400);
  const key = (await issueMcpApiKeyForAgent(db, 31)).apiKey;
  await replaceAgentMcpPermissionPolicy(db, 31, ['tasks.write_project_notes']);
  expect((await api('decisions/task/21', agentQuestion, key)).status).toBe(403);
  await replaceAgentMcpPermissionPolicy(db, 31, ['admin.full_access']);
  expect((await api('decisions/task/21', agentQuestion, key)).status).toBe(403);
  await replaceAgentMcpPermissionPolicy(db, 31, ['tasks.write_project_notes', 'tasks.delegate_requests']);
  expect((await api('decisions/task/21', { ...agentQuestion, kind: 'work' }, key)).status).toBe(400);
  expect((await api('decisions/task/21', { ...agentQuestion, recipient_agent_id: 32 }, key)).status).toBe(201);
  expect((await api('decisions/task/21?include_options=1')).data).toMatchObject({
    request_options: { agents: expect.arrayContaining([expect.objectContaining({ id: 31, question: true })]) },
  });
});

it('rejects missing workflow approval or workspace before creating a blocking request or a run', async () => {
  await setupRequests();
  const launch = { ...agentQuestion, recipient_agent_id: 32 };
  jest.mocked(requirePublishedProfile).mockRejectedValueOnce(new ExecutionDenied('private diagnostics', 'not_approved'));
  const denied = await api('decisions/task/21', launch);
  expect(denied.status).toBe(403);
  expect(denied.data).toMatchObject({ error: expect.stringContaining('no active execution approval for this workflow') });
  expect(JSON.stringify(denied.data)).not.toContain('private diagnostics');
  await db.run("UPDATE agents SET workspace_path='' WHERE id=32");
  const missing = await api('decisions/task/21', launch);
  expect(missing.status).toBe(422);
  expect(missing.data).toMatchObject({ error: expect.stringContaining('workspace') });
  for (const table of ['task_decisions','task_notes','job_instances']) {
    expect(await db.value('SELECT count(*) FROM ' + table)).toBe(0);
  }
});

it('checks approval again when the agent becomes available and reports revocation without dispatching', async () => {
  await setupRequests();
  const saved = await api('decisions/task/21', agentQuestion);
  expect(saved.status).toBe(201);
  jest.mocked(requirePublishedProfile).mockRejectedValueOnce(new ExecutionDenied('private diagnostics', 'not_approved'));
  const launch = jest.fn();
  await deliverRequests(db, 1, available, launch);
  expect(launch).not.toHaveBeenCalled();
  const decision = await db.get<{delivery_error: string}>('SELECT delivery_error FROM task_decisions WHERE id=?', saved.data.id);
  expect(decision?.delivery_error).toContain('no active execution approval for this workflow');
  expect(await db.get('SELECT status,error FROM job_instances')).toEqual({status:'failed',error:decision?.delivery_error});
  expect(await db.value('SELECT count(*) FROM task_notes WHERE content LIKE ?', '%private diagnostics%')).toBe(0);
});

it('prefers the configured runtime directory for a Claude question and keeps the parent task unclaimed', async () => {
  await setupRequests();
  await db.run('UPDATE agents SET runtime_config=? WHERE id=32', JSON.stringify({ workingDirectory: '/tmp/explicit-claude' }));
  expect((await api('decisions/task/21', { ...agentQuestion, recipient_agent_id: 32 })).status).toBe(201);
  const launch = jest.fn();
  await deliverRequests(db, 1, available, launch);
  expect(launch).toHaveBeenCalledWith(expect.objectContaining({
    agentId: 32, runtimeType: 'claude-code', repoWorkspacePath: '/tmp/explicit-claude',
  }));
  expect(await db.value('SELECT active_instance_id FROM tasks WHERE id=21')).toBeNull();
});

it('reserves one separate agent question run, stages only its answer and delivers it to the next prompt', async () => {
  await setupRequests();
  const request = await api('decisions/task/21', agentQuestion);
  expect(request.status).toBe(201);
  expect((await api('decisions/task/21', { ...agentQuestion, blocking: false })).status).toBe(409);
  expect((await api('decisions/' + request.data.id + '/resolve', { action: 'answered', response: 'spoofed' })).status).toBe(403);
  const send = jest.fn(async (_params: DispatchInstanceParams) => {});
  await deliverRequests(db, 1, async () => true, send);
  await deliverRequests(db, 2, available, send);
  expect(send).not.toHaveBeenCalled();
  const tick = () => deliverRequests(db, 1, available, send);
  await Promise.all([tick(), tick()]);
  expect(send).toHaveBeenCalledTimes(1);
  const params = send.mock.calls[0][0];
  expect(params.agentId).toBe(31);
  expect(params.repoWorkspacePath).toBe('/tmp/questions/codex');
  expect(params.message).toContain('Sales task');
  expect(params.message).toContain(question.prompt);
  expect(await db.get('SELECT task_id,run_stage FROM job_instances WHERE id=?', params.instanceId))
    .toEqual({ task_id: null, run_stage: 'request' });
  await stageRequestAnswer(db, request.data.id, 1, params.instanceId+1, 'wrong');
  expect(await db.value('SELECT answer_draft FROM task_decisions WHERE id=?', request.data.id)).toBeNull();
  await stageRequestAnswer(db, request.data.id, 1, params.instanceId, 'West');
  expect(JSON.stringify((await api('decisions/task/21')).data)).not.toContain('West');
  await db.run("UPDATE job_instances SET status='done',runtime_end_success=1 WHERE id=?", params.instanceId);
  await Promise.all([tick(), tick()]);
  expect((await api('decisions/task/21')).data).toMatchObject({
    decisions: [{ action: 'answered', response: 'West', resolved_by: 'agent:31', can_resolve: false }],
  });
  expect(await requestContext(db, 21, 1)).toContain('West');
  expect(await requestContext(db, 21, 2)).toBe('');
  expect(await db.value('SELECT count(*) FROM task_notes WHERE task_id=21')).toBe(2);
  expect(await db.get('SELECT active_instance_id,assigned_agent_id FROM tasks WHERE id=21'))
    .toEqual({ active_instance_id: null, assigned_agent_id: null });
});

it('keeps a failed agent request on hold and permits cancellation without redelivery', async () => {
  await setupRequests();
  const { id } = (await api('decisions/task/21', { ...agentQuestion, include_context: false })).data;
  const send = jest.fn(async (_params: DispatchInstanceParams) => { throw new Error('launch failed'); });
  await deliverRequests(db, 1, available, send);
  await deliverRequests(db, 1, available, send);
  expect(send).toHaveBeenCalledTimes(1);
  expect(send.mock.calls[0][0].message).not.toContain('Sales task');
  expect((await api('decisions/task/21')).data).toMatchObject({ decisions: [
    { action: null, blocking: true, can_cancel: true, delivery_error: expect.stringContaining('failed to launch') },
  ] });
  expect((await api('decisions/' + id + '/resolve', { action: 'cancelled' })).status).toBe(200);
  expect(await requestContext(db, 21, 1)).toBe('');
});

it('preserves routing and terminal results for previously linked work without creating another task', async () => {
  await setupRequests();
  await db.exec(`INSERT INTO workflow_task_routing_rules(tenant_id,project_id,workflow_id,workflow_type,status,agent_id,priority)
      VALUES (1,1,11,'generic','todo',31,1),(1,1,11,'generic','todo',32,5);
    INSERT INTO tasks(id,tenant_id,project_id,workflow_id,title,assigned_agent_id,status)
      VALUES (24,1,1,11,'Review the numbers',31,'todo');
    INSERT INTO task_decisions(id,tenant_id,task_id,kind,prompt,requested_by,recipient_agent_id,linked_task_id,entry_status)
      VALUES (71,1,21,'work','Review the numbers','operator',31,24,'todo')`);
  expect((await api('decisions/task/24?include_options=1')).data).toMatchObject({
    request_options: { origin: { id: 71, task_id: 21 } },
  });
  const rules = await getMatchingAssignmentRules(db, { id: 24, workflow_id: 11, project_id: 1, tenant_id: 1,
    workflow_type: 'generic', status: 'todo', task_type: null });
  expect(rules.map(rule => rule.agent_id)).toEqual([31]);
  expect((await api('decisions/71/resolve', { action: 'completed' })).status).toBe(403);
  const tick = () => deliverRequests(db, 1, available, jest.fn());
  await tick();
  expect(await db.value('SELECT action FROM task_decisions WHERE id=71')).toBeNull();
  await db.run("INSERT INTO task_notes(tenant_id,task_id,author,content) VALUES(1,?,'operator','Reviewed')", 24);
  await db.run("UPDATE tasks SET status='closed' WHERE id=?", 24);
  await Promise.all([tick(), tick()]);
  expect((await api('decisions/task/21')).data).toMatchObject({ decisions: [
    { action: 'completed', response: expect.stringContaining('Reviewed'), linked_status: 'closed' },
  ] });
  expect(await db.value('SELECT count(*) FROM task_notes WHERE task_id=21')).toBe(1);
  expect(await db.value('SELECT count(*) FROM tasks')).toBe(4);
});

it('holds new dispatch for all blocking questions, then respects normal routing and manual pause', async () => {
  await setupRequests();
  const recipient = await member('Editor', ['tasks.edit']);
  await db.run(`INSERT INTO workflow_task_routing_rules(tenant_id,project_id,workflow_id,workflow_type,status,person_id)
      VALUES (1,1,11,'generic','todo',?)`, recipient.id);
  const ids = [];
  for (const prompt of ['When?', 'Where?']) ids.push((await api('decisions/task/21', { ...question, prompt, blocking: true })).data.id);
  const assigned = () => db.value('SELECT assigned_person_id FROM tasks WHERE id=21');
  for (const id of ids) {
    await runDispatcher(db, 1);
    expect(await assigned()).toBeNull();
    await api('decisions/' + id + '/resolve', { action: 'answered', response: 'Here' });
  }
  await db.run("UPDATE tasks SET paused_at='2026-12-01 01:00:00' WHERE id=21");
  await runDispatcher(db, 1);
  expect(await assigned()).toBeNull();
  await db.run("UPDATE tasks SET paused_at=NULL WHERE id=21");
  await runDispatcher(db, 1);
  expect(await assigned()).toBe(recipient.id);
});

const previewPath = 'decisions/task/21/context-preview';

async function seedNotes(count: number) {
  await db.run(`INSERT INTO task_notes(tenant_id,task_id,author,content)
    SELECT 1,21,'operator','Note ' || i FROM generate_series(1,?::int) i`, count);
  await db.exec(`INSERT INTO task_notes(tenant_id,task_id,author,content)
    VALUES (1,22,'system','Elsewhere'),(2,23,'system','Private')`);
}

it('previews only selected data, includes the newest six in order or every note beyond a page, and never writes', async () => {
  await setupRequests();
  await seedNotes(215);
  const notesOnly = { title_description: false, status: false };
  const recent = await api(previewPath, { ...notesOnly, notes: 'recent' });
  expect(recent.status).toBe(200);
  expect(recent.data).toMatchObject({ context: { task: 21, notes: Array.from({ length: 6 },
    (_, i) => ({ content: 'Note ' + (210 + i) })) } });
  const all = await api(previewPath, { ...notesOnly, notes: 'all' });
  const { context } = all.data as unknown as { context: { notes: { content: string }[] } };
  expect(Object.keys(context)).toEqual(['task','notes']);
  expect(context.notes.map(n => n.content)).toEqual(Array.from({ length: 215 }, (_, i) => 'Note ' + (1 + i)));
  const basic = await api(previewPath, {});
  expect(basic.data).toMatchObject({ context: { title: 'Sales task', status: expect.any(String) } });
  expect(basic.data).not.toHaveProperty('context.notes');
  expect(await db.value('SELECT count(*) FROM task_decisions')).toBe(0);
  expect(await db.value('SELECT count(*) FROM task_notes WHERE task_id=21')).toBe(215);
  expect((await api(previewPath, { notes: 'some' })).status).toBe(400);
  expect((await api(previewPath, notesOnly)).status).toBe(400);
  expect((await api('decisions/task/23/context-preview', {})).status).toBe(404);
});

it('rejects stale previews, snapshots at send, and replays the original selection without leaking the snapshot', async () => {
  await setupRequests();
  await seedNotes(8);
  const context_options = { notes: 'all', status: false };
  const read = async () => (await api(previewPath, context_options)).data as unknown as { digest: string; context: unknown };
  const first = await read();
  const add = (s: string) => db.run("INSERT INTO task_notes(tenant_id,task_id,author,content) VALUES(1,21,'operator',?)", s);
  await add('Before send');
  const send = (context_digest: string) => api('decisions/task/21', { ...agentQuestion, context_options, context_digest });
  expect((await send(first.digest)).status).toBe(409);
  expect(await db.value('SELECT count(*) FROM task_decisions')).toBe(0);
  const fresh = await read();
  const saved = await send(fresh.digest);
  expect(saved.status).toBe(201);
  expect(saved.data).not.toHaveProperty('context_snapshot');
  expect((await api('decisions/task/21')).data).not.toHaveProperty('decisions.0.context_snapshot');
  await add('After send');
  expect((await send(fresh.digest)).data.id).toBe(saved.data.id);
  expect((await api('decisions/task/21', { ...agentQuestion, context_options: { notes: 'recent' } })).status).toBe(409);
  const launch = jest.fn(async (_params: DispatchInstanceParams) => {});
  await deliverRequests(db, 1, available, launch);
  const message = launch.mock.calls[0][0].message;
  expect(message).toContain('Before send');
  expect(message).not.toContain('After send');
  expect(JSON.parse(message.split('\n\n').at(-1)!)).toEqual({ question: question.prompt, context: fresh.context });
  expect(await db.value('SELECT context_snapshot FROM task_decisions WHERE id=?', saved.data.id)).toBeNull();
});

it('copies just the selected fields to an agent question and distinguishes unkeyed selections', async () => {
  await setupRequests();
  await seedNotes(8);
  const ask = { ...question, recipient_agent_id: 31, include_context: true };
  const send = (notes: string) => api('decisions/task/21', { ...ask, context_options: { title_description: false, notes } });
  const first = await send('recent');
  expect(first.status).toBe(201);
  expect((await send('recent')).data.id).toBe(first.data.id);
  const description = await db.value<string>('SELECT context_snapshot FROM task_decisions WHERE id=?', first.data.id);
  expect(description).toContain('Note 3');
  expect(description).not.toContain('Note 2');
  expect(description).not.toContain('Sales task');
  expect((await send('all')).status).toBe(201);
  expect((await api('decisions/task/21', { ...ask, include_context: false, context_options: { notes: 'all' } })).status).toBe(400);
});

it('scopes additional fields, excludes drafts and paths, and checks both human and MCP access', async () => {
  await setupRequests();
  const asker = await member('Asker', ['tasks.note','tasks.assign']);
  await db.exec(`INSERT INTO task_attachments(task_id,filename,filepath) VALUES (21,'brief.txt','/secret/brief'),(22,'other.txt','/secret/other');
    INSERT INTO tasks(id,tenant_id,project_id,workflow_id,title) VALUES(24,1,1,11,'Sibling');
    INSERT INTO task_relationships(source_task_id,target_task_id,relationship_type_key) VALUES (24,21,'related');
    INSERT INTO job_instances(id,tenant_id,task_id,agent_id,status) VALUES (100,1,21,31,'done');
    INSERT INTO instance_artifacts(instance_id,task_id,summary) VALUES (100,21,'Published summary');`);
  await api('decisions/task/21', question);
  await db.exec("UPDATE task_decisions SET answer_draft='Draft text'");
  const options = { requests: true, run_summaries: true, attachments: true, related_tasks: true };
  const preview = await api(previewPath, options);
  expect(preview.data).toMatchObject({ context: {
    attachments: [{ filename: 'brief.txt' }], run_summaries: [{ summary: 'Published summary' }],
    requests: [{ prompt: question.prompt }], related_tasks: [{ title: 'Sibling' }],
  } });
  expect(JSON.stringify(preview.data)).not.toMatch(/secret|other.txt|Draft text/);
  expect((await api(previewPath, { notes: 'recent' }, asker.token)).status).toBe(200);
  expect((await api('decisions/task/22/context-preview', {}, asker.token)).status).toBe(403);
  for (const extra of [{ attachments: true }, { run_summaries: true }]) {
    expect((await api(previewPath, extra, asker.token)).status).toBe(403);
    expect((await api('decisions/task/21', { ...agentQuestion, blocking: false, context_options: extra }, asker.token)).status).toBe(403);
  }
  const key = (await issueMcpApiKeyForAgent(db, 31)).apiKey;
  const request = { ...agentQuestion, recipient_agent_id: 32, context_options: { notes: 'all' } };
  await replaceAgentMcpPermissionPolicy(db, 31, ['tasks.write_project_notes','tasks.delegate_requests','tasks.read_active_context']);
  expect((await api('decisions/task/21', request, key)).status).toBe(403);
  await replaceAgentMcpPermissionPolicy(db, 31, ['tasks.write_project_notes','tasks.delegate_requests','tasks.read_project_context']);
  expect((await api('decisions/task/21', request, key)).status).toBe(201);
});

it('refuses an oversized history without clipping or creating a partial request and permits recent notes', async () => {
  await setupRequests();
  await db.exec("INSERT INTO task_notes(tenant_id,task_id,author,content) VALUES(1,21,'operator',repeat('é',100000))");
  await seedNotes(6);
  const context_options = { notes: 'all' };
  expect((await api(previewPath, context_options)).status).toBe(413);
  expect((await api('decisions/task/21', { ...agentQuestion, context_options })).status).toBe(413);
  expect(await db.value('SELECT count(*) FROM task_decisions')).toBe(0);
  expect((await api('decisions/task/21', { ...agentQuestion, context_options: { notes: 'recent' } })).status).toBe(201);
});
