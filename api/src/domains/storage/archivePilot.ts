import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { Db } from '../../db/adapter/types';
import { promises as fs } from 'node:fs';
import { buildAgentHqRunContextBlock } from '../../runtimes/hermesTranscriptIngestion';
import { nativeId, pinned, sessionRoots, importedFiles, matchesRun } from './runtimeSessions';
import { currentPolicy } from './jobs';
import { type Candidate, failedCandidates, hostConfig, hostKey, lookupRuns, type Run } from './inventory';
import {
  archiveHost,
  type ArchiveHost,
  ensureClosed,
  hash,
  requireSafe,
  retire,
  readBounded,
  inputLimit,
  type Bundle,
  snapshot,
} from './archiveFiles';
import { type Archive, openArchive, seal, sessionLock } from './archiveStore';

const batchLimit = 25;
const byteLimit = 5 * 1024 ** 3;
type Item = { instanceId: number; fingerprint: string; bytes: number };
type Plan = { id: string; revision: number; items: Item[] };

const fingerprint = (host: ArchiveHost, run: Run, digest: string) =>
  hash(JSON.stringify([host.binding, run, digest]));

async function eligible(db: Db, revision: number, writing = false) {
  const config = await hostConfig();
  const saved = await currentPolicy(db);
  requireSafe(saved.revision === revision);
  const profiles = sessionRoots(config);
  requireSafe(profiles.length);
  for (const profile of profiles) await archiveHost(writing, profile.id);
  return failedCandidates(db, config, saved.policy.sessionDays);
}

// Treat database file references as hints until the native transcript confirms
// ownership. Repeat these checks under lock and after moving into quarantine.
async function verifyOwnership(db: Db, host: ArchiveHost, run: Run, bundle: Bundle) {
  requireSafe(matchesRun(bundle, run) && !pinned(host.pinned, run.session_key));
  const { runtime, file, project, key } = bundle;
  if (runtime === 'claude-code') return;
  const first = bundle.entries[0];
  requireSafe(first?.data && first.name === file);
  const raw = Buffer.from(first.data, 'base64').toString('utf8');
  if (runtime === 'codex') {
    const lines = raw.trim().split('\n');
    const header = JSON.parse(lines[0]);
    requireSafe(header.type === 'session_meta' && header.payload?.id === nativeId(key));
    for (const line of lines.slice(1)) requireSafe(JSON.parse(line).type !== 'session_meta');
    return;
  }
  const full = path.join(host.source, project, file);
  const refs = await importedFiles(db, runtime);
  requireSafe(refs.get(full) === key && [...refs.values()].filter((value) => value === key).length === 1);
  if (runtime === 'hermes') {
    const marker = buildAgentHqRunContextBlock({
      instanceId: run.id,
      taskId: run.task_id,
      sessionKey: key,
      durableRunId: run.durable_run_id,
    });
    const messages = JSON.parse(raw).messages;
    requireSafe(
      Array.isArray(messages) &&
        messages.some((m) => typeof m?.content === 'string' && m.content.startsWith(marker)),
    );
    requireSafe(raw.split('<Agent HQ run context>').length === 2);
    return;
  }
  const lines = raw.trimEnd().split('\n');
  const header = JSON.parse(lines[0]);
  const id = file.slice(0, -6);
  requireSafe(header.type === 'session' && header.id === id);
  for (const line of lines.slice(1)) requireSafe(JSON.parse(line).type !== 'session');
  const cursor = await db.value<string>(
    "SELECT transcript_cursor->>'line_index' FROM instance_artifacts WHERE instance_id=?",
    run.id,
  );
  requireSafe(Number(cursor) === lines.length);
  const names = await fs.readdir(host.source);
  requireSafe(!names.some((name) => name !== file && name.startsWith(id + '.')));
  if (names.includes('sessions.json')) {
    const index = (await readBounded(path.join(host.source, 'sessions.json'), inputLimit)).toString('utf8');
    const entries = JSON.parse(index);
    requireSafe(entries && typeof entries === 'object' && !Array.isArray(entries));
    const normalized = JSON.stringify(entries).toLowerCase();
    requireSafe(!normalized.includes(id.toLowerCase()) && !normalized.includes(key.toLowerCase()));
  }
}

