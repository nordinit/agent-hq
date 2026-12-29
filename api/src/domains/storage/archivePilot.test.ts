import { randomBytes, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setupTestDb, teardownTestDb } from '../../db/testDb';
import type { Db } from '../../db/adapter/types';
import { claudeProjectSlug } from '../../runtimes/claudeCode/resume';
import { ClaudeCodeTranscriptProvider } from '../runs/transcriptProvider';
import { listChatSessions, listChatSessionMessages } from '../chat/sessions';
import { executeArchives, listArchives, previewArchives } from './archivePilot';
import {
  archivedTranscript,
  restoreArchive,
  restoreCodexBeforeResume,
  resumeClaudeSession,
} from './archiveStore';
import { defaults } from './policy';
import { savePolicy } from './jobs';
import { buildAgentHqRunContextBlock } from '../../runtimes/hermesTranscriptIngestion';
import { inventory, type HostConfig } from './inventory';

jest.setTimeout(30000);
let db: Db,
  base: string,
  dir: string,
  vault: string,
  file: string,
  tools: string,
  id: string,
  key: string,
  cfg: HostConfig;
const cwd = '/fixture/isolated';
const oldConfig = process.env.AGENT_HQ_STORAGE_CONFIG;
const raw =
  JSON.stringify({
    type: 'assistant',
    message: { content: 'sample private text' },
    timestamp: '2020-06-01T00:00:00Z',
  }) + '\n';
const binary = Buffer.from([255, 1, 0, 63, 247]);
const configure = () =>
  fs.writeFile(process.env.AGENT_HQ_STORAGE_CONFIG!, JSON.stringify(cfg), { mode: 0o600 });
const context = () => ({ requested: id, cwd, claudeConfigHome: base, tenantId: 1, agentId: 1 });
const expectIntact = async () => {
  expect(await fs.readFile(file, 'utf8')).toBe(raw);
  expect(await fs.readFile(path.join(tools, 'results', 'binary'))).toEqual(binary);
  expect(await fs.readdir(path.join(tools, 'empty'))).toEqual([]);
};
beforeEach(async () => {
  db = await setupTestDb();
  base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'session-archives-')));
  const sessions = path.join(base, 'projects');
  dir = path.join(sessions, claudeProjectSlug(cwd));
  vault = path.join(base, 'vault');
  const archiveKeyFile = path.join(base, 'key');
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  await fs.mkdir(vault, { mode: 0o700 });
  await fs.writeFile(archiveKeyFile, randomBytes(32), { mode: 0o600 });
  const dev = String((await fs.stat(base)).dev);
  cfg = {
    roots: { sessions, sessionArchives: vault },
    devices: { sessions: dev, sessionArchives: dev },
    allowSessionArchives: true,
    archiveKeyFile,
  };
  process.env.AGENT_HQ_STORAGE_CONFIG = path.join(base, 'config.json');
  await configure();
  await db.run("INSERT INTO tenants (id,name,slug,is_default) VALUES (1,'Agency','agency',1)");
  await db.run("INSERT INTO projects (id,tenant_id,name) VALUES (1,1,'Project')");
  await db.run("INSERT INTO workflows (id,tenant_id,name,project_id) VALUES (1,1,'Workflow',1)");
  await db.run(
    "INSERT INTO agents (id,tenant_id,session_key,name,runtime_type) VALUES (1,1,'fixture','Agent','claude-code')",
  );
  await db.run("INSERT INTO tasks (id,tenant_id,title,workflow_id,project_id) VALUES (1,1,'Fixture',1,1)");
  for (let i = 1; i <= 7; i++) {
    const uuid = randomUUID();
    const filename = path.join(dir, uuid + '.jsonl');
    await fs.writeFile(filename, raw);
    await fs.utimes(filename, 1, 1);
    if (i === 4) {
      id = uuid;
      file = filename;
      key = 'claude-code:' + id;
    }
    await db.run(
      `INSERT INTO job_instances (tenant_id,task_id,agent_id,session_key,status,completed_at,failure_code)
      VALUES(1,1,1,?,'failed','2020-06-01 00:00:00','missing_required_outcome')`,
      'claude-code:' + uuid,
    );
  }
  tools = path.join(dir, id);
  await fs.mkdir(path.join(tools, 'results'), { recursive: true });
  await fs.mkdir(path.join(tools, 'empty'));
  await fs.writeFile(path.join(tools, 'results', 'binary'), binary);
  for (const name of ['results/binary', 'results', 'empty', ''])
    await fs.utimes(path.join(tools, name), 1, 1);
  await db.run(
    `INSERT INTO sessions(tenant_id,agent_id,task_id,project_id,instance_id,external_key,status,runtime,updated_at)
    VALUES(1,1,1,1,4,?,'failed','claude-code','2020-06-01 00:00:00')`,
    key,
  );
  await db.run(
    `INSERT INTO chat_messages(id,tenant_id,instance_id,agent_id,session_key,role,content,timestamp)
    VALUES('test',1,4,1,?,'assistant','visible history','2020-06-01 00:00:00')`,
    key,
  );
});
afterEach(async () => {
  jest.restoreAllMocks();
  if (oldConfig === undefined) delete process.env.AGENT_HQ_STORAGE_CONFIG;
  else process.env.AGENT_HQ_STORAGE_CONFIG = oldConfig;
  await fs.rm(base, { recursive: true, force: true });
  await teardownTestDb();
});

