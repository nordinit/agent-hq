import express from 'express';
import type { Server } from 'node:http';
import { getDb } from '../db/client';
import { setupTestDb, teardownTestDb } from '../db/testDb';
import { configureTestWorkflowStatuses } from '../db/testWorkflowStatuses';
import * as dispatch from '../services/dispatchTrigger';
import tasks from './tasks';
import workflows from './workflows';

const rule = { key_fields: ['provider', 'ticket'], check_fields: ['account'] };
const path = (type = 'generic') => `/workflows/types/${type}/task-uniqueness/ticket`;
const fields = { provider: 'a', ticket: '001', account: 'b' };
const task = { workflow_id: 42, task_type: 'ticket', title: 'First', custom_fields: fields };
const reuse = { ...task, on_duplicate: 'reuse' };
let server: Server;
let url: string;
let trigger: jest.SpyInstance;

async function request(path: string, body?: unknown, method = body ? 'POST' : 'GET') {
  const response = await fetch(url + path, { method, body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } });
  return { status: response.status, data: await response.json() as Record<string, unknown> };
}
async function apply(selection = rule) {
  const endpoint = path();
  const preview = await request(endpoint + '/preview', selection);
  expect(preview).toMatchObject({ status: 200, data: { can_apply: true } });
  const result = await request(endpoint, { ...selection, preview_token: preview.data.preview_token }, 'PUT');
  expect(result).toMatchObject({ status: 200, data: { applied: true } });
}

beforeEach(async () => {
  await setupTestDb();
  const db = getDb();
  await db.exec(`
    INSERT INTO tenants (id,name,slug,is_default) VALUES (1,'First','first',1),(2,'Other','other',0);
    INSERT INTO app_settings (key,value) VALUES ('default_tenant_id','1'),('active_tenant_id','1')
      ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value;
    INSERT INTO projects (id,tenant_id,name,description,context_md) VALUES (86,1,'First','',''),(87,2,'Other','','');
    INSERT INTO workflow_types (tenant_id,key,name) VALUES (1,'generic','Generic'),(2,'generic','Other');
    INSERT INTO workflows (id,tenant_id,project_id,name,goal,workflow_type,status)
      VALUES (42,1,86,'A','','generic','active'),(43,1,86,'B','','generic','active'),(44,2,87,'C','','generic','active');
    INSERT INTO workflow_type_task_types (tenant_id,workflow_type_key,task_type) VALUES
      (1,'generic','ticket'),(1,'generic','other'),(2,'generic','ticket');
    INSERT INTO task_field_schemas (tenant_id,workflow_type_key,task_type,schema_json) VALUES
      (1,'generic',NULL,'{"fields":[{"key":"provider"},{"key":"account"}]}'),
      (1,'generic','ticket','{"fields":[{"key":"ticket"},{"key":"notes","type":"textarea"},{"key":"link","type":"url"},
        {"key":"amount","type":"number"},{"key":"enabled","type":"checkbox"},{"key":"kind","type":"select","options":["one","two"]}]}'),
      (2,'generic','ticket','{"fields":[{"key":"unrelated"}]}');
  `);
  for (const id of [42,43]) await configureTestWorkflowStatuses(db, id);
  trigger = jest.spyOn(dispatch, 'triggerDispatch').mockImplementation(() => {});
  const app = express();
  app.use(express.json());
  app.use('/tasks', tasks);
  app.use('/workflows', workflows);
  server = await new Promise<Server>(resolve => {
    const bound = app.listen(0, '127.0.0.1', () => resolve(bound));
  });
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('No test server');
  url = 'http://127.0.0.1:' + addr.port;
});
afterEach(async () => {
  trigger?.mockRestore();
  if (server) await new Promise(resolve => server.close(resolve));
  await teardownTestDb();
});

test('concurrent creates and retries preserve the winner, including after closure', async () => {
  await apply();
  const db = getDb();
  const results = await Promise.all([request('/tasks', reuse), request('/tasks', reuse)]);
  expect(results.map(r => r.status).sort()).toEqual([200, 201]);
  const id = results[0].data.id;
  expect(results[1].data.id).toBe(id);
  expect(results.map(r => r.data.created).sort()).toEqual([false, true]);
  await db.run("UPDATE tasks SET status='done' WHERE id=?", id);
  expect(await request('/tasks', { ...reuse, title: 'Changed' })).toEqual({ status: 200, data: { id, status: 'done', created: false } });
  expect((await request('/tasks', task)).status).toBe(409);
  expect((await request('/tasks', { ...reuse, custom_fields: { ...fields, account: 'other' } })).status).toBe(409);
  expect(await db.all('SELECT title,status FROM tasks')).toEqual([{ title: 'First', status: 'done' }]);
  expect(await db.value("SELECT count(*) FROM task_history WHERE field='created'")).toBe(1);
  expect(trigger).toHaveBeenCalledTimes(1);
});