export async function previewArchives(db: Db) {
  const { revision } = await currentPolicy(db);
  const candidates = await eligible(db, revision);
  const items: Item[] = [];
  let bytes = 0,
    skipped = 0;
  for (const { run, item } of candidates) {
    if (items.length === batchLimit) break;
    try {
      const host = await archiveHost(false, item.sourceId);
      const source = await snapshot(host, item);
      await verifyOwnership(db, host, run, source.bundle);
      if (bytes + source.bytes > byteLimit) break;
      await ensureClosed(path.join(host.source, item.project), source.bundle);
      items.push({
        instanceId: run.id,
        bytes: source.bytes,
        fingerprint: fingerprint(host, run, source.digest),
      });
      bytes += source.bytes;
    } catch {
      skipped++;
      // Bound repeated failures if the host cannot inspect open files.
      if (skipped >= batchLimit) break;
    }
  }
  const id = items.length ? randomUUID() : null;
  if (id)
    await db.run(
      `INSERT INTO storage_archive_plans(id,host,revision,actor,items)
    VALUES (?,?,?,'operator',?::jsonb) RETURNING id`,
      id,
      hostKey(),
      revision,
      JSON.stringify(items),
    );
  return {
    id,
    revision,
    bytes,
    skipped,
    candidates: candidates.length,
    instances: items.map((i) => i.instanceId),
  };
}

// Re-run eligibility under the same task lock as dispatch and the same
// session lock as resume. Do this both before publishing and before eviction.
async function revalidate(tx: Db, plan: Plan, selected: Item, candidate: Candidate) {
  const { run, item } = candidate;
  await tx.value('SELECT pg_advisory_xact_lock(hashtextextended(?,0))', 'storage-worker:' + hostKey());
  await sessionLock(tx, run.session_key);
  await tx.value('SELECT id FROM tasks WHERE id=? FOR UPDATE', run.task_id);
  await tx.value('SELECT id FROM job_instances WHERE id=? FOR UPDATE', run.id);
  await tx.exec('LOCK TABLE core.storage_policies IN SHARE MODE');
  const host = await archiveHost(true, item.sourceId);
  const saved = await currentPolicy(tx);
  requireSafe(saved.revision === plan.revision && !pinned(host.pinned, run.session_key));
  requireSafe(
    await tx.value(
      `SELECT 1 FROM storage_archive_plans WHERE id=? AND host=? AND actor='operator'
    AND claimed_at IS NOT NULL AND expires_at>now() AND finished_at IS NULL`,
      plan.id,
      hostKey(),
    ),
  );
  const rows = await lookupRuns(tx, [run.session_key]);
  requireSafe(
    rows.length === 1 &&
      !rows[0].protected &&
      rows[0].status === 'failed' &&
      rows[0].id === selected.instanceId,
  );
  const source = await snapshot(host, item);
  await verifyOwnership(tx, host, rows[0], source.bundle);
  requireSafe(
    source.bytes === selected.bytes && fingerprint(host, rows[0], source.digest) === selected.fingerprint,
  );
  await ensureClosed(path.join(host.source, item.project), source.bundle);
  return { host, source };
}