async function plan() {
  const preview = await previewArchives(db);
  expect(preview).toMatchObject({ instances: [4], skipped: 0, revision: 0 });
  expect(preview.id).toBeTruthy();
  await expectIntact();
  return preview.id!;
}
async function archive() {
  const preview = await plan();
  const result = await executeArchives(db, preview, [4]);
  expect(result.skipped).toEqual([]);
  const record = result.archived[0];
  await expect(fs.stat(file)).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(fs.stat(tools)).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(executeArchives(db, preview, [4])).rejects.toThrow();
  expect(await db.value('SELECT count(*) FROM job_instances')).toBe(7);
  return { ...record, destination: path.join(vault, record.id + '.ahq') };
}

it('preserves encrypted history, shows archive state, and restores all files before resuming the same session', async () => {
  const result = await archive();
  const data = await fs.readFile(result.destination);
  expect(data.includes('sample private text')).toBe(false);
  expect(data.includes(id)).toBe(false);
  expect((await fs.stat(result.destination)).mode & 0o077).toBe(0);
  expect(await archivedTranscript(db, 3, key)).toBeNull();
  expect(await archivedTranscript(db, 4, key)).toBe(raw);
  expect((await new ClaudeCodeTranscriptProvider().getTranscript(4)).messages[0].content).toBe(
    'sample private text',
  );
  const chat = () => listChatSessions(db, { tenantId: 1, instance_id: 4 });
  expect((await chat())[0]).toMatchObject({ transcript_archived: true, session_key: key });
  expect(await listChatSessionMessages(db, '4', { tenantId: 1 })).toEqual([
    expect.objectContaining({ content: 'visible history' }),
  ]);
  await expect(fs.stat(file)).rejects.toThrow();
  await expect(resumeClaudeSession(db, { ...context(), agentId: 22 })).rejects.toThrow('safely resume');
  await expect(resumeClaudeSession(db, { ...context(), tenantId: 2 })).rejects.toThrow('safely resume');
  await expect(resumeClaudeSession(db, { ...context(), cwd: '/other' })).rejects.toThrow('safely resume');
  await expect(fs.stat(file)).rejects.toThrow();
  cfg.allowSessionArchives = false;
  cfg.roots.backups = path.join(base, 'offline-backup-drive');
  await configure();
  await db.run("INSERT INTO job_instances(tenant_id,agent_id,status,run_stage) VALUES(1,1,'running','chat')");
  expect(await resumeClaudeSession(db, { ...context(), instanceId: 8 })).toBe(id);
  expect(await db.value('SELECT session_key FROM job_instances WHERE id=8')).toBe(key);
  await expectIntact();
  const local = await new ClaudeCodeTranscriptProvider().getTranscript(4);
  expect(local.source).toBe('claude-code-jsonl');
  expect(local.messages[0].content).toBe('sample private text');
  expect((await chat())[0]).not.toHaveProperty('transcript_archived');
  expect(await listArchives(db)).toMatchObject([{ state: 'restored' }]);
  expect((await previewArchives(db)).instances).toEqual([]);
  expect(await resumeClaudeSession(db, { ...context(), requested: randomUUID() })).toBeNull();
});

