import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import type { Db } from '../../db/adapter/types';
import { setupTestDb, teardownTestDb } from '../../db/testDb';
import { inventory, type hostConfig } from './inventory';
import { defaults, storedPolicy, validatePolicy } from './policy';

let db: Db;
let base: string;
let roots: Awaited<ReturnType<typeof hostConfig>>['roots'];
const measure = () => inventory(db, { roots }, async () => {});
beforeEach(async () => {
  base = await fs.mkdtemp(path.join(os.tmpdir(), 'storage-preview-'));
  db = await setupTestDb();
  roots = {
    sessions: path.join(base, 'projects'),
    workspaces: path.join(base, 'tasks'),
    databaseBackups: path.join(base, 'daily'),
    backups: path.join(base, 'backups'),
  };
  await fs.mkdir(path.join(roots.sessions!, 'private-project-name'), { recursive: true });
  await db.run("INSERT INTO tenants (id,name,slug,is_default) VALUES (1,'Agency','agency',1)");
  await db.run("INSERT INTO projects (id,tenant_id,name) VALUES (1,1,'Project')");
  await db.run("INSERT INTO workflows (id,tenant_id,name,project_id) VALUES (1,1,'Workflow',1)");
  await db.run("INSERT INTO agents (id,tenant_id,session_key,name) VALUES (1,1,'fixture','Agent')");
  await db.run(
    "INSERT INTO tasks (id,tenant_id,title,workflow_id,project_id) VALUES (1,1,'Sensitive task title',1,1)",
  );
});
afterEach(async () => {
  await fs.rm(base, { recursive: true, force: true });
  await teardownTestDb();
});

async function session(statuses: string[]) {
  const id = randomUUID();
  const file = path.join(roots.sessions!, 'private-project-name', id + '.jsonl');
  await fs.writeFile(file, 'private transcript');
  await fs.utimes(file, 1, 1);
  for (const status of statuses) {
    await db.run(
      `INSERT INTO job_instances (tenant_id, task_id, agent_id, session_key, status, completed_at, failure_code)
      VALUES (1,1,1,?,?,'2020-05-04 00:00:00','missing_required_outcome')`,
      'claude-code:' + id,
      status,
    );
  }
  return { file, id };
}

it('counts all usage and limits retention estimates to inactive sessions without exposing source data', async () => {
  for (let i = 0; i < 7; i++) await session(['failed']);
  await session(['done', 'failed']);
  await session(['failed', 'running']);
  const unmatched = await session([]);
  const done = await session(['done']);
  const bytes = (await fs.stat(done.file)).blocks * 512;
  const read = jest.spyOn(fs, 'readFile');
  try {
    const result = await measure();
    expect(read.mock.calls.some(([file]) => String(file).includes(base))).toBe(false);
    expect(result.sessions.bytes).toBe(bytes * 11);
    expect(Object.values(result.sessions.ages).reduce((a, b) => a + b, 0)).toBe(bytes);
    for (const secret of [
      base,
      unmatched.id,
      done.id,
      'private-project-name',
      'Sensitive task title',
      'private transcript',
    ]) {
      expect(JSON.stringify(result)).not.toContain(secret);
    }
  } finally {
    read.mockRestore();
  }
  expect(await fs.readFile(unmatched.file, 'utf8')).toBe('private transcript');
});

it('uses activity in same-ID directories and protects unresolved decisions and missing transcripts', async () => {
  for (let i = 0; i < 3; i++) await session(['failed']);
  const done = await session(['failed']);
  for (let i = 0; i < 3; i++) await session(['failed']);
  const toolDir = done.file.slice(0, -6);
  await fs.mkdir(toolDir);
  await fs.writeFile(path.join(toolDir, 'tool'), 'recent');
  expect((await measure()).sessions.ages).toEqual({});
  await fs.utimes(path.join(toolDir, 'tool'), 1, 1);
  await fs.utimes(toolDir, 1, 1);
  expect(Object.keys((await measure()).sessions.ages)).toHaveLength(1);
  await fs.unlink(done.file);
  expect((await measure()).sessions.ages).toEqual({});
  await session(['failed']);
  await db.run(
    "INSERT INTO task_decisions(tenant_id,task_id,kind,prompt,requested_by) VALUES(1,1,'question','Review','user:1')",
  );
  expect((await measure()).sessions.ages).toEqual({});
});