async function archiveOne(db: Db, plan: Plan, selected: Item, candidate: Candidate) {
  const { run } = candidate;
  const id = randomUUID();
  await db.withTransaction(async (tx) => {
    const { host, source } = await revalidate(tx, plan, selected, candidate);
    requireSafe(
      !(await tx.value(
        'SELECT 1 FROM storage_session_archives WHERE host=? AND session_key=?',
        hostKey(),
        run.session_key,
      )),
    );
    const row: Archive = {
      id,
      host: hostKey(),
      session_key: run.session_key,
      source_id: candidate.item.sourceId,
      runtime_type: candidate.item.runtime,
      tenant_id: run.tenant_id,
      agent_id: run.agent_id,
      instance_id: run.id,
      digest: source.digest,
      source_bytes: source.bytes,
      archive_bytes: 0,
      state: 'verified',
    };
    await seal(host, row, source.encoded);
    await tx.run(
      `INSERT INTO storage_session_archives
      (id,plan_id,host,session_key,source_id,runtime_type,tenant_id,agent_id,instance_id,source_bytes,archive_bytes,digest,state)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,'verified') RETURNING id`,
      row.id,
      plan.id,
      row.host,
      row.session_key,
      row.source_id,
      row.runtime_type,
      row.tenant_id,
      row.agent_id,
      row.instance_id,
      row.source_bytes,
      row.archive_bytes,
      row.digest,
    );
  });
  // Deliberately separate transactions. If this process stops after the first
  // rename, the committed row and ciphertext are still available for restore.
  return db.withTransaction(async (tx) => {
    const { host, source } = await revalidate(tx, plan, selected, candidate);
    const row = await tx.get<Archive>(
      "SELECT * FROM storage_session_archives WHERE id=? AND state='verified' FOR UPDATE",
      id,
    );
    requireSafe(row && row.digest === source.digest);
    const bundle = await openArchive(host, row);
    await retire(host, row.id, bundle, row.digest, async () => {
      // An unplugged volume, newly pinned session or late decision must still
      // roll back both renames while the entire original is recoverable.
      const current = await archiveHost(true, row.source_id);
      requireSafe(current.binding === host.binding);
      const rows = await lookupRuns(tx, [run.session_key]);
      requireSafe(rows.length === 1 && fingerprint(current, rows[0], row.digest) === selected.fingerprint);
      await verifyOwnership(tx, current, rows[0], await openArchive(current, row));
    });
    await tx.run("UPDATE storage_session_archives SET state='archived',archived_at=now() WHERE id=?", id);
    return {
      id,
      instanceId: row.instance_id,
      runtime: row.runtime_type,
      sourceBytes: row.source_bytes,
      archiveBytes: row.archive_bytes,
    };
  });
}

export async function executeArchives(db: Db, id: string, instances: number[]) {
  requireSafe(
    !db.inTransaction &&
      instances.length &&
      instances.length <= batchLimit &&
      instances.every((n) => Number.isSafeInteger(n) && n > 0) &&
      new Set(instances).size === instances.length,
  );
  requireSafe(
    (await hostConfig()).allowSessionArchives === true && process.env.AGENT_HQ_DISABLE_ARCHIVING !== '1',
  );
  const { revision } = await currentPolicy(db);
  const plan = await db.get<Plan>(
    `UPDATE storage_archive_plans SET claimed_at=now()
    WHERE host=? AND id=? AND actor='operator' AND revision=? AND expires_at>now() AND claimed_at IS NULL
    RETURNING id,revision,items`,
    hostKey(),
    id,
    revision,
  );
  requireSafe(plan);
  const items = plan.items.filter((i) => instances.includes(i.instanceId));
  requireSafe(items.length === instances.length && items.reduce((sum, i) => sum + i.bytes, 0) <= byteLimit);
  const candidates = await eligible(db, revision, true);
  const archived = [];
  const skipped: number[] = [];
  for (const selected of items) {
    const candidate = candidates.find((c) => c.run.id === selected.instanceId);
    if (!candidate) {
      skipped.push(selected.instanceId);
      continue;
    }
    try {
      archived.push(await archiveOne(db, plan, selected, candidate));
    } catch {
      skipped.push(selected.instanceId);
      // Leave the rest of the batch local on any unexpected change or I/O error.
      skipped.push(...items.slice(items.indexOf(selected) + 1).map((i) => i.instanceId));
      break;
    }
  }
  await db.run('UPDATE storage_archive_plans SET finished_at=now() WHERE id=?', id);
  return { archived, skipped };
}

export async function listArchives(db: Db) {
  return db.all(
    `SELECT id,instance_id,runtime_type,state,source_bytes,archive_bytes,verified_at,restored_at
    FROM storage_session_archives WHERE host=? ORDER BY verified_at DESC`,
    hostKey(),
  );
}
