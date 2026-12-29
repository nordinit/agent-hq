import { createHash } from 'node:crypto';
import { promises as fs, type Stats } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import type { Db } from '../../db/adapter/types';
import { resolveAgentHqWorkspaceParent } from '../../config';
import {
  importedFiles,
  matchesRun,
  pinned,
  sessionRoots,
  transcriptFor,
  type Transcript,
  type SessionRoot,
} from './runtimeSessions';
import { parseTimestamp } from '../../lib/timestamps';

export const categories = ['sessions', 'backups', 'workspaces'] as const;
type Category = (typeof categories)[number];
type Location = Category | 'databaseBackups' | 'sessionArchives';
export type HostConfig = {
  runtimeSessions?: SessionRoot[];
  archiveKeyFile?: string;
  pinnedSessions?: string[];
  allowSessionArchives?: boolean;
  roots: Partial<Record<Location, string>>;
  devices?: Partial<Record<Location, string>>;
};
type Usage = {
  bytes: number | null;
  skipped: number;
  // Aggregate allocated bytes by whole days of inactivity at scan time.
  ages: Record<number, number>;
  failedCounts?: Record<number, number>;
};
type Checkpoint = () => Promise<void>;
type Session = Transcript & { bytes: number; modified: number; transcript: boolean; incomplete: boolean };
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

export type Run = {
  runtime: string;
  recorded_key: boolean;
  native_id: string | null;
  durable_run_id: string | null;
  execution_updated_at: string | null;
  has_history: boolean;
  agent_id: number;
  tenant_id: number;
  task_id: number;
  last_message: string | null;
  session_key: string;
  id: number;
  status: string;
  completed_at: string | null;
  updated_at: string | null;
  incident: string;
  protected: boolean;
};
const time = (text: string | null) => (text ? (parseTimestamp(text)?.getTime() ?? 0) : 0);

export type Candidate = { run: Run; item: Session };
export async function lookupRuns(db: Db, keys: string[]) {
  return db.all<Run>(
    `WITH requested AS (SELECT unnest(?::text[]) AS session_key),
      identities AS (
        SELECT j.id, r.session_key, true AS recorded_key
        FROM requested r JOIN job_instances j ON j.session_key=r.session_key
        UNION ALL
        SELECT j.id, r.session_key, false AS recorded_key
        FROM requested r JOIN sessions s ON s.external_key=r.session_key
        JOIN job_instances j ON j.id=s.instance_id
        WHERE NULLIF(btrim(j.session_key),'') IS NULL
      )
      SELECT k.session_key,k.recorded_key,j.id,j.agent_id,j.tenant_id,j.task_id,j.status,j.durable_run_id,
        COALESCE(re.runtime_type,s.runtime,CASE
          WHEN k.session_key LIKE 'claude-code:%' THEN 'claude-code'
          WHEN k.session_key LIKE 'codex:%' THEN 'codex' ELSE agent.runtime_type END) AS runtime,
        re.session_id AS native_id, re.updated_at AS execution_updated_at,
        EXISTS (SELECT 1 FROM chat_messages m WHERE m.instance_id=j.id AND m.agent_id=j.agent_id
          AND m.tenant_id=j.tenant_id) AS has_history,
        (SELECT max(m.timestamp) FROM chat_messages m WHERE m.session_key=k.session_key OR m.instance_id=j.id) AS last_message, j.completed_at, s.updated_at,
        jsonb_build_array(j.tenant_id,j.task_id,j.agent_id,j.failure_stage,
          COALESCE(NULLIF(j.failure_code,''),CASE WHEN j.semantic_outcome_missing=1
            OR j.runtime_end_error ILIKE '%without required lifecycle outcome%' THEN 'missing_required_outcome' ELSE 'unknown' END))::text AS incident,
        (t.id IS NULL OR t.active_instance_id IS NOT NULL OR t.paused_at IS NOT NULL
          OR t.dispatch_retry->>'hold' IS NOT NULL
          OR (s.id IS NOT NULL AND (s.status<>'failed' OR s.agent_id IS DISTINCT FROM j.agent_id
            OR s.instance_id IS DISTINCT FROM j.id OR s.tenant_id IS DISTINCT FROM j.tenant_id
            OR s.task_id IS DISTINCT FROM j.task_id OR (re.id IS NOT NULL AND s.runtime IS DISTINCT FROM re.runtime_type)))
          OR COALESCE(re.state IN ('preparing','starting','running','interrupting'),false)
          OR EXISTS (SELECT 1 FROM runtime_executions other WHERE other.instance_id<>j.id AND (
            (other.session_id=re.session_id AND other.runtime_type=re.runtime_type) OR
            (other.runtime_type IN ('claude-code','codex') AND other.runtime_type=split_part(k.session_key,':',1)
             AND other.session_id=split_part(k.session_key,':',2))))
          OR COALESCE(j.run_stage IN ('chat','request'),false)
          OR agent.id IS NULL
          OR EXISTS (SELECT 1 FROM agents a WHERE a.session_key=k.session_key)
          OR EXISTS (SELECT 1 FROM chat_messages m WHERE m.session_key=k.session_key AND
            (m.instance_id IS DISTINCT FROM j.id OR m.agent_id IS DISTINCT FROM j.agent_id OR m.tenant_id IS DISTINCT FROM j.tenant_id))
          OR EXISTS (SELECT 1 FROM task_decisions d WHERE d.task_id=j.task_id AND d.action IS NULL)
          OR EXISTS (SELECT 1 FROM canonical_chat_sessions c WHERE c.session_key=k.session_key
            OR (k.session_key LIKE 'run:%' AND right(c.session_key, length(k.session_key)+1)=':'||k.session_key))) AS protected
      FROM identities k JOIN job_instances j ON j.id=k.id LEFT JOIN sessions s ON s.external_key=k.session_key
      LEFT JOIN tasks t ON t.id=j.task_id AND t.tenant_id=j.tenant_id
      LEFT JOIN agents agent ON agent.id=j.agent_id AND agent.tenant_id=j.tenant_id
      LEFT JOIN runtime_executions re ON re.instance_id=j.id AND re.tenant_id=j.tenant_id`,
    keys,
  );
}

