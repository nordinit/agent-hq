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
import { runInventory, startInventory } from '../domains/storage/jobs';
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
    ['GET', 'policy'],
    ['POST', 'scans'],
    ['PUT', 'policy'],
  ]) {
    expect(sensitiveOperation(verb, '/settings/storage/' + route)).not.toBeNull();
    for (const credential of [token, scoped, named]) {
      expect((await call(route, verb, undefined, credential)).status).toBe(403);
    }
  }
});

it('validates all retention periods and uses revision checks without starting jobs', async () => {
  const current = (await call('policy')).data;
  expect(current.policy).toEqual(defaults);
  expect((await call('policy', 'PUT', { ...current, policy: { ...defaults, nightly: true } })).status).toBe(
    400,
  );
  const edits = await Promise.all(
    [5, 30].map((backupDays) =>
      call('policy', 'PUT', {
        revision: 0,
        policy: { ...defaults, sessionDays: 10, backupDays, backupWeeks: 8, backupMonths: 12 },
      }),
    ),
  );
  expect(edits.map((r) => r.status).sort()).toEqual([200, 409]);
  const saved = (await call('policy')).data;
  expect(saved).toEqual(edits.find((r) => r.status === 200)?.data);
  expect(saved.policy).toMatchObject({ sessionDays: 10, backupWeeks: 8, backupMonths: 12 });
  expect(await getDb().value('SELECT count(*) FROM storage_jobs')).toBe(0);
  const scriptHost = process.env.AGENT_HQ_STORAGE_HOST_ID || os.hostname();
  expect(
    await getDb().value(
      `SELECT policy->>'backupDays' FROM core.storage_policies
    WHERE host=left(encode(sha256(convert_to(?, 'UTF8')), 'hex'), 24) ORDER BY revision DESC LIMIT 1`,
      scriptHost,
    ),
  ).toBe(String(saved.policy.backupDays));
});

it('measures only usage and does not retain details or return legacy reports', async () => {
  expect((await call('scans', 'POST', { root: '/' })).status).toBe(400);
  const db = getDb();
  const old = (await startInventory(db))!;
  await db.run(
    "UPDATE storage_jobs SET status='completed', summary=?::jsonb WHERE id=?",
    JSON.stringify({ roots: [{ category: 'releases', bytes: 99 }] }),
    old.id,
  );
  expect((await call('overview')).data.usage).toBeNull();
  expect((await call('scans', 'POST', {})).status).toBe(202);
  let data = (await call('overview')).data;
  for (let i = 0; i < 100 && data.running; i++) {
    await new Promise((r) => setTimeout(r, 20));
    data = (await call('overview')).data;
  }
  expect(data.failed).toBe(false);
  expect(data.usage.backups.bytes).toBeGreaterThan(0);
  expect(data.usage.sessions.bytes).toBeNull();
  expect(data).not.toHaveProperty('tasks');
  expect(JSON.stringify(data)).not.toMatch(/secret-name|releases|private data/);
  expect(JSON.stringify(data)).not.toContain(temp);
  expect(await db.value('SELECT count(*) FROM storage_items')).toBe(0);
  expect(await fs.readFile(path.join(temp, 'metadata', 'secret-name.dump'), 'utf8')).toBe('private data');
  for (const [method, route] of [
    ['GET', 'jobs'],
    ['GET', 'jobs/1'],
    ['POST', 'previews'],
    ['POST', 'plans/1/execute'],
  ]) {
    expect(
      (
        await fetch(base + route, {
          method,
          headers: { authorization: 'Bearer ' + process.env.AGENT_HQ_OPERATOR_TOKEN },
        })
      ).status,
    ).toBe(404);
  }
});

it('shares concurrent refreshes and recovers after an interrupted scan', async () => {
  const db = getDb();
  const first = (await startInventory(db))!;
  expect((await call('scans', 'POST', {})).status).toBe(202);
  expect(await db.value('SELECT count(*) FROM storage_jobs')).toBe(1);
  await db.run("UPDATE storage_jobs SET heartbeat_at=now()-interval '11 minutes' WHERE id=?", first.id);
  expect((await call('overview')).data.failed).toBe(true);
  const next = (await startInventory(db))!;
  await Promise.all([runInventory(db, first.id), runInventory(db, next.id), runInventory(db, next.id)]);
  expect(await db.value("SELECT count(*) FROM storage_jobs WHERE status='completed'")).toBe(1);
  expect((await call('overview')).data.failed).toBe(false);
});