it('rejects corrupt, unavailable and conflicting restores without silently starting a new session', async () => {
  const result = await archive();
  const original = await fs.readFile(result.destination);
  await fs.writeFile(result.destination, Buffer.alloc(original.length));
  await expect(resumeClaudeSession(db, context())).rejects.toThrow('safely resume');
  await expect(restoreArchive(db, result.id)).rejects.toThrow();
  await fs.writeFile(result.destination, original);
  await fs.rename(vault, vault + '-offline');
  await expect(resumeClaudeSession(db, context())).rejects.toThrow('safely resume');
  await fs.rename(vault + '-offline', vault);
  await expect(fs.stat(file)).rejects.toThrow();
  await fs.writeFile(file, 'new version');
  await expect(restoreArchive(db, result.id)).rejects.toThrow();
  expect(await fs.readFile(file, 'utf8')).toBe('new version');
  await fs.unlink(file);
  await fs.symlink(vault, tools);
  await expect(restoreArchive(db, result.id)).rejects.toThrow();
  await fs.unlink(tools);
  await restoreArchive(db, result.id);
  await expectIntact();
});

it('keeps pending, recent, pinned, canonical, chat, shared and mixed sessions local', async () => {
  cfg.pinnedSessions = [id];
  await configure();
  const none = async () => expect((await previewArchives(db)).instances).toEqual([]);
  await none();
  cfg.pinnedSessions = [];
  await configure();
  await db.run('UPDATE sessions SET updated_at=now()::text');
  await none();
  await db.run("UPDATE sessions SET updated_at='2020-06-01 00:00:00'");
  await db.run(
    "INSERT INTO task_decisions(tenant_id,task_id,kind,prompt,requested_by) VALUES(1,1,'question','Review','user:1')",
  );
  await none();
  await db.run('DELETE FROM task_decisions');
  await db.run("INSERT INTO canonical_chat_sessions(agent_id,channel,session_key) VALUES(1,'web',?)", key);
  await none();
  await db.run('DELETE FROM canonical_chat_sessions');
  await db.run("UPDATE job_instances SET run_stage='chat' WHERE id=4");
  await none();
  await db.run('UPDATE job_instances SET run_stage=NULL WHERE id=4');
  await db.run(
    "INSERT INTO job_instances(tenant_id,task_id,agent_id,status,session_key) VALUES(1,1,1,'failed',?)",
    key,
  );
  await none();
  await db.run("UPDATE job_instances SET status='done' WHERE id=8");
  await none();
  await expectIntact();
});

it('fails closed on stale policy, expiry, changed source, low capacity, disabled writes and a different device', async () => {
  const disabled = await plan();
  cfg.allowSessionArchives = false;
  await configure();
  await expect(executeArchives(db, disabled, [4])).rejects.toThrow();
  cfg.allowSessionArchives = true;
  cfg.devices!.sessionArchives = '1';
  await configure();
  await expect(executeArchives(db, disabled, [4])).rejects.toThrow();
  cfg.devices!.sessionArchives = cfg.devices!.sessions;
  await configure();
  await db.run("UPDATE storage_archive_plans SET expires_at=now()-interval '1 second'");
  await expect(executeArchives(db, disabled, [4])).rejects.toThrow();
  const capacity = await plan();
  const disk = jest.spyOn(fs, 'statfs').mockResolvedValueOnce({ bavail: 0, bsize: 4096 } as never);
  expect((await executeArchives(db, capacity, [4])).skipped).toEqual([4]);
  expect(disk).toHaveBeenCalled();
  disk.mockRestore();
  const changed = await plan();
  await fs.writeFile(file, 'modified');
  await fs.utimes(file, 1, 1);
  expect((await executeArchives(db, changed, [4])).skipped).toEqual([4]);
  expect(await fs.readFile(file, 'utf8')).toBe('modified');
  await fs.writeFile(file, raw);
  await fs.utimes(file, 1, 1);
  const stale = await plan();
  await savePolicy(db, 0, { ...defaults, sessionDays: 30 });
  await expect(executeArchives(db, stale, [4])).rejects.toThrow();
  await expectIntact();
  expect(await fs.readdir(vault)).toEqual([]);
});

it('excludes open files and rejects nested symlinks', async () => {
  const handle = await fs.open(file, 'r');
  try {
    expect((await previewArchives(db)).instances).toEqual([]);
  } finally {
    await handle.close();
  }
  await fs.symlink(file, path.join(tools, 'alias'));
  await expect(previewArchives(db)).rejects.toThrow('Incomplete');
  await expectIntact();
});

it('recovers from an interruption after publication and before completing local removal', async () => {
  const preview = await plan();
  const unlink = fs.unlink.bind(fs);
  const stop = jest.spyOn(fs, 'unlink').mockImplementation(async (name) => {
    if (String(name).includes('.agent-hq-')) throw new Error('simulated interruption');
    await unlink(name);
  });
  expect((await executeArchives(db, preview, [4])).skipped).toEqual([4]);
  stop.mockRestore();
  const [row] = await listArchives(db);
  expect(row.state).toBe('verified');
  await expect(fs.stat(file)).rejects.toThrow();
  await restoreArchive(db, String(row.id));
  await expectIntact();
});

