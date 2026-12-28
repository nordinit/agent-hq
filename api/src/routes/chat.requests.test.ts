import express from 'express';
import type { AddressInfo } from 'node:net';
import type { Db } from '../db/adapter/types';
import { setupTestDb, teardownTestDb } from '../db/testDb';
import { listChatSessions, listRuntimeChatMessages } from '../domains/chat/sessions';
import chatRouter from './chat';
import instancesRouter from './instances';
import sessionsRouter from './sessions';

let db: Db;

beforeEach(async () => {
  db = await setupTestDb();
  await db.exec(`
    INSERT INTO tenants(id,name,slug,is_default) VALUES (1,'Team','team',1),(2,'Private','private',0);
    INSERT INTO app_settings(key,value) VALUES('default_tenant_id','1'),('active_tenant_id','1');
    INSERT INTO projects(id,tenant_id,name) VALUES (7,1,'Sales'),(8,1,'Other');
    INSERT INTO workflows(id,tenant_id,project_id,name) VALUES (10,1,7,'Leads');
    INSERT INTO tasks(id,tenant_id,title,project_id,workflow_id) VALUES (21,1,'Sales report',7,10);
    INSERT INTO agents(id,tenant_id,project_id,name,session_key,runtime_type) VALUES (31,1,7,'Atlas','agent:atlas:main','codex');
    INSERT INTO agent_additional_projects(tenant_id,agent_id,project_id) VALUES (1,31,8) ON CONFLICT DO NOTHING;
    INSERT INTO job_instances(id,tenant_id,agent_id,status,run_stage,durable_run_id,session_key)
      VALUES (51,1,31,'failed','request','request-first',NULL),(52,1,31,'done','request','request-second','run:52:request-second');
    INSERT INTO task_decisions(id,tenant_id,task_id,kind,prompt,requested_by,recipient_agent_id,responding_instance_id)
      VALUES (41,1,21,'question','What failed?','operator',31,51),(42,1,21,'question','What changed?','operator',31,52);
    INSERT INTO chat_messages(id,tenant_id,agent_id,instance_id,durable_run_id,session_key,role,content,timestamp,event_type)
      VALUES ('prompt',1,31,52,'request-second','run:52:request-second','user','What changed?','2026-12-28 05:00:00','text'),
             ('reply',1,31,52,'request-second','run:52:request-second','assistant','Two leads','2026-12-28 05:00:02','text');
  `);
});
afterEach(async () => { await teardownTestDb(); });

async function api(path: string, body?: object) {
  const app = express();
  app.use(express.json());
  app.use('/chat', chatRouter);
  app.use('/instances', instancesRouter);
  app.use('/sessions', sessionsRouter);
  const server = app.listen(0, '127.0.0.1');
  try {
    await new Promise<void>(resolve => server.once('listening', resolve));
    const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
    const response = await fetch(url + path, {
      method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json', Connection: 'close' },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: response.status, data: await response.json() as any };
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}

it('shows requests before the first event, with tenant and source project isolation even for a shared agent', async () => {
  const filters = { agent_id: 31, tenantId: 1, project_id: 7, sharedDirectChats: true };
  const sessions = await listChatSessions(db, filters);
  expect(sessions).toHaveLength(2);
  expect(sessions).toEqual(expect.arrayContaining([
    expect.objectContaining({ request_id: 41, source_task_id: 21, project_id: 7, instance_id: 51, run_status: 'failed', request_prompt: 'What failed?' }),
    expect.objectContaining({ request_id: 42, source_task_id: 21, project_id: 7, instance_id: 52, run_status: 'done', message_count: 2 }),
  ]));
  expect(await listChatSessions(db, { ...filters, tenantId: 2 })).toEqual([]);
  expect(await listChatSessions(db, { ...filters, project_id: 8 })).toEqual([]);
  expect(await listChatSessions(db, { ...filters, agent_id: 99 })).toEqual([]);
  expect(await listChatSessions(db, { ...filters, limit: 1, offset: 1 })).toEqual([sessions[1]]);
  expect((await api('/instances?project_id=7&agent_id=31')).data).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: 51, request_id: 41, source_task_id: 21, task_id: null, run_stage: 'request', project_id: 7 }),
  ]));
  expect((await api('/instances?project_id=8&agent_id=31')).data).toEqual([]);
});

it('uses canonical transcripts, keeps one Chat row per question and never resumes the direct thread', async () => {
  const session = await api('/sessions/import/instance/52', {});
  expect(session.data).toMatchObject({ instance_id: 52, task_id: null, project_id: 7 });
  const rows = await api('/sessions/' + session.data.id + '/messages');
  expect(rows.data.map((r: {content: string}) => r.content)).toEqual(['What changed?', 'Two leads']);
  const history = await api('/chat/sessions?project_id=7&instance_id=52');
  expect(history.data).toHaveLength(1);
  expect(history.data[0]).toMatchObject({ request_id: 42, run_stage: 'request', source_task_title: 'Sales report' });
  expect(await listChatSessions(db, { tenantId: 1, project_id: 8, sharedDirectChats: true })).toEqual([]);
  const failed = await api('/sessions/import/instance/51', {});
  expect(failed.data).toMatchObject({ status: 'failed', project_id: 7 });
  expect((await api('/sessions/' + failed.data.id + '/messages')).data).toEqual([
    expect.objectContaining({ role: 'system', event_type: 'error', content: expect.stringContaining('Question #41') }),
  ]);
  expect((await api('/chat/instances/52/send', { message: 'continue' })).status).toBe(409);
  expect(await listRuntimeChatMessages(db, 31, { tenantId: 1 })).toEqual([]);
  expect(await db.value('SELECT count(*) FROM chat_messages')).toBe(2);
  expect(await db.value('SELECT count(*) FROM job_instances')).toBe(2);
});
