import { createHash } from 'node:crypto';
import { promises as fs, type Stats } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import type { Db } from '../../db/adapter/types';
import { hasWorkspaceLock } from '../../services/workspaceLease';
import { resolveAgentHqWorkspaceParent } from '../../config';
import { isClaudeSessionId } from '../../runtimes/claudeCode/resume';
import { CLAUDE_CODE_SESSION_KEY_PREFIX } from '../../runtimes/claudeCode/types';
import { listConfiguredTerminalStatuses } from '../tasks/terminality';
import { parseTimestamp } from '../../lib/timestamps';
import { GiB, type Policy } from './policy';

export const categories = ['sessions', 'workspaces', 'releases', 'backups'] as const;
export type Category = (typeof categories)[number];
export type Roots = Partial<Record<Category, string>>;
type Target = 'api' | 'ui' | 'startupApi' | 'startupUi' | 'rollback';
export type HostConfig = {
  roots: Roots;
  devices?: Partial<Record<Category, string>>;
  targets?: Partial<Record<Target, string>>;
};

export function digest(value: string) {
  return createHash('sha256').update(value).digest('hex').slice(0, 24);
}

export const hostKey = () => digest(process.env.AGENT_HQ_STORAGE_HOST_ID || os.hostname());

// Only the host can register roots. An explicit configuration replaces defaults.
export async function hostConfig(): Promise<HostConfig> {
  const file = process.env.AGENT_HQ_STORAGE_CONFIG;
  if (!file)
    return {
      roots: {
        sessions: path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'projects'),
        workspaces: resolveAgentHqWorkspaceParent(),
      },
    };
  const info = await fs.lstat(file);
  if (!path.isAbsolute(file) || !info.isFile() || info.size > 65536 || info.mode & 0o022)
    throw new Error('Invalid host configuration');
  const config: HostConfig = JSON.parse(await fs.readFile(file, 'utf8'));
  if (!config.roots || typeof config.roots !== 'object' || Array.isArray(config.roots))
    throw new Error('Invalid roots');
  return config;
}

type RootSummary = {
  category: Category;
  state: 'unconfigured' | 'unavailable' | 'overlap' | 'ready' | 'partial' | 'device_changed';
  bytes: number;
  reviewBytes: number;
  count: number;
  skipped: number;
  volume?: string;
  capacity?: number;
  free?: number;
  external?: boolean;
};
export interface Item {
  category: Category;
  identity: string;
  bytes: number;
  modified: number;
  reason: string;
  review: boolean;
  reviewBytes: number;
  taskId?: number;
  agentId?: number;
  instanceId?: number;
  tenantId?: number;
  status?: string;
  generated?: number;
  linked?: boolean;
  revision?: string;
  failure?: string;
  files?: number;
}
type Candidate = Item & { session?: string };
type Checkpoint = () => Promise<void>;

const timestamp = (text: string | null) => (text ? (parseTimestamp(text)?.getTime() ?? 0) : 0);
const commit = (text: unknown) =>
  typeof text === 'string' && /^[a-f0-9]{8,40}$/i.test(text) ? text.toLowerCase().slice(0, 8) : null;

export function releaseTargets(config: HostConfig) {
  const t = config.targets;
  const api = commit(process.env.AGENT_HQ_APP_COMMIT) ?? commit(t?.api);
  const ui = commit(t?.ui);
  const startupApi = commit(t?.startupApi);
  const startupUi = commit(t?.startupUi);
  const rollback = commit(t?.rollback);
  const versions = [api, ui, startupApi, startupUi].filter(Boolean);
  const state = new Set(versions).size > 1 ? 'drift' : versions.length === 4 ? 'aligned' : 'unknown';
  return { api, ui, startupApi, startupUi, rollback, state };
}

interface Run {
  session_key: string;
  id: number;
  agent_id: number;
  tenant_id: number | null;
  task_id: number | null;
  status: string;
  run_stage: string | null;
  completed_at: string | null;
  updated_at: string | null;
  protection: string | null;
  code: string;
  failure_stage: string | null;
}