function lastActivity(row: Run) {
  if (
    !time(row.completed_at) ||
    (row.updated_at && !time(row.updated_at)) ||
    (row.execution_updated_at && !time(row.execution_updated_at)) ||
    (row.last_message && !time(row.last_message))
  )
    return Infinity;
  return Math.max(
    time(row.completed_at),
    time(row.updated_at),
    time(row.last_message),
    time(row.execution_updated_at),
  );
}

// Start with failed run identities, including remote and database-only sessions.
// A local file is an optional second step, never a prerequisite for the policy.
async function sessionAges(
  db: Db,
  sessions: Map<string, Session>,
  usage: Usage,
  now: number,
  check: Checkpoint,
  pins: Set<string>,
  candidates?: Candidate[],
) {
  const keys = (
    await db.all<{ session_key: string }>(`
    SELECT session_key FROM job_instances WHERE status='failed' AND completed_at IS NOT NULL
      AND session_key IS NOT NULL AND btrim(session_key)<>''
    UNION
    SELECT s.external_key FROM sessions s JOIN job_instances j ON j.id=s.instance_id
    WHERE j.status='failed' AND j.completed_at IS NOT NULL AND s.status='failed'
      AND NULLIF(btrim(j.session_key),'') IS NULL AND btrim(s.external_key)<>''`)
  ).map((row) => row.session_key);
  const incidents = new Map<string, Candidate[]>();
  const counts: Record<number, number> = {};
  usage.failedCounts = counts;
  for (let i = 0; i < keys.length; i += 1000) {
    await check();
    const batch = keys.slice(i, i + 1000);
    const rows = await lookupRuns(db, batch);
    const previous = new Set(
      (
        await db.all<{ session_key: string }>(
          'SELECT session_key FROM storage_session_archives WHERE host=? AND session_key=ANY(?::text[])',
          hostKey(),
          batch,
        )
      ).map((row) => row.session_key),
    );
    const unique = new Map<string, Run | null>();
    for (const row of rows) unique.set(row.session_key, unique.has(row.session_key) ? null : row);
    for (const [key, run] of unique) {
      if (!run || run.status !== 'failed' || !run.runtime || previous.has(key) || pinned(pins, key)) continue;
      const item = sessions.get(key);
      const modified = Math.max(lastActivity(run), item?.modified ?? 0);
      const age = Math.min(8760, Math.floor((now - modified) / day));
      if (!run.protected && age >= 1) counts[age] = (counts[age] ?? 0) + 1;
      if (!item?.transcript || item.incomplete || !matchesRun(item, run) || !Number.isFinite(modified))
        continue;
      item.modified = modified;
      const incident = JSON.stringify([run.runtime, run.incident]);
      const group = incidents.get(incident) ?? [];
      group.push({ run, item });
      incidents.set(incident, group);
    }
  }
  for (const group of incidents.values()) {
    // Preserve the first and last three examples of each repeated failure per runtime.
    group.sort((a, b) => a.run.id - b.run.id);
    for (const row of group.slice(3, -3))
      if (!row.run.protected) {
        countAge(usage, now, row.item.modified, row.item.bytes);
        candidates?.push(row);
      }
  }
}

