import { createHash } from 'node:crypto';
import { promises as fs, type Stats } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import type { Db } from '../../db/adapter/types';
import { resolveAgentHqWorkspaceParent } from '../../config';
import { isClaudeSessionId } from '../../runtimes/claudeCode/resume';
import { CLAUDE_CODE_SESSION_KEY_PREFIX } from '../../runtimes/claudeCode/types';
import { parseTimestamp } from '../../lib/timestamps';

export const categories = ['sessions', 'backups', 'workspaces'] as const;
type Category = (typeof categories)[number];
type Location = Category | 'databaseBackups';
type HostConfig = {
  roots: Partial<Record<Location, string>>;
  devices?: Partial<Record<Location, string>>;
};
type Usage = {
  bytes: number | null;
  skipped: number;
  // Aggregate allocated bytes by whole days of inactivity at scan time.
  ages: Record<number, number>;
};
type Checkpoint = () => Promise<void>;
type Session = { bytes: number; modified: number; transcript: boolean; incomplete: boolean };
const day = 86400000;

export const hostKey = () =>
  createHash('sha256')
    .update(process.env.AGENT_HQ_STORAGE_HOST_ID || os.hostname())
    .digest('hex')
    .slice(0, 24);

export async function hostConfig(): Promise<HostConfig> {
  const file = process.env.AGENT_HQ_STORAGE_CONFIG;
  const databaseBackups = process.env.AGENT_HQ_PG_BACKUP_DIR;
  if (!file)
    return {
      roots: {
        sessions: path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'projects'),
        workspaces: resolveAgentHqWorkspaceParent(),
        databaseBackups:
          databaseBackups ||
          path.join(process.env.AGENT_HQ_REPO_DIR || path.resolve(__dirname, '../../../..'), 'backups', 'pg'),
      },
    };
  const info = await fs.lstat(file);
  if (!path.isAbsolute(file) || !info.isFile() || info.size > 65536 || info.mode & 0o022)
    throw new Error('Invalid host configuration');
  const config: HostConfig = JSON.parse(await fs.readFile(file, 'utf8'));
  if (!config.roots || typeof config.roots !== 'object' || Array.isArray(config.roots))
    throw new Error('Invalid roots');
  if (databaseBackups && !config.roots.databaseBackups) config.roots.databaseBackups = databaseBackups;
  return config;
}

function countAge(usage: Usage, now: number, modified: number, bytes: number) {
  const days = Math.min(8760, Math.floor((now - modified) / day));
  if (days >= 1) usage.ages[days] = (usage.ages[days] ?? 0) + bytes;
}

type Run = {
  session_key: string;
  id: number;
  status: string;
  completed_at: string | null;
  updated_at: string | null;
  incident: string;
  protected: boolean;
};
const time = (text: string | null) => (text ? (parseTimestamp(text)?.getTime() ?? 0) : 0);

// Keep shared, pending, chat-linked and unrecognized sessions out of the age
// estimate. All files still count towards usage. No run or session IDs persist.
async function sessionAges(
  db: Db,
  sessions: Map<string, Session>,
  usage: Usage,
  now: number,
  check: Checkpoint,
) {
  const keys = [...sessions.keys()];
  const incidents = new Map<string, { id: number; item: Session; protected: boolean }[]>();
  for (let i = 0; i < keys.length; i += 1000) {
    await check();
    const rows = await db.all<Run>(
      `SELECT j.session_key, j.id, j.status, j.completed_at, s.updated_at,
        jsonb_build_array(j.tenant_id,j.task_id,j.agent_id,j.failure_stage,
          COALESCE(NULLIF(j.failure_code,''),CASE WHEN j.semantic_outcome_missing=1
            OR j.runtime_end_error ILIKE '%without required lifecycle outcome%' THEN 'missing_required_outcome' ELSE 'unknown' END))::text AS incident,
        (t.id IS NULL OR t.active_instance_id IS NOT NULL OR t.paused_at IS NOT NULL
          OR COALESCE(s.status='active',false) OR COALESCE(j.run_stage='chat',false)
          OR EXISTS (SELECT 1 FROM task_decisions d WHERE d.task_id=j.task_id AND d.action IS NULL)
          OR EXISTS (SELECT 1 FROM canonical_chat_sessions c WHERE c.session_key=j.session_key)) AS protected
      FROM job_instances j LEFT JOIN sessions s ON s.external_key=j.session_key
      LEFT JOIN tasks t ON t.id=j.task_id AND t.tenant_id=j.tenant_id
      WHERE j.session_key=ANY(?::text[])`,
      keys.slice(i, i + 1000),
    );
    const unique = new Map<string, Run | null>();
    for (const row of rows) unique.set(row.session_key, unique.has(row.session_key) ? null : row);
    for (const [key, row] of unique) {
      const item = sessions.get(key)!;
      if (!row || !item.transcript || item.incomplete || !time(row.completed_at)) continue;
      item.modified = Math.max(item.modified, time(row.completed_at), time(row.updated_at));
      if (row.status === 'done' && !row.protected) countAge(usage, now, item.modified, item.bytes);
      if (row.status === 'failed') {
        const group = incidents.get(row.incident) ?? [];
        group.push({ id: row.id, item, protected: row.protected });
        incidents.set(row.incident, group);
      }
    }
  }
  for (const group of incidents.values()) {
    // Preserve the first and last three examples of each repeated failure.
    group.sort((a, b) => a.id - b.id);
    for (const row of group.slice(3, -3))
      if (!row.protected) countAge(usage, now, row.item.modified, row.item.bytes);
  }
}