it('rolls back the original pair if the archive volume disappears during retirement', async () => {
  const preview = await plan();
  const rename = fs.rename.bind(fs);
  const unplug = jest.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
    await rename(from, to);
    if (from === tools) await rename(vault, vault + '-offline');
  });
  expect((await executeArchives(db, preview, [4])).skipped).toEqual([4]);
  unplug.mockRestore();
  await expectIntact();
  expect((await listArchives(db))[0].state).toBe('verified');
});

async function seedRuntime(runtime: 'codex' | 'hermes' | 'openclaw' | 'webhook', agent: number) {
  const root = path.join(base, runtime, 'sessions');
  const parent = runtime === 'codex' ? path.join(root, '2020/06/01') : root;
  if (runtime !== 'webhook') {
    await fs.mkdir(parent, { recursive: true, mode: 0o700 });
    (cfg.runtimeSessions ??= []).push({ id: runtime, runtime, root, device: cfg.devices!.sessions });
  }
  await db.run(
    'INSERT INTO agents(id,tenant_id,session_key,name,runtime_type) VALUES(?,1,?,?,?)',
    agent,
    'fixture-' + agent,
    runtime,
    runtime,
  );
  const records = [];
  for (let i = 1; i <= 7; i++) {
    const instanceId = agent * 100 + i;
    const uuid = randomUUID();
    const sessionKey = runtime === 'codex' ? 'codex:' + uuid : 'run:' + instanceId;
    await db.run(
      `INSERT INTO job_instances(id,tenant_id,task_id,agent_id,session_key,status,completed_at,failure_code)
      VALUES(?,1,1,?,?,'failed','2020-06-01 00:00:00','missing_required_outcome')`,
      instanceId,
      agent,
      sessionKey,
    );
    let name = uuid + '.jsonl';
    let body = JSON.stringify({ type: 'session', id: uuid }) + '\n';
    if (runtime === 'codex') {
      name = 'rollout-2020-06-01T00-00-00-' + name;
      body = JSON.stringify({ type: 'session_meta', payload: { id: uuid } }) + '\n';
    } else if (runtime === 'hermes') {
      name = uuid + '.json';
      body = JSON.stringify({
        messages: [
          {
            role: 'user',
            content: buildAgentHqRunContextBlock({ instanceId, taskId: 1, sessionKey }) + '\nprompt',
          },
        ],
      });
    }
    const filename = path.join(parent, name);
    if (runtime !== 'webhook') {
      await fs.writeFile(filename, body);
      await fs.utimes(filename, 1, 1);
    }
    if (runtime === 'openclaw')
      await db.run(
        `INSERT INTO instance_artifacts(instance_id,task_id,session_key,transcript_cursor)
       VALUES(?,1,?,?::jsonb)`,
        instanceId,
        sessionKey,
        JSON.stringify({ session_file: filename, line_index: 1 }),
      );
    await db.run(
      `INSERT INTO chat_messages(id,tenant_id,instance_id,agent_id,session_key,role,content,timestamp,event_meta)
      VALUES(?,1,?,?,?,'assistant','visible history','2020-06-01 00:00:00',?)`,
      runtime + '-json-' + instanceId + '-0-0',
      instanceId,
      agent,
      sessionKey,
      JSON.stringify(runtime === 'hermes' ? { hermes_session_file: filename } : {}),
    );
    records.push({ instanceId, uuid, body, filename, sessionKey, root, runtime });
  }
  await configure();
  return records[3];
}

