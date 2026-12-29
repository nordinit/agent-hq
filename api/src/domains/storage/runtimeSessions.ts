import path from 'node:path';
import type { Db } from '../../db/adapter/types';
import { parseRunSessionKey } from '../../lib/sessionKeys';
import type { HostConfig, Run } from './inventory';

export type FileRuntime = 'claude-code' | 'codex' | 'hermes' | 'openclaw';
export type SessionRoot = { id: string; runtime: FileRuntime; root: string; device?: string };
export type Transcript = {
  project: string;
  file: string;
  key: string;
  sourceId: string;
  runtime: FileRuntime;
};
const uuid = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;
export const validUuid = (value: string) => uuid.test(value);

// The original projects directory remains a valid registration. Extra profiles
// are named only in trusted host configuration, never by a request or a run.
export function sessionRoots(config: HostConfig): SessionRoot[] {
  const roots = config.runtimeSessions ?? [];
  const ids = new Set(['sessions']);
  if (!Array.isArray(roots)) throw new Error('Invalid runtime session roots');
  for (const entry of roots) {
    if (
      !entry ||
      typeof entry.id !== 'string' ||
      typeof entry.root !== 'string' ||
      !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(entry.id) ||
      ids.has(entry.id) ||
      !['codex', 'hermes', 'openclaw'].includes(entry.runtime) ||
      !path.isAbsolute(entry.root)
    )
      throw new Error('Invalid runtime session registration');
    ids.add(entry.id);
  }
  return config.roots.sessions
    ? [
        {
          id: 'sessions',
          runtime: 'claude-code',
          root: config.roots.sessions,
          device: config.devices?.sessions,
        },
        ...roots,
      ]
    : roots;
}

export function nativeId(key: string) {
  return key.replace(/^(claude-code|codex):/, '');
}

export function pinned(pins: Set<string>, key: string) {
  return pins.has(key.toLowerCase()) || pins.has(nativeId(key).toLowerCase());
}

function rollout(file: string) {
  const id = /^rollout-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-([a-f\d-]+)\.jsonl$/i.exec(file)?.[1];
  return id && validUuid(id) ? id : null;
}

export function validTranscript(t: Transcript) {
  const { project, file, key, runtime } = t;
  if (
    (project &&
      !project.split('/').every((part) => part && part !== '.' && part !== '..' && !/[\\\0]/.test(part))) ||
    !file ||
    /[\\/\0]/.test(file)
  )
    return false;
  switch (runtime) {
    case 'claude-code':
      return (
        !!project &&
        !project.includes('/') &&
        key.startsWith('claude-code:') &&
        validUuid(nativeId(key)) &&
        file === nativeId(key) + '.jsonl'
      );
    case 'codex':
      return (
        /^\d{4}\/\d\d\/\d\d$/.test(project) &&
        file.startsWith('rollout-' + project.replaceAll('/', '-') + 'T') &&
        !!rollout(file) &&
        key === 'codex:' + rollout(file)
      );
    case 'hermes':
      return !!parseRunSessionKey(key) && /^[a-z0-9_-]+\.json$/i.test(file) && file !== 'sessions.json';
    case 'openclaw':
      return !!parseRunSessionKey(key) && !project && file.endsWith('.jsonl') && validUuid(file.slice(0, -6));
    default:
      return false;
  }
}

export function matchesRun(t: Transcript, run: Run) {
  if (!run.recorded_key || run.runtime !== t.runtime || run.session_key !== t.key || !validTranscript(t))
    return false;
  if (t.runtime === 'claude-code' || t.runtime === 'codex')
    return !run.native_id || run.native_id === nativeId(t.key);
  const parsed = parseRunSessionKey(t.key);
  return (
    parsed?.instanceId === run.id && parsed.durableRunId === (run.durable_run_id || null) && run.has_history
  );
}

// An import receipt is only a lookup key. Never open a path supplied by a
// message. Only a regular file independently discovered under a registered
// root can match, and ambiguous or shared references are excluded.
export async function importedFiles(db: Db, runtime: 'hermes' | 'openclaw') {
  const rows = await db.all<{ session_key: string | null; file: string | null }>(
    runtime === 'openclaw'
      ? `SELECT j.session_key, a.transcript_cursor->>'session_file' AS file
          FROM instance_artifacts a JOIN job_instances j ON j.id=a.instance_id
          WHERE a.transcript_cursor->>'session_file' IS NOT NULL`
      : `SELECT DISTINCT j.session_key, CASE WHEN m.event_meta IS JSON OBJECT
            THEN m.event_meta::json->>'hermes_session_file' END AS file
          FROM chat_messages m
          JOIN job_instances j ON j.id=m.instance_id AND j.agent_id=m.agent_id AND j.tenant_id=m.tenant_id
          WHERE m.id LIKE 'hermes-json-%' AND m.event_meta LIKE '%hermes_session_file%'`,
  );
  const result = new Map<string, string | null>();
  for (const { file, session_key } of rows) {
    if (typeof file !== 'string' || !path.isAbsolute(file)) continue;
    result.set(file, result.has(file) && result.get(file) !== session_key ? null : session_key);
  }
  return result;
}

export function transcriptFor(
  profile: SessionRoot,
  root: string,
  parent: string,
  name: string,
  refs?: Map<string, string | null>,
): Transcript | null {
  const project = path.relative(root, parent);
  let file = name;
  let key: string | null | undefined;
  switch (profile.runtime) {
    case 'claude-code': {
      const id = name.replace(/\.jsonl$/, '');
      key = 'claude-code:' + id;
      file = id + '.jsonl';
      break;
    }
    case 'codex':
      key = 'codex:' + rollout(name);
      break;
    default:
      key = refs?.get(path.join(parent, name));
  }
  if (!key) return null;
  const entry = { sourceId: profile.id, runtime: profile.runtime, project, file, key };
  return validTranscript(entry) ? entry : null;
}