it('combines backups without double counting without treating age as proof of eligibility', async () => {
  await fs.mkdir(roots.databaseBackups!);
  await fs.mkdir(roots.backups!);
  const first = path.join(roots.databaseBackups!, 'agent-hq-pg_2025-01-01_02-00.dump');
  const second = path.join(roots.databaseBackups!, 'agent-hq-pg_2025-01-02_02-00.dump');
  const manual = path.join(roots.backups!, 'rollback.dump');
  for (const file of [first, second, manual]) {
    await fs.writeFile(file, 'contents');
    await fs.utimes(file, file === second ? 2 : 1, file === second ? 2 : 1);
  }
  const bytes = (await fs.stat(first)).blocks * 512;
  const { backups } = await measure();
  expect(backups.bytes).toBe(bytes * 3);
  expect(backups.ages).toEqual({});
  roots.backups = roots.databaseBackups;
  expect((await measure()).backups.bytes).toBe(bytes * 2);
  expect(await fs.readFile(first, 'utf8')).toBe('contents');
});

it('ignores legacy release paths entirely and only measures workspace bytes', async () => {
  const tree = path.join(roots.workspaces!, 'agent', 'task-1');
  await fs.mkdir(tree, { recursive: true });
  const file = path.join(tree, 'file');
  await fs.writeFile(file, 'intact');
  await fs.symlink(base, path.join(tree, 'outside'));
  const releases = path.join(base, 'releases');
  await fs.mkdir(releases);
  Object.assign(roots, { releases });
  const opendir = jest.spyOn(fs, 'opendir');
  try {
    const usage = await measure();
    expect(Object.keys(usage).sort()).toEqual(['backups', 'sessions', 'workspaces']);
    expect(usage.workspaces).toEqual({ bytes: (await fs.stat(file)).blocks * 512, ages: {}, skipped: 1 });
    expect(usage.backups.bytes).toBeNull();
    expect(opendir.mock.calls.some(([name]) => String(name).endsWith('/releases'))).toBe(false);
  } finally {
    opendir.mockRestore();
  }
  const moved = await inventory(db, { roots, devices: { workspaces: 'changed' } }, async () => {});
  expect(moved.workspaces.bytes).toBeNull();
  expect(await fs.readFile(file, 'utf8')).toBe('intact');
});

it('validates all retention periods and maps previous policies conservatively', () => {
  expect(validatePolicy(defaults)).toEqual(defaults);
  expect(storedPolicy({ failedHours: 49, successDays: 2, releaseDays: 7, nightly: true })).toEqual({
    ...defaults,
    sessionDays: 3,
    backupDays: 7,
  });
  expect(storedPolicy({ sessionDays: 9, backupDays: 21 })).toEqual({
    sessionDays: 9,
    backupDays: 21,
    backupWeeks: 4,
    backupMonths: 6,
  });
  for (const patch of [
    { backupWeeks: 0 },
    { backupMonths: null },
    { backupMonths: 289 },
    { backupWeeks: 1253 },
    { root: '/' },
    { nightly: true },
    { releaseDays: 7 },
    { workspaceHours: 72 },
    { sessionDays: 0 },
    { sessionDays: 1.3 },
    { backupDays: '30' },
    { backupDays: 8761 },
  ]) {
    expect(() => validatePolicy({ ...defaults, ...patch })).toThrow();
  }
  expect(() => validatePolicy({ sessionDays: 5 })).toThrow();
});
