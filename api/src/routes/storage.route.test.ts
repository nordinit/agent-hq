import express from 'express';
import type { Server } from 'node:http';
import { setupTestDb, teardownTestDb } from '../db/testDb';
import { getDb } from '../db/client';
import { authenticateTestApiRequest } from '../lib/testApiAuth';
import { authorizeMcpApiRequestIfPresent, issueMcpApiKeyForAgent } from '../lib/mcpApiAuth';
import { sensitiveOperation } from '../domains/access/operations';
import storageRouter from './storage';
import { defaults } from '../domains/storage/policy';
import { digest, sessionPrefix } from '../domains/people/accounts';
import { scheduleStorageScan, runInventory, startInventory } from '../domains/storage/jobs';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

let server: Server;
let base: string, token: string, scoped: string, temp: string;
const named = sessionPrefix + 'fixture';
const oldConfig = process.env.AGENT_HQ_STORAGE_CONFIG;
beforeEach(async () => {
  const db = await setupTestDb();
  temp = await fs.mkdtemp(path.join(os.tmpdir(), 'storage-route-'));
  await fs.mkdir(path.join(temp, 'metadata'));
  await fs.writeFile(path.join(temp, 'metadata', 'secret-name.dump'), 'private data');
  process.env.AGENT_HQ_STORAGE_CONFIG = path.join(temp, 'config.json');
  await fs.writeFile(
    process.env.AGENT_HQ_STORAGE_CONFIG,
    JSON.stringify({ roots: { backups: path.join(temp, 'metadata') } }),
  );
  await db.run("INSERT INTO tenants(id,name,slug,is_default) VALUES(1,'One','one',1)");
  await db.run(
    "INSERT INTO app_settings(key,value) VALUES('default_tenant_id','1'),('active_tenant_id','1')",
  );
  await db.run("INSERT INTO agents(id,tenant_id,name,session_key,enabled) VALUES(1,1,'test','test',1)");
  token = (await issueMcpApiKeyForAgent(db, 1, 'admin', 'admin')).apiKey;
  scoped = (await issueMcpApiKeyForAgent(db, 1, 'scoped')).apiKey;
  await db.run(`INSERT INTO people(id,tenant_id,name,email,owner,tenant_operator,password_hash)
    VALUES(8,1,'Operator','operator@example.org',true,true,'fixture')`);
  await db.run(
    `INSERT INTO person_sessions(token_hash,person_id,expires_at)
    VALUES(?,8,now()+interval '1 hour') RETURNING person_id`,
    digest(named),
  );
  const app = express();
  app.use(express.json());
  app.use('/api/v1', authenticateTestApiRequest());
  app.use('/api/v1', authorizeMcpApiRequestIfPresent);
  app.use('/api/v1/settings/storage', storageRouter);
  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No test port');
  base = 'http://127.0.0.1:' + address.port + '/api/v1/settings/storage/';
});
afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await teardownTestDb();
  if (oldConfig === undefined) delete process.env.AGENT_HQ_STORAGE_CONFIG;
  else process.env.AGENT_HQ_STORAGE_CONFIG = oldConfig;
  await fs.rm(temp, { recursive: true, force: true });
});

async function call(
  route: string,
  method = 'GET',
  payload?: unknown,
  credential = process.env.AGENT_HQ_OPERATOR_TOKEN!,
) {
  const response = await fetch(base + route, {
    method,
    headers: { authorization: 'Bearer ' + credential, 'content-type': 'application/json' },
    body: payload === undefined ? undefined : JSON.stringify(payload),
  });
  return { status: response.status, data: (await response.json()) as any };
}

it('protects inventory and policy from named operators and scoped and admin agents', async () => {
  for (const [verb, route] of [
    ['GET', 'overview'],
    ['GET', 'jobs'],
    ['GET', 'jobs/1'],
    ['GET', 'policy'],
    ['POST', 'scans'],
    ['POST', 'previews'],
    ['PUT', 'policy'],
  ]) {
    expect(sensitiveOperation(verb, '/settings/storage/' + route)).not.toBeNull();
    for (const credential of [token, scoped, named]) {
      expect((await call(route, verb, undefined, credential)).status).toBe(403);
    }
  }
});

it('serializes revisions, validates writes and never starts a job on save', async () => {
  const current = (await call('policy')).data;
  expect(current.policy).toEqual(defaults);
  expect((await call('policy', 'PUT', { ...current, policy: { ...defaults, path: '/tmp' } })).status).toBe(
    400,
  );
  const edits = await Promise.all(
    [48, 72].map((failedHours) =>
      call('policy', 'PUT', { revision: current.revision, policy: { ...defaults, failedHours } }),
    ),
  );
  expect(edits.map((r) => r.status).sort()).toEqual([200, 409]);
  expect((await call('jobs')).data.jobs).toHaveLength(0);
  expect((await call('policy')).data.revision).toBe(current.revision + 1);
});