// Resolve every run for a key. A failed last turn does not make a conversation disposable.
async function classifySessions(db: Db, entries: Candidate[], policy: Policy, check: Checkpoint) {
  const sources = new Map<string, Candidate[]>();
  for (const item of entries) {
    if (!item.session) continue;
    const key = CLAUDE_CODE_SESSION_KEY_PREFIX + item.session;
    const group = sources.get(key) ?? [];
    group.push(item);
    sources.set(key, group);
  }
  const keys = [...sources.keys()];
  const incidents = new Map<string, Item[]>();
  for (let i = 0; i < keys.length; i += 1000) {
    await check();
    const runs = await db.all<Run>(
      `SELECT j.session_key, j.id, j.status, j.tenant_id, j.task_id, j.agent_id,
        j.completed_at, j.run_stage, j.failure_stage, s.updated_at,
        COALESCE(NULLIF(j.failure_code,''), CASE WHEN j.semantic_outcome_missing=1
          OR j.runtime_end_error ILIKE '%without required lifecycle outcome%' THEN 'missing_required_outcome' ELSE 'unknown' END) AS code,
        CASE
          WHEN t.tenant_id IS DISTINCT FROM j.tenant_id THEN 'unmatched'
          WHEN t.active_instance_id IS NOT NULL THEN 'active'
          WHEN t.paused_at IS NOT NULL THEN 'paused'
          WHEN EXISTS (SELECT 1 FROM task_decisions d WHERE d.task_id=j.task_id AND d.action IS NULL) THEN 'pending_review'
          WHEN s.status='active' OR EXISTS (SELECT 1 FROM canonical_chat_sessions c WHERE c.session_key=j.session_key)
            THEN 'referenced'
        END AS protection
      FROM job_instances j LEFT JOIN sessions s ON s.external_key=j.session_key
      LEFT JOIN tasks t ON t.id=j.task_id WHERE j.session_key=ANY(?::text[]) ORDER BY j.id`,
      keys.slice(i, i + 1000),
    );
    const bySession = new Map<string, Run[]>();
    for (const run of runs) {
      const list = bySession.get(run.session_key) ?? [];
      list.push(run);
      bySession.set(run.session_key, list);
    }
    for (const [key, rows] of bySession) {
      const shared = sources.get(key)!;
      if (shared.length > 1) {
        for (const item of shared) item.reason = 'shared';
        continue;
      }
      const item = shared[0];
      const run = rows[0];
      if (item.reason === 'incomplete') continue;
      if (
        rows.every((r) => r.status === run.status) &&
        ['done', 'failed', 'cancelled'].includes(run.status)
      ) {
        item.status = run.status;
      }
      if (rows.some((r) => !['done', 'failed', 'cancelled'].includes(r.status))) item.reason = 'active';
      else if (new Set(rows.map((r) => r.status)).size > 1) item.reason = 'mixed';
      else if (rows.length > 1) item.reason = 'shared';
      else if (
        run.protection === 'unmatched' ||
        !run.tenant_id ||
        !run.task_id ||
        !timestamp(run.completed_at)
      )
        item.reason = 'unmatched';
      else {
        item.taskId = run.task_id;
        item.tenantId = run.tenant_id;
        item.agentId = run.agent_id;
        item.instanceId = run.id;
        item.modified = Math.max(item.modified, timestamp(run.completed_at), timestamp(run.updated_at));
        if (run.status === 'failed') {
          item.failure = [
            'missing_required_outcome',
            'sign_in_required',
            'provider_limit',
            'timeout',
          ].includes(run.code)
            ? run.code
            : 'other';
          const incident = JSON.stringify([
            run.tenant_id,
            run.task_id,
            run.agent_id,
            run.failure_stage,
            run.code,
          ]);
          const group = incidents.get(incident) ?? [];
          group.push(item);
          incidents.set(incident, group);
        }
        if (run.protection) item.reason = run.protection;
        else if (run.run_stage === 'chat') item.reason = 'referenced';
        else if (run.status === 'done' && !policy.includeSuccessful) item.reason = 'success_disabled';
        else if (run.status !== 'failed' && run.status !== 'done') item.reason = 'unmatched';
        else {
          const hours = run.status === 'failed' ? policy.failedHours : policy.successDays * 24;
          item.reason = Date.now() - item.modified >= hours * 3600000 ? 'age_eligible' : 'recent';
        }
      }
    }
  }
  for (const group of incidents.values()) {
    group.sort((a, b) => a.instanceId! - b.instanceId!);
    for (const sample of [...group.slice(0, policy.exampleCount), ...group.slice(-policy.exampleCount)]) {
      if (sample.reason === 'age_eligible') sample.reason = 'example';
    }
  }
}

