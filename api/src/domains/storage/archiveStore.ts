import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { gzip, gunzip } from 'node:zlib';
import type { Db } from '../../db/adapter/types';
import {
  claudeProjectSlug,
  isClaudeSessionId,
  resolveResumableSessionId,
} from '../../runtimes/claudeCode/resume';
import { CLAUDE_CODE_SESSION_KEY_PREFIX as prefix } from '../../runtimes/claudeCode/types';
import { hostConfig, hostKey } from './inventory';
import { validUuid, type FileRuntime } from './runtimeSessions';
import os from 'node:os';
import {
  archiveHost,
  type ArchiveHost,
  type Bundle,
  capacity,
  encodedLimit,
  hash,
  publish,
  readBounded,
  recover,
  requireSafe,
  validateBundle,
} from './archiveFiles';

export type Archive = {
  id: string;
  host: string;
  session_key: string;
  runtime_type: FileRuntime;
  source_id: string;
  instance_id: number;
  tenant_id: number;
  agent_id: number;
  digest: string;
  source_bytes: number;
  archive_bytes: number;
  state: 'verified' | 'archived' | 'restored';
};

export async function sessionLock(tx: Db, key: string) {
  await tx.value('SELECT pg_advisory_xact_lock(hashtextextended(?,0))', 'storage-session:' + key);
}

function name(host: ArchiveHost, row: Archive) {
  requireSafe(validUuid(row.id) && row.host === hostKey());
  return path.join(host.vault, row.id + '.ahq');
}

function associatedData(row: Archive) {
  return Buffer.from(
    JSON.stringify([
      'ahq-v1',
      row.id,
      row.host,
      row.session_key,
      row.runtime_type,
      row.source_id,
      row.instance_id,
      row.tenant_id,
      row.agent_id,
      row.digest,
    ]),
  );
}

export async function openArchive(host: ArchiveHost, row: Archive) {
  const data = await readBounded(name(host, row), encodedLimit + 65536);
  requireSafe(data.length === row.archive_bytes);
  const cipher = createDecipheriv('aes-256-gcm', host.key, data.subarray(0, 12));
  cipher.setAAD(associatedData(row));
  cipher.setAuthTag(data.subarray(-16));
  const zipped = Buffer.concat([cipher.update(data.subarray(12, -16)), cipher.final()]);
  const encoded = await promisify(gunzip)(zipped, { maxOutputLength: encodedLimit });
  requireSafe(
    hash(encoded) === row.digest &&
      host.profile.runtime === row.runtime_type &&
      host.profile.id === row.source_id,
  );
  const bundle: Bundle = JSON.parse(encoded.toString('utf8'));
  validateBundle(bundle, host, row.session_key);
  return bundle;
}