it('applies one age limit across runtimes and archives only verified local files while keeping imported history', async () => {
  const codex = await seedRuntime('codex', 2);
  const hermes = await seedRuntime('hermes', 3);
  const openclaw = await seedRuntime('openclaw', 4);
  await seedRuntime('webhook', 5);
  const count = async (config: HostConfig) =>
    Object.values((await inventory(db, config, async () => {})).sessions.failedCounts!).reduce(
      (n, v) => n + v,
      0,
    );
  expect(await count({ roots: {} })).toBe(35);
  expect(await count(cfg)).toBe(35);
  await savePolicy(db, 0, { ...defaults, sessionDays: 8760 });
  expect((await previewArchives(db)).instances).toEqual([]);
  await savePolicy(db, 1, defaults);
  const preview = await previewArchives(db);
  expect(preview.instances).toEqual([4, 204, 304, 404]);
  const result = await executeArchives(db, preview.id!, preview.instances);
  expect(result.skipped).toEqual([]);
  expect(result.archived.map((row) => row.runtime)).toEqual(['claude-code', 'codex', 'hermes', 'openclaw']);
  for (const session of [codex, hermes, openclaw]) {
    const { instanceId, uuid, filename, body, sessionKey, root } = session;
    await expect(fs.stat(filename)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await archivedTranscript(db, instanceId, sessionKey)).toBe(body);
    expect((await listChatSessions(db, { tenantId: 1, instance_id: instanceId }))[0]).toMatchObject({
      transcript_archived: true,
    });
    if (session === codex) {
      const resume = { instanceId, agentId: 2, tenantId: 1, codexHome: path.dirname(root), sessionId: uuid };
      await expect(restoreCodexBeforeResume(db, { ...resume, agentId: 3 })).rejects.toThrow(
        'original profile',
      );
      await expect(
        restoreCodexBeforeResume(db, { ...resume, codexHome: path.dirname(hermes.root) }),
      ).rejects.toThrow('original profile');
      await expect(fs.stat(filename)).rejects.toThrow();
      await restoreCodexBeforeResume(db, resume);
    } else {
      await restoreArchive(db, result.archived.find((row) => row.instanceId === instanceId)!.id);
    }
    expect(await fs.readFile(filename, 'utf8')).toBe(body);
  }
  expect(await db.value('SELECT count(*) FROM job_instances')).toBe(35);
  expect(await db.value('SELECT count(*) FROM chat_messages')).toBe(29);
});

it('leaves mismatched rollouts, unverified Hermes traces and indexed OpenClaw sessions in place', async () => {
  const codex = await seedRuntime('codex', 2);
  const hermes = await seedRuntime('hermes', 3);
  const openclaw = await seedRuntime('openclaw', 4);
  await fs.writeFile(codex.filename, codex.body.replace(codex.uuid, randomUUID()));
  await fs.writeFile(hermes.filename, hermes.body.replace(hermes.sessionKey, 'run:111'));
  await fs.utimes(codex.filename, 1, 1);
  await fs.utimes(hermes.filename, 1, 1);
  await fs.writeFile(
    path.join(openclaw.root, 'sessions.json'),
    JSON.stringify({ main: { sessionId: openclaw.uuid } }),
  );
  expect(await previewArchives(db)).toMatchObject({ instances: [4], skipped: 3 });
});

it('supports registered runtime homes without Claude and protects duplicates and pinned sessions', async () => {
  const codex = await seedRuntime('codex', 2);
  delete cfg.roots.sessions;
  await configure();
  expect((await previewArchives(db)).instances).toEqual([204]);
  cfg.pinnedSessions = [codex.sessionKey];
  await configure();
  expect((await previewArchives(db)).instances).toEqual([]);
  cfg.pinnedSessions = [];
  const root = path.join(base, 'other');
  const duplicate = path.join(root, path.relative(codex.root, codex.filename));
  await fs.mkdir(path.dirname(duplicate), { recursive: true, mode: 0o700 });
  await fs.writeFile(duplicate, codex.body);
  await fs.utimes(duplicate, 1, 1);
  cfg.runtimeSessions!.push({ id: 'other', runtime: 'codex', root, device: cfg.devices!.sessions });
  await configure();
  expect((await previewArchives(db)).instances).toEqual([]);
});

it('counts canonical failures with no native key and protects live executions even when a job looks failed', async () => {
  const codex = await seedRuntime('codex', 2);
  await db.run(
    `INSERT INTO runtime_executions(tenant_id,instance_id,runtime_type,boundary_json,boundary_fingerprint,
    driver,backend,execution_target_id,state,session_id,updated_at)
    VALUES(1,204,'codex','{}','fixture','fixture','local','host','running',?,'2020-06-01 00:00:00')`,
    codex.uuid,
  );
  const count = async () =>
    Object.values((await inventory(db, cfg, async () => {})).sessions.failedCounts!).reduce(
      (n, v) => n + v,
      0,
    );
  expect(await count()).toBe(13);
  expect((await previewArchives(db)).instances).toEqual([4]);
  await db.run(`UPDATE job_instances SET session_key=NULL WHERE id=204`);
  await db.run(`INSERT INTO sessions(tenant_id,agent_id,task_id,instance_id,external_key,status,runtime,updated_at)
      VALUES(1,2,1,204,'failed-run:204','failed','codex','2020-06-01 00:00:00')`);
  await db.run(`UPDATE runtime_executions SET state='failed' WHERE instance_id=204`);
  expect(await count()).toBe(14);
  expect((await previewArchives(db)).instances).toEqual([4]);
});