async function classifyWorkspaces(db: Db, entries: Candidate[], policy: Policy) {
  const ids = entries.flatMap((i) => (i.taskId ? [i.taskId] : []));
  if (!ids.length) return;
  const rows = await db.all<{
    id: number;
    status: string;
    workflow_id: number;
    tenant_id: number;
    busy: boolean;
  }>(
    `SELECT t.id,t.status,t.workflow_id,t.tenant_id, (t.active_instance_id IS NOT NULL OR t.paused_at IS NOT NULL
      OR EXISTS(SELECT 1 FROM job_instances j WHERE j.task_id=t.id AND j.status IN ('running','queued','dispatched'))
      OR EXISTS(SELECT 1 FROM task_decisions d WHERE d.task_id=t.id AND d.action IS NULL)) AS busy
      FROM tasks t WHERE t.id=ANY(?::bigint[])`,
    ids,
  );
  const tasks = new Map(rows.map((r) => [r.id, r]));
  const statuses = new Map<number, string[]>();
  for (const item of entries) {
    if (!item.taskId || item.reason === 'incomplete') continue;
    const task = tasks.get(item.taskId);
    if (!task?.tenant_id) {
      delete item.taskId;
      continue;
    }
    item.tenantId = task.tenant_id;
    if (!statuses.has(task.workflow_id))
      statuses.set(
        task.workflow_id,
        await listConfiguredTerminalStatuses(db, { workflowId: task.workflow_id }),
      );
    if (item.reason === 'leased') continue;
    if (task.busy) item.reason = 'active';
    else if (!statuses.get(task.workflow_id)!.includes(task.status)) item.reason = 'nonterminal';
    else if (!item.generated) item.reason = 'source';
    else if (Date.now() - item.modified < policy.workspaceHours * 3600000) item.reason = 'recent';
    else item.reason = 'generated_review';
  }
}

// lstat only. No Git commands, cleanup helpers, transcript reads or filesystem
// writes. Stop at links, filesystem boundaries and uninspectable subtrees.
async function measure(
  root: string,
  device: number,
  summary: RootSummary,
  check: Checkpoint,
  targets: ReturnType<typeof releaseTargets>,
  policy: Policy,
) {
  const groups = new Map<string, Candidate>();
  const category = summary.category;
  const transcripts = new Set<string>();
  const incompleteSessions = new Set<string>();
  let visited = 0;
  const partial = (item?: Candidate) => {
    summary.skipped++;
    summary.state = 'partial';
    if (item) item.reason = 'incomplete';
  };
  function group(parts: string[], stat: Stats) {
    let key = parts[0];
    let session: string | undefined;
    let taskId: number | undefined;
    if (category === 'sessions') {
      const name = parts[1]?.replace(/\.jsonl$/, '');
      if (
        name &&
        name === name.trim() &&
        isClaudeSessionId(name) &&
        (parts[1].endsWith('.jsonl') ? stat.isFile() : stat.isDirectory())
      ) {
        session = name;
        key += '/' + name;
        if (stat.isFile()) transcripts.add(key);
      } else key += '/other';
    }
    if (category === 'workspaces') {
      const match = parts[1]?.match(/^(?:task-|agent-hq-task-)(\d+)$/);
      if (match && Number.isSafeInteger(Number(match[1]))) {
        key += '/' + parts[1];
        taskId = Number(match[1]);
      } else key += '/other';
    }
    const found = groups.get(key);
    if (found) return found;
    const item: Candidate = {
      category,
      identity: digest([category, root, key, device, stat.ino].join('\0')),
      bytes: 0,
      modified: 0,
      review: false,
      reviewBytes: 0,
      files: 0,
      reason: category === 'backups' ? 'backup_unverified' : 'unmatched',
      session,
      taskId,
    };
    if (category === 'releases') {
      const revision = commit(key.split('-')[0]);
      if (revision) item.revision = revision;
      item.reason =
        revision && Object.values(targets).includes(revision) ? 'deployment' : 'release_unverified';
    }
    groups.set(key, item);
    return item;
  }

  async function walk(dir: string, parts: string[], owner?: Candidate, generated = false) {
    if (parts.length > 64) {
      partial(owner);
      return;
    }
    const canonical = await fs.realpath(dir).catch(() => null);
    if (canonical !== dir) {
      partial(owner);
      return;
    }
    const handle = await fs.opendir(dir).catch(() => null);
    if (!handle) {
      partial(owner);
      return;
    }
    for await (const entry of handle) {
      if (++visited % 256 === 0) await check();
      const child = path.join(dir, entry.name);
      const stat = await fs.lstat(child).catch(() => null);
      if (!stat || stat.dev !== device || stat.isSymbolicLink() || (!stat.isDirectory() && !stat.isFile())) {
        if (category === 'sessions' && parts.length === 1) {
          incompleteSessions.add(parts[0] + '/' + entry.name.replace(/\.jsonl$/, ''));
        }
        partial(owner);
        continue;
      }
      const names = [...parts, entry.name];
      const item = owner ?? group(names, stat);
      if (!owner && item.taskId && stat.isDirectory() && (await hasWorkspaceLock(child)))
        item.reason = 'leased';
      const container =
        !owner &&
        parts.length === 0 &&
        (category === 'sessions' || category === 'workspaces') &&
        stat.isDirectory();
      if (
        entry.name === '.git' &&
        ((category === 'workspaces' && parts.length === 2) || (category === 'releases' && parts.length === 1))
      )
        item.linked = stat.isFile();
      // Never label arbitrary vendor or virtual environment contents as rebuildable.
      // Only count recognized build output and locked package dependencies.
      let build = generated;
      if (!build && category === 'workspaces' && stat.isDirectory() && !names.includes('.git')) {
        if (entry.name === '.next') build = true;
        if (entry.name === 'node_modules') {
          const regular = async (name: string) =>
            (await fs.lstat(path.join(dir, name)).catch(() => null))?.isFile();
          build =
            !!(await regular('package.json')) &&
            !!(
              (await regular('package-lock.json')) ||
              (await regular('pnpm-lock.yaml')) ||
              (await regular('yarn.lock'))
            );
        }
      }
      if (!container) item.modified = Math.max(item.modified, Math.floor(stat.mtimeMs));
      if (stat.isFile()) {
        if (stat.nlink !== 1) {
          partial(item);
          continue;
        }
        const size = stat.blocks == null ? stat.size : stat.blocks * 512;
        item.files!++;
        item.bytes += size;
        if (build) item.generated = (item.generated ?? 0) + size;
      } else {
        await walk(child, names, container ? undefined : item, build);
      }
    }
  }
  await walk(root, []);
  for (const [key, item] of groups) {
    if (item.session && (!transcripts.has(key) || incompleteSessions.has(key))) item.reason = 'incomplete';
  }
  const result = [...groups.values()].filter((i) => i.files || i.reason === 'incomplete');
  for (const item of result) {
    if (item.reason === 'release_unverified' && Date.now() - item.modified < policy.releaseDays * 86400000)
      item.reason = 'recent';
  }
  return result;
}