function empty(): Usage {
  return { bytes: null, skipped: 0, ages: {} };
}

// Walk registered directories using metadata only. Never follow nested links,
// traverse another device or invoke workspace cleanup and lease recovery.
async function measure(
  db: Db,
  category: Category,
  root: string,
  device: number,
  now: number,
  check: Checkpoint,
) {
  const usage = empty();
  usage.bytes = 0;
  const sessions = new Map<string, Session>();
  const projects = new Map<string, string>();
  const backups: { bytes: number; modified: number }[] = [];
  let visited = 0;
  async function walk(dir: string, depth: number, owner?: Session) {
    const skip = (item = owner) => {
      usage.skipped++;
      if (item) item.incomplete = true;
    };
    if (depth > 64 || (await fs.realpath(dir).catch(() => null)) !== dir) {
      skip();
      return;
    }
    const handle = await fs.opendir(dir).catch(() => null);
    if (!handle) {
      skip();
      return;
    }
    for await (const entry of handle) {
      if (++visited % 256 === 0) await check();
      const child = path.join(dir, entry.name);
      let item = owner;
      const stat: Stats | null = await fs.lstat(child).catch(() => null);
      if (category === 'sessions' && depth === 1) {
        const id = entry.name.replace(/\.jsonl$/, '');
        if (id === id.trim() && isClaudeSessionId(id)) {
          const key = CLAUDE_CODE_SESSION_KEY_PREFIX + id;
          item = sessions.get(key) ?? { bytes: 0, modified: 0, transcript: false, incomplete: false };
          if (projects.has(key) && projects.get(key) !== dir) item.incomplete = true;
          projects.set(key, dir);
          sessions.set(key, item);
          if (entry.name.endsWith('.jsonl') && stat?.isFile()) item.transcript = true;
          else if (entry.name !== id || !stat?.isDirectory()) item.incomplete = true;
        }
      }
      if (!stat || stat.dev !== device || stat.isSymbolicLink() || (!stat.isFile() && !stat.isDirectory())) {
        skip(item);
        continue;
      }
      if (item) item.modified = Math.max(item.modified, stat.mtimeMs);
      if (stat.isDirectory()) {
        await walk(child, depth + 1, item);
        continue;
      }
      if (stat.nlink !== 1) {
        skip(item);
        continue;
      }
      const size = stat.blocks == null ? stat.size : stat.blocks * 512;
      usage.bytes! += size;
      if (item) item.bytes += size;
      if (
        category === 'backups' &&
        depth === 0 &&
        /^agent-hq-pg_\d{4}-\d\d-\d\d_\d\d-\d\d\.dump$/.test(entry.name)
      ) {
        backups.push({ bytes: size, modified: stat.mtimeMs });
      }
    }
  }
  await walk(root, 0);
  if (sessions.size) await sessionAges(db, sessions, usage, now, check);
  // Mirror the existing daily backup script's newest-copy safeguard.
  backups.sort((a, b) => b.modified - a.modified);
  for (const file of backups.slice(1)) countAge(usage, now, file.modified, file.bytes);
  return usage;
}

export async function inventory(db: Db, config: HostConfig, check: Checkpoint) {
  const usage: Record<Category, Usage> = { sessions: empty(), backups: empty(), workspaces: empty() };
  const home = await fs.realpath(os.homedir());
  const seen: string[] = [];
  const now = Date.now();
  for (const location of ['sessions', 'databaseBackups', 'backups', 'workspaces'] as const) {
    await check();
    const configured = config.roots[location];
    if (!configured) continue;
    const category = location === 'databaseBackups' ? 'backups' : location;
    const total = usage[category];
    const root =
      typeof configured === 'string' && path.isAbsolute(configured)
        ? await fs.realpath(configured).catch(() => null)
        : null;
    if (!root || root === path.parse(root).root || root === home || home.startsWith(root + path.sep)) {
      total.skipped++;
      continue;
    }
    if (
      seen.some(
        (other) => other === root || root.startsWith(other + path.sep) || other.startsWith(root + path.sep),
      )
    ) {
      total.skipped++;
      continue;
    }
    const stat = await fs.stat(root).catch(() => null);
    const expected = config.devices?.[location];
    if (!stat?.isDirectory() || (expected !== undefined && String(stat.dev) !== expected)) {
      total.skipped++;
      continue;
    }
    seen.push(root);
    const result = await measure(db, category, root, stat.dev, now, check);
    const finalRoot = await fs.realpath(configured).catch(() => null);
    const finalStat = await fs.stat(root).catch(() => null);
    if (root !== finalRoot || stat.dev !== finalStat?.dev || stat.ino !== finalStat.ino) {
      total.skipped++;
      continue;
    }
    total.bytes = (total.bytes ?? 0) + result.bytes!;
    total.skipped += result.skipped;
    for (const [days, bytes] of Object.entries(result.ages))
      total.ages[Number(days)] = (total.ages[Number(days)] ?? 0) + bytes;
  }
  return usage;
}