test('preview rejects duplicates and stale activation, disabling restores normal creation', async () => {
  expect((await request('/tasks', reuse)).status).toBe(400);
  expect((await request('/tasks', task)).status).toBe(201);
  const preview = await request(path()+'/preview', rule);
  expect(preview.data).toMatchObject({ task_count: 1, can_apply: true });
  const other = await request('/tasks', { ...task, custom_fields: { ...fields, account: 'other' } });
  expect(other.status).toBe(201);
  expect((await request(path(), { ...rule, preview_token: preview.data.preview_token }, 'PUT')).status).toBe(409);
  const conflicts = await request(path()+'/preview', rule);
  expect(conflicts.data).toMatchObject({ duplicate_groups: 1, inconsistent_groups: 1, can_apply: false });
  expect((await request(path(), { ...rule, preview_token: conflicts.data.preview_token }, 'PUT')).status).toBe(409);
  await getDb().run('DELETE FROM tasks WHERE id=?', other.data.id);
  await apply();
  expect((await request('/tasks', reuse)).status).toBe(200);
  await apply({ key_fields: [], check_fields: [] });
  expect((await request('/tasks', task)).status).toBe(201);
  expect(await getDb().value('SELECT count(task_key) FROM tasks')).toBe(0);
});

test.each([['link', 'notes'], ['notes', 'link']])('supports long %s keys and %s checks with exact matching', async (key, check) => {
  const values = {
    link: 'https://example.org/' + 'a'.repeat(4096) + '?a=1&b=2',
    notes: 'Line one\n' + 'ü'.repeat(4096) + 'End',
    amount: 1, enabled: false, kind: 'one', ticket: '001',
  };
  const selection = { key_fields: [key, 'amount', 'enabled'], check_fields: [check, 'kind', 'ticket'] };
  const first = await request('/tasks', { ...task, custom_fields: values });
  expect(first.status).toBe(201);
  await apply(selection);
  const retry = (changes = {}) => request('/tasks', { ...reuse, custom_fields: { ...values, ...changes } });
  expect(await retry()).toMatchObject({ status: 200, data: { id: first.data.id, created: false } });
  const changes = { link: values.link.replace('?a=1&b=2', '?b=2&a=1'), notes: values.notes + '\n' };
  const change = (name: string) => ({ [name]: name === 'link' ? changes.link : changes.notes });
  expect((await retry(change(check))).status).toBe(409);
  for (const name of [key, check]) {
    expect((await request('/tasks/' + first.data.id, { custom_fields: { ...values, ...change(name) } }, 'PUT')).status).toBe(409);
  }
  expect((await retry({ link: 'invalid' })).status).toBe(400);
  expect((await retry({ notes: '\n ' })).status).toBe(400);
  expect((await retry(change(key))).status).toBe(201);
  expect((await request(path() + '/preview', { key_fields: [check], check_fields: [key] })).data)
    .toMatchObject({ duplicate_groups: 1, inconsistent_groups: 1, can_apply: false });
});

test('workflow and tenant scope, field validation, immutable edits and conflicting moves', async () => {
  expect((await request(path('missing'))).status).toBe(404);
  expect((await request(path()+'/preview', { key_fields: ['unrelated'] })).status).toBe(400);
  await apply();
  for (const ticket of [undefined, ' ']) {
    expect((await request('/tasks', { ...task, custom_fields: { ...fields, ticket } })).status).toBe(400);
  }
  const first = await request('/tasks', task);
  expect(first.status).toBe(201);
  const endpoint = '/tasks/' + first.data.id;
  for (const change of [{ ticket: '1' }, { account: 'c' }]) {
    expect((await request(endpoint, { custom_fields: { ...fields, ...change } }, 'PUT')).status).toBe(409);
  }
  expect((await request('/tasks', { ...reuse, workflow_id: 43 })).status).toBe(201);
  expect((await request(endpoint, { workflow_id: 43 }, 'PUT')).status).toBe(409);
  expect(await getDb().value("SELECT count(*) FROM task_history WHERE task_id=? AND field <> 'created'", first.data.id)).toBe(0);
  expect((await request('/tasks', { ...reuse, custom_fields: { ...fields, ticket: '1' } })).status).toBe(201);
  await expect(getDb().run("DELETE FROM task_field_schemas WHERE tenant_id=1 AND task_type='ticket'")).rejects.toMatchObject({ code: 'AU002' });
});