it('runs a metadata preview, redacts host paths, and offers no execution operation', async () => {
  expect((await call('scans', 'POST', { root: '/' })).status).toBe(400);
  const job = await call('previews', 'POST', {});
  expect(job.status).toBe(202);
  let result = await call('jobs/' + job.data.id);
  for (let i = 0; i < 100 && result.data.job.status === 'running'; i++) {
    await new Promise((r) => setTimeout(r, 20));
    result = await call('jobs/' + job.data.id);
  }
  expect(result.data.job.status).toBe('completed');
  expect(result.data.items).toHaveLength(1);
  expect(result.data.items[0].review).toBe(false);
  expect(JSON.stringify(result.data)).not.toContain('secret-name');
  expect(JSON.stringify(result.data)).not.toContain(temp);
  expect((await call('overview')).data.latest.id).toBe(job.data.id);
  expect(await fs.readFile(path.join(temp, 'metadata', 'secret-name.dump'), 'utf8')).toBe('private data');
  expect(
    (
      await fetch(base + 'plans/1/execute', {
        method: 'POST',
        headers: { authorization: 'Bearer ' + process.env.AGENT_HQ_OPERATOR_TOKEN },
      })
    ).status,
  ).toBe(404);
});

it('runs at most one scheduled scan on the same local day', async () => {
  const now = new Date('2026-01-01T08:00:00Z');
  const edited = await call('policy', 'PUT', {
    revision: 0,
    policy: { ...defaults, nightly: true, time: '03:00', timeZone: 'America/New_York' },
  });
  expect(edited.status).toBe(200);
  await Promise.all([scheduleStorageScan(getDb(), now), scheduleStorageScan(getDb(), now)]);
  expect((await call('jobs')).data.jobs).toHaveLength(1);
});

it('previews a draft without saving it or accepting host inputs', async () => {
  const draft = { ...defaults, failedHours: 500 };
  expect((await call('previews', 'POST', { revision: 1, policy: draft })).status).toBe(409);
  expect((await call('previews', 'POST', { revision: 0, policy: { ...draft, root: '/etc' } })).status).toBe(
    400,
  );
  const job = await call('previews', 'POST', { revision: 0, policy: draft });
  expect(job.status).toBe(202);
  for (let i = 0; i < 100 && !(await call('overview')).data.latest; i++) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  expect((await call('overview')).data.latest.draft).toEqual(draft);
  expect((await call('policy')).data).toEqual({ revision: 0, policy: defaults });
});

it('rejects concurrent jobs, honours cancellation, and recovers from a dead worker', async () => {
  const db = getDb();
  const first = (await startInventory(db, 'preview'))!;
  expect((await call('scans', 'POST', {})).status).toBe(409);
  expect((await call('jobs/' + first.id + '/cancel', 'POST', {})).status).toBe(200);
  await runInventory(db, first.id);
  expect((await call('jobs/' + first.id)).data.job.status).toBe('cancelled');
  const dead = (await startInventory(db, 'scan'))!;
  await db.run("UPDATE storage_jobs SET heartbeat_at=now()-interval '11 minutes' WHERE id=?", dead.id);
  const next = (await startInventory(db, 'scan'))!;
  expect((await call('jobs/' + dead.id)).data.job.status).toBe('interrupted');
  await runInventory(db, dead.id);
  await runInventory(db, next.id);
  expect((await call('overview')).data.latest.id).toBe(next.id);
});

it('omits references belonging to other tenants and limits detailed history', async () => {
  const db = getDb();
  const first = (await startInventory(db, 'scan'))!;
  await runInventory(db, first.id);
  const info = { tenantId: 2, taskId: 11, agentId: 8, instanceId: 33, failure: 'timeout' };
  await db.run(
    'UPDATE storage_items SET item=item || ?::jsonb WHERE job_id=?',
    JSON.stringify(info),
    first.id,
  );
  const [item] = (await call('jobs/' + first.id)).data.items;
  for (const key of Object.keys(info)) expect(item).not.toHaveProperty(key);
  for (const filter of ['agent=8', 'failure=timeout']) {
    expect((await call('jobs/' + first.id + '?' + filter)).data.items).toHaveLength(0);
  }
  for (let i = 0; i < 2; i++) await runInventory(db, (await startInventory(db, 'scan'))!.id);
  expect((await call('jobs/' + first.id)).data.items).toHaveLength(0);
  expect((await call('jobs')).data.jobs).toHaveLength(3);
});