export async function inventory(
  db: Db,
  roots: Roots,
  policy: Policy,
  check: Checkpoint,
  config: HostConfig = { roots },
  kind: 'scan' | 'preview' = 'preview',
) {
  const summaries: RootSummary[] = [];
  const items: Item[] = [];
  const seen: string[] = [];
  const targets = releaseTargets(config);
  const home = await fs.realpath(os.homedir());
  const system = (await fs.stat(home)).dev;
  let remaining = kind === 'preview' ? policy.previewGiB * GiB : Infinity;
  for (const category of categories) {
    await check();
    const configured = roots[category];
    const summary: RootSummary = {
      category,
      state: 'unconfigured',
      bytes: 0,
      count: 0,
      reviewBytes: 0,
      skipped: 0,
    };
    summaries.push(summary);
    if (!configured) continue;
    summary.state = 'unavailable';
    if (typeof configured !== 'string' || !path.isAbsolute(configured)) continue;
    const root = await fs.realpath(configured).catch(() => null);
    if (!root || root === path.parse(root).root || root === home || home.startsWith(root + path.sep))
      continue;
    const stat = await fs.stat(root).catch(() => null);
    const volume = await fs.statfs(root).catch(() => null);
    if (!stat?.isDirectory() || !volume) continue;
    const expected = config.devices?.[category];
    if (expected !== undefined && String(stat.dev) !== expected) {
      summary.state = 'device_changed';
      continue;
    }
    if (
      seen.some(
        (other) => root === other || root.startsWith(other + path.sep) || other.startsWith(root + path.sep),
      )
    ) {
      summary.state = 'overlap';
      continue;
    }
    seen.push(root);
    summary.volume = digest(String(stat.dev));
    summary.external = stat.dev !== system;
    summary.free = volume.bavail * volume.bsize;
    summary.capacity = volume.blocks * volume.bsize;
    summary.state = 'ready';
    const entries = await measure(root, stat.dev, summary, check, targets, policy);
    const finalRoot = await fs.realpath(configured).catch(() => null);
    const finalStat = await fs.stat(root).catch(() => null);
    if (root !== finalRoot || stat.dev !== finalStat?.dev || stat.ino !== finalStat.ino) {
      summary.state = 'device_changed';
      continue;
    }
    if (category === 'sessions') await classifySessions(db, entries, policy, check);
    if (category === 'workspaces') await classifyWorkspaces(db, entries, policy);
    entries.sort((a, b) => a.modified - b.modified || a.identity.localeCompare(b.identity));
    for (const entry of entries) {
      const amount =
        entry.reason === 'age_eligible'
          ? entry.bytes
          : entry.reason === 'generated_review'
            ? (entry.generated ?? 0)
            : 0;
      if (amount > remaining) entry.reason = 'preview_cap';
      else if (amount > 0) {
        remaining -= amount;
        entry.review = true;
        entry.reviewBytes = amount;
      }
      summary.bytes += entry.bytes;
      summary.reviewBytes += entry.reviewBytes;
      summary.count++;
      // Only return opaque identifiers. The join key stays in memory for this scan.
      const { session: _session, ...snapshot } = entry;
      items.push(snapshot);
    }
  }
  return { roots: summaries, items, targets };
}