test('missing or malformed values block activation and a bulk move cannot create duplicates', async () => {
  const db = getDb();
  const incomplete = await request('/tasks', { ...task, custom_fields: {} });
  await db.run("UPDATE tasks SET custom_fields_json='malformed' WHERE id=?", incomplete.data.id);
  expect((await request(path()+'/preview', rule)).data).toMatchObject({
    invalid_count: 1, example_ids: [incomplete.data.id], can_apply: false,
  });
  await db.run('DELETE FROM tasks WHERE id=?', incomplete.data.id);
  await apply();
  expect((await request('/tasks', task)).status).toBe(201);
  expect((await request('/tasks', { ...task, workflow_id: 43 })).status).toBe(201);
  expect((await request('/tasks', { ...task, workflow_id: 43, custom_fields: { ...fields, ticket: '002' } })).status).toBe(201);
  await expect(db.run('UPDATE tasks SET workflow_id=42 WHERE workflow_id=43')).rejects.toMatchObject({
    code: '23505', constraint: 'uq_tasks_configured_key',
  });
  expect(await db.value('SELECT count(*) FROM tasks WHERE workflow_id=43 AND task_key IS NOT NULL')).toBe(2);
});

test('recurring templates and unique task types cannot overlap in either direction', async () => {
  const db = getDb();
  await db.run(`INSERT INTO recurring_task_series (tenant_id,project_id,workflow_id,task_type,title_template,
    story_points,status_on_create,schedule_expression,timezone) VALUES (1,86,42,'ticket','Check',1,'todo','0 * * * *','UTC')`);
  expect((await request(path()+'/preview', rule)).status).toBe(409);
  await db.run('UPDATE recurring_task_series SET enabled=0');
  await apply();
  await expect(db.run('UPDATE recurring_task_series SET enabled=1')).rejects.toMatchObject({ code: 'AU002' });
  await db.run("UPDATE recurring_task_series SET task_type='other', enabled=1");
});

test('a changed rule backfills closed tasks and a hard delete releases the key', async () => {
  const db = getDb();
  const first = await request('/tasks', task);
  await db.run("UPDATE tasks SET status='done'");
  await apply();
  await apply({ key_fields: ['ticket'], check_fields: [] });
  const retry = { ...reuse, custom_fields: { ...fields, provider: 'elsewhere', account: 'new' } };
  expect((await request('/tasks', retry)).data).toEqual({ id: first.data.id, status: 'done', created: false });
  await db.run('DELETE FROM tasks WHERE id=?', first.data.id);
  expect((await request('/tasks', retry)).status).toBe(201);
});

test('one rule covers existing and future workflows with independent keys and no tenant crossover', async () => {
  const db = getDb();
  const first = await request('/tasks', task);
  const second = await request('/tasks', { ...task, workflow_id: 43, custom_fields: { ...fields, account: 'another' } });
  const preview = await request(path()+'/preview', rule);
  expect(preview.data).toMatchObject({ workflow_count: 2, task_count: 2, can_apply: true, duplicate_groups: 0 });
  await apply();
  expect((await request('/workflows/types/generic/task-uniqueness')).data).toEqual([{ task_type: 'ticket', ...rule }]);
  expect((await request('/tasks', reuse)).data.id).toBe(first.data.id);
  expect((await request('/tasks', { ...reuse, workflow_id: 43 })).status).toBe(409);
  expect((await request('/tasks', { ...reuse, workflow_id: 43, custom_fields: { ...fields, account: 'another' } })).data.id).toBe(second.data.id);
  expect(await db.value('SELECT count(*) FROM task_uniqueness_rules WHERE workflow_id=44')).toBe(0);
  await db.run("INSERT INTO workflows (id,tenant_id,project_id,name,goal,workflow_type,status) VALUES (45,1,86,'D','','generic','active')");
  await configureTestWorkflowStatuses(db, 45);
  const next = await request('/tasks', { ...reuse, workflow_id: 45 });
  expect(next.status).toBe(201);
  expect((await request('/tasks', { ...reuse, workflow_id: 45 })).data.id).toBe(next.data.id);
  await apply({ key_fields: [], check_fields: [] });
  expect(await db.value('SELECT count(task_key) FROM tasks')).toBe(0);
});

test('rules can be defined before workflows exist and adding a workflow invalidates a preview', async () => {
  const db = getDb();
  await db.run("UPDATE workflows SET workflow_type='unconfigured' WHERE tenant_id=1");
  const preview = await request(path()+'/preview', rule);
  expect(preview.data).toMatchObject({ workflow_count: 0, can_apply: true });
  await db.run("UPDATE workflows SET workflow_type='generic' WHERE id=42");
  expect((await request(path(), { ...rule, preview_token: preview.data.preview_token }, 'PUT')).status).toBe(409);
  await db.run("UPDATE workflows SET workflow_type='unconfigured' WHERE id=42");
  await apply();
  expect((await request(path())).data).toMatchObject(rule);
  await expect(db.run("DELETE FROM task_field_schemas WHERE tenant_id=1 AND task_type='ticket'")).rejects.toMatchObject({ code: 'AU002' });
});