function empty(): Usage {
  return { bytes: null, skipped: 0, ages: {} };
}

// Walk registered directories using metadata only. Never follow nested links,
// traverse another device or invoke workspace cleanup and lease recovery.
async function measure(
  db: Db,
  root: string,
  device: number,
  check: Checkpoint,
  sessions: Map<string, Session>,
  profile?: SessionRoot,
) {
  const usage = empty();
  usage.bytes = 0;
  const refs =
    profile && (profile.runtime === 'hermes' || profile.runtime === 'openclaw')
      ? await importedFiles(db, profile.runtime)
      : undefined;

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
      if (profile && !owner) {
        const descriptor = transcriptFor(profile, root, dir, entry.name, refs);
        if (descriptor) {
          const { key } = descriptor;
          item = sessions.get(key) ?? {
            ...descriptor,
            bytes: 0,
            modified: 0,
            transcript: false,
            incomplete: false,
          };
          if (
            item.project !== descriptor.project ||
            item.sourceId !== descriptor.sourceId ||
            item.file !== descriptor.file
          )
            item.incomplete = true;
          sessions.set(key, item);
          if (entry.name === descriptor.file && stat?.isFile() && stat.size > 0) item.transcript = true;
          else if (
            profile.runtime !== 'claude-code' ||
            entry.name === descriptor.file ||
            !stat?.isDirectory()
          )
            item.incomplete = true;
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
    }
  }
  await walk(root, 0);

  return usage;
}

export async function failedCandidates(db: Db, config: HostConfig, days: number) {
  const candidates: Candidate[] = [];
  const now = Date.now();
  const usage = await scan(db, config, async () => {}, now, candidates);
  if (usage.sessions.skipped) throw new Error('Incomplete session inventory');
  return candidates
    .filter(({ item }) => item.modified <= now - days * day)
    .sort((a, b) => a.run.id - b.run.id);
}

export async function inventory(db: Db, config: HostConfig, check: Checkpoint) {
  return scan(db, config, check, Date.now());
}
async function scan(db: Db, config: HostConfig, check: Checkpoint, now: number, candidates?: Candidate[]) {
  const usage: Record<Category, Usage> = { sessions: empty(), backups: empty(), workspaces: empty() };
  const home = await fs.realpath(os.homedir());
  const seen: string[] = [];
  const sessions = new Map<string, Session>();
  const locations: { configured: string; category: Category; expected?: string; profile?: SessionRoot }[] =
    sessionRoots(config).map((profile) => ({
      configured: profile.root,
      category: 'sessions',
      expected: profile.device,
      profile,
    }));
  if (!candidates)
    for (const location of ['sessionArchives', 'databaseBackups', 'backups', 'workspaces'] as const) {
      const configured = config.roots[location];
      if (configured)
        locations.push({
          configured,
          category:
            location === 'sessionArchives'
              ? 'sessions'
              : location === 'workspaces'
                ? 'workspaces'
                : 'backups',
          expected: config.devices?.[location],
        });
    }
  for (const { configured, category, expected, profile } of locations) {
    await check();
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
    if (!stat?.isDirectory() || (expected !== undefined && String(stat.dev) !== expected)) {
      total.skipped++;
      continue;
    }
    seen.push(root);
    const result = await measure(db, root, stat.dev, check, sessions, profile);
    const finalRoot = await fs.realpath(configured).catch(() => null);
    const finalStat = await fs.stat(root).catch(() => null);
    if (root !== finalRoot || stat.dev !== finalStat?.dev || stat.ino !== finalStat.ino) {
      total.skipped++;
      continue;
    }
    total.bytes = (total.bytes ?? 0) + result.bytes!;
    total.skipped += result.skipped;
  }
  const pins = new Set(config.pinnedSessions?.map((id) => id.trim().toLowerCase()));
  await sessionAges(db, sessions, usage.sessions, now, check, pins, candidates);
  return usage;
}
