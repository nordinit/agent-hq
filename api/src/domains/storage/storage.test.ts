import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import type { Db } from '../../db/adapter/types';
import { setupTestDb, teardownTestDb } from '../../db/testDb';
import { inventory, type Roots } from './inventory';
import { defaults, validatePolicy } from './policy';

let db: Db;
let base: string;
let roots: Roots;
beforeEach(async () => {
  base = await fs.mkdtemp(path.join(os.tmpdir(), 'storage-preview-'));
  db = await setupTestDb();
  roots = {
    sessions: path.join(base, 'projects'),
    workspaces: path.join(base, 'tasks'),
    releases: path.join(base, 'releases'),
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

it('groups all turns, retains examples, and never reads or changes transcript contents', async () => {
  for (let i = 0; i < 7; i++) await session(['failed']);
  await session(['done', 'failed']);
  await session(['failed', 'running']);
  const unmatched = await session([]);
  const read = jest.spyOn(fs, 'readFile');
  try {
    const result = await inventory(db, roots, defaults, async () => {});
    expect(read.mock.calls.some(([file]) => String(file).includes(base))).toBe(false);
    expect(result.items.filter((item) => item.reason === 'example')).toHaveLength(6);
    expect(result.items.filter((item) => item.review)).toHaveLength(1);
    expect(result.items.map((i) => i.reason)).toEqual(
      expect.arrayContaining(['mixed', 'active', 'unmatched']),
    );
    for (const secret of [
      base,
      unmatched.id,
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

it('leaves local artifacts intact, skips links, detects unavailable storage and prevents double counting', async () => {
  const tree = path.join(roots.workspaces!, 'agent', 'task-1');
  await fs.mkdir(path.join(tree, 'node_modules'), { recursive: true });
  await fs.writeFile(path.join(tree, 'package.json'), '{}');
  await fs.writeFile(path.join(tree, 'node_modules', 'keep'), 'intact');
  await fs.writeFile(path.join(base, 'outside'), 'secret'.repeat(10000));
  await fs.symlink(base, path.join(tree, 'outside-link'));
  roots.releases = roots.sessions;
  const result = await inventory(db, roots, defaults, async () => {});
  expect(result.roots.find((r) => r.category === 'backups')?.state).toBe('unavailable');
  expect(result.roots.filter((r) => r.state === 'overlap')).toHaveLength(1);
  const workspace = result.items.find((i) => i.category === 'workspaces')!;
  expect(workspace.review).toBe(false);
  expect(workspace.bytes).toBeLessThan(60000);
  expect(await fs.readFile(path.join(tree, 'node_modules', 'keep'), 'utf8')).toBe('intact');
});

it('rejects paths, execution switches and invalid policy limits', () => {
  expect(validatePolicy(defaults)).toEqual(defaults);
  for (const patch of [
    { root: '/' },
    { delete: true },
    { failedHours: 0 },
    { time: '24:99' },
    { timeZone: 'unknown' },
    { warningGiB: 10, criticalGiB: 15 },
    { previewGiB: 1.5 },
  ]) {
    expect(() => validatePolicy({ ...defaults, ...patch })).toThrow();
  }
});

it('bundles same-ID tool files and protects orphan directories and linked transcripts', async () => {
  const sample = await session(['failed']);
  const folder = sample.file.slice(0, -6);
  await fs.mkdir(folder);
  await fs.writeFile(path.join(folder, 'result'), 'tool payload');
  const inspect = async () => (await inventory(db, roots, defaults, async () => {})).items;
  expect((await inspect())[0].files).toBe(2);
  await fs.unlink(sample.file);
  expect((await inspect())[0].reason).toBe('incomplete');
  await fs.symlink(path.join(folder, 'result'), sample.file);
  expect((await inspect())[0].reason).toBe('incomplete');
});

it('protects all releases, reports drift and rejects a changed volume', async () => {
  await fs.mkdir(roots.releases!);
  await fs.writeFile(path.join(roots.releases!, 'abcdef01-local'), 'fixture');
  const config = { roots, targets: { api: 'abcdef01', ui: '12345678' } };
  const result = await inventory(db, roots, defaults, async () => {}, config);
  expect(result.targets.state).toBe('drift');
  expect(result.items[0]).toMatchObject({ reason: 'deployment', review: false });
  const moved = await inventory(db, roots, defaults, async () => {}, {
    roots,
    devices: { releases: 'changed' },
  });
  expect(moved.roots.find((r) => r.category === 'releases')?.state).toBe('device_changed');
  expect(moved.items).toHaveLength(0);
});

it('only projects generated bytes for idle terminal tasks and leaves even a stale lease intact', async () => {
  await db.run(
    "INSERT INTO task_statuses(name,label,color,terminal) VALUES ('finished','Finished','green',1)",
  );
  const task = path.join(roots.workspaces!, 'agent', 'task-1');
  const build = path.join(task, '.next');
  const lock = path.join(path.dirname(task), '.task-1.agent-hq-lock');
  await fs.mkdir(build, { recursive: true });
  for (const file of [path.join(build, 'output'), path.join(task, 'source')]) {
    await fs.writeFile(file, 'fixture');
    await fs.utimes(file, 1, 1);
  }
  await fs.utimes(build, 1, 1);
  await fs.utimes(task, 1, 1);
  const workspace = async () =>
    (await inventory(db, roots, defaults, async () => {})).items.find((item) => item.taskId === 1)!;
  expect((await workspace()).reason).toBe('nonterminal');
  await db.run("UPDATE tasks SET status='finished' WHERE id=1");
  const idle = await workspace();
  expect(idle.reviewBytes).toBeGreaterThan(0);
  expect(idle.reviewBytes).toBeLessThan(idle.bytes);
  await fs.writeFile(lock, '');
  await fs.utimes(lock, 1, 1);
  expect(await workspace()).toMatchObject({ review: false, reason: 'leased' });
  expect(await fs.readFile(lock, 'utf8')).toBe('');
});

it('excludes every turn on a task with an unresolved decision', async () => {
  await db.run(
    "INSERT INTO task_decisions(tenant_id,task_id,kind,prompt,requested_by) VALUES(1,1,'question','Review','user:1')",
  );
  for (let i = 0; i < 8; i++) await session(['failed']);
  const { items } = await inventory(db, roots, defaults, async () => {});
  expect(items).toHaveLength(8);
  expect(
    items.every(
      (item) => item.reason === 'pending_review' && !item.review && !Object.hasOwn(item, 'session'),
    ),
  ).toBe(true);
});

it('caps previews without hiding the scan total', async () => {
  await session(['done']);
  const policy = { ...defaults, includeSuccessful: true, previewGiB: 1 };
  const original = fs.lstat;
  const fake = jest.spyOn(fs, 'lstat').mockImplementation(async (filename) => {
    const stat = await original(filename);
    if (String(filename).endsWith('.jsonl')) stat.blocks = 4 * 1024 * 1024;
    return stat;
  });
  try {
    const scan = await inventory(db, roots, policy, async () => {}, { roots }, 'scan');
    const preview = await inventory(db, roots, policy, async () => {});
    expect(scan.items[0].reviewBytes).toBe(2 * 1024 ** 3);
    expect(preview.items[0]).toMatchObject({ review: false, reason: 'preview_cap' });
  } finally {
    fake.mockRestore();
  }
});