export async function seal(host: ArchiveHost, row: Archive, encoded: Buffer) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', host.key, iv);
  cipher.setAAD(associatedData(row));
  const data = Buffer.concat([
    iv,
    cipher.update(await promisify(gzip)(encoded)),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
  await capacity(host.vault, data.length);
  await publish(host.vault, name(host, row), data);
  row.archive_bytes = data.length;
  await openArchive(host, row);
}

async function restore(tx: Db, row: Archive, context?: ResumeContext) {
  const host = await archiveHost(false, row.source_id);
  const bundle = await openArchive(host, row);
  if (context) {
    requireSafe(
      row.runtime_type === 'claude-code' &&
        row.agent_id === context.agentId &&
        row.tenant_id === context.tenantId &&
        claudeProjectSlug(context.cwd) === bundle.project &&
        (await fs.realpath(path.join(context.claudeConfigHome, 'projects'))) === host.source,
    );
  }
  await recover(host, bundle, row.source_bytes);
  await tx.run("UPDATE storage_session_archives SET state='restored',restored_at=now() WHERE id=?", row.id);
}

export async function restoreArchive(db: Db, id: string) {
  requireSafe(validUuid(id));
  await db.withTransaction(async (tx) => {
    const key = await tx.value<string>(
      'SELECT session_key FROM storage_session_archives WHERE host=? AND id=?',
      hostKey(),
      id,
    );
    requireSafe(key);
    await sessionLock(tx, key);
    const row = await tx.get<Archive>(
      'SELECT * FROM storage_session_archives WHERE host=? AND id=? FOR UPDATE',
      hostKey(),
      id,
    );
    requireSafe(row);
    if (row.state !== 'restored') await restore(tx, row);
  });
}

// Called only after the Codex runtime validates the checkpoint, tenant and
// immutable boundary. A matching thread in another profile cannot authorize a restore.
export async function restoreCodexBeforeResume(
  db: Db,
  context: {
    sessionId: string;
    instanceId: number;
    agentId: number | null;
    tenantId: number | null;
    codexHome: string;
  },
) {
  const key = 'codex:' + context.sessionId;
  await db.withTransaction(async (tx) => {
    await sessionLock(tx, key);
    const rows = await tx.all<Archive>(
      'SELECT * FROM storage_session_archives WHERE session_key=? FOR UPDATE',
      key,
    );
    if (!rows.length) return;
    const row = rows.find((r) => r.host === hostKey());
    try {
      requireSafe(
        row &&
          row.runtime_type === 'codex' &&
          row.instance_id === context.instanceId &&
          row.agent_id === context.agentId &&
          row.tenant_id === context.tenantId,
      );
      const host = await archiveHost(false, row.source_id);
      requireSafe(host.source === (await fs.realpath(path.join(context.codexHome, 'sessions'))));
      const bundle = await openArchive(host, row);
      if (row.state === 'restored') {
        const file = path.join(host.source, bundle.project, bundle.file);
        const stat = await fs.lstat(file);
        requireSafe(stat.isFile() && stat.nlink === 1 && (await fs.realpath(file)) === file);
        return;
      }
      await recover(host, bundle, row.source_bytes);
      await tx.run(
        "UPDATE storage_session_archives SET state='restored',restored_at=now() WHERE id=?",
        row.id,
      );
    } catch {
      throw new Error('Could not safely restore the archived Codex thread in its original profile.');
    }
  });
}

// Reading history never restores files or changes the job. Only the original
// instance can read this archive, even if another run provides the same UUID.
export async function archivedTranscript(db: Db, instanceId: number, key: string) {
  const row = await db.get<Archive>(
    `SELECT a.* FROM storage_session_archives a
    JOIN job_instances j ON j.id=a.instance_id AND j.session_key=a.session_key
      AND j.agent_id=a.agent_id AND j.tenant_id=a.tenant_id
    WHERE a.host=? AND a.instance_id=? AND a.session_key=? AND a.state<>'restored'`,
    hostKey(),
    instanceId,
    key,
  );
  if (!row) return null;
  try {
    const bundle = await openArchive(await archiveHost(false, row.source_id), row);
    const transcript = bundle.entries.find((entry) => entry.name === bundle.file);
    requireSafe(transcript?.data);
    return Buffer.from(transcript.data, 'base64').toString('utf8');
  } catch {
    throw new Error('Archived runtime transcript unavailable. Check the archive volume and key.');
  }
}

// Both readers use the same registered Claude profile after a manual or
// automatic restore. Keep the default profile as a legacy fallback.
export async function readClaudeHistory(db: Db, instanceId: number | undefined, id: string) {
  if (!isClaudeSessionId(id) || id !== id.trim()) return null;
  if (instanceId != null) {
    const raw = await archivedTranscript(db, instanceId, prefix + id);
    if (raw !== null) return { raw, source: 'claude-code-archive' };
  }
  const config = await hostConfig();
  for (const folder of new Set([config.roots.sessions, path.join(os.homedir(), '.claude', 'projects')])) {
    if (!folder || !path.isAbsolute(folder)) continue;
    const root = await fs.realpath(folder).catch(() => null);
    if (!root) continue;
    const expected = folder === config.roots.sessions ? config.devices?.sessions : undefined;
    if (expected !== undefined && String((await fs.stat(root)).dev) !== expected) continue;
    for (const project of await fs.readdir(root, { withFileTypes: true })) {
      if (!project.isDirectory()) continue;
      const file = path.join(root, project.name, id + '.jsonl');
      const stat = await fs.lstat(file).catch(() => null);
      if (stat?.isFile() && stat.nlink === 1 && (await fs.realpath(file)) === file)
        return { raw: await fs.readFile(file, 'utf8'), source: 'claude-code-jsonl' };
    }
  }
  return null;
}

type ResumeContext = {
  requested: string;
  agentId: number | null;
  tenantId: number | null;
  instanceId?: number | null;
  claudeConfigHome: string;
  cwd: string;
};

// Coordinate with the eviction transaction. Persist the new reference before
// unlocking so an eligible session cannot disappear between resolution and use.
export async function resumeClaudeSession(db: Db, context: ResumeContext) {
  const id = context.requested.trim();
  if (!isClaudeSessionId(id)) return null;
  const key = prefix + id;
  return db.withTransaction(async (tx) => {
    await sessionLock(tx, key);
    const rows = await tx.all<Archive>(
      'SELECT * FROM storage_session_archives WHERE session_key=? FOR UPDATE',
      key,
    );
    const local = rows.find((row) => row.host === hostKey());
    if (rows.length) {
      try {
        requireSafe(local && local.tenant_id === context.tenantId && local.agent_id === context.agentId);
        if (local.state !== 'restored') await restore(tx, local, context);
        requireSafe(resolveResumableSessionId(context) === id);
      } catch {
        throw new Error(
          'Could not safely resume the archived Claude session. Restore it on its original host before retrying.',
        );
      }
    }
    const resolved = resolveResumableSessionId(context);
    if (resolved && context.instanceId != null) {
      const changed = await tx.run(
        'UPDATE job_instances SET session_key=? WHERE id=? AND agent_id=? AND tenant_id=?',
        key,
        context.instanceId,
        context.agentId,
        context.tenantId,
      );
      requireSafe(changed.changes === 1);
    }
    return resolved;
  });
}
