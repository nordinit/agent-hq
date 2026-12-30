import { createHmac, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import type { Db } from '../db/adapter/types';
import { tableExists } from '../db/introspection';
import { getCanonicalTaskCustomFields } from '../domains/tasks/evidence';

const key = z.string().regex(/^[a-z][a-z0-9_.-]{0,70}$/);
const list = z.array(key).max(128);
const id = z.number().int().positive().safe();
export const fields = [
  'review_commit',
  'qa_verified_commit',
  'review_url',
  'qa_tested_url',
  'deployed_commit',
  'lease_id',
  'environment_id',
  'commit_sha',
  'queue_id',
];
export const options = z
  .object({
    receive: z.boolean(),
    send: z.boolean(),
    url: z.string().max(1024),
    subscribe: list,
    publish: list,
    fields: list,
    types: list,
    scopes: z.array(z.object({ project: id, workflow: id.nullable() })).max(500),
  })
  .strict();
export type Settings = z.infer<typeof options>;
export type Integration = {
  id: number;
  tenant_id: number;
  slug: string;
  settings: Settings;
  revision: number;
  enabled: boolean;
};
export const emptySettings: Settings = {
  receive: false,
  send: false,
  url: '',
  subscribe: [],
  publish: [],
  fields: [],
  types: [],
  scopes: [],
};
export function allowed(s: Settings, project: number, workflow: number, type: string) {
  return (
    s.scopes?.some(
      (x) => x.project === Number(project) && (x.workflow === null || x.workflow === Number(workflow)),
    ) &&
    (!s.types.length || s.types.includes(type))
  );
}
export function endpoint(raw: string) {
  const url = new URL(raw);
  if (
    url.username ||
    url.password ||
    url.hash ||
    url.search ||
    !(url.protocol === 'https:' || (url.protocol === 'http:' && url.hostname === '127.0.0.1' && url.port))
  )
    throw Error('Use HTTPS or a loopback HTTP endpoint');
  return url;
}
export function signingKey(i: Pick<Integration, 'tenant_id' | 'slug'>) {
  const dir =
    process.env.AGENT_HQ_INTEGRATION_KEYS ||
    path.join(homedir(), '.config', 'agent-hq', 'integration-keys');
  const secret = readFileSync(
    path.join(dir, Number(i.tenant_id) + '-' + key.parse(i.slug) + '.key'),
    'utf8',
  ).trim();
  if (secret.length < 32) throw Error('Missing signing key');
  return secret;
}
export function sign(secret: string, direction: 'in' | 'out', stamp: string, body: string) {
  return createHmac('sha256', secret)
    .update(direction + '.' + stamp + '.' + body)
    .digest('hex');
}
export function verify(i: Integration, stamp: string, body: string, sig: string) {
  if (
    !/^\d{10}$/.test(stamp) ||
    Math.abs(Date.now() / 1000 - Number(stamp)) > 300 ||
    !/^[a-f0-9]{64}$/.test(sig)
  )
    return false;
  return timingSafeEqual(Buffer.from(sig), Buffer.from(sign(signingKey(i), 'in', stamp, body)));
}

// Use only the committed run's own identity and the most recent deployment receipt.
// Do not infer a reviewer from a free-text actor label or task assignment.
export async function enqueue(
  db: Db,
  taskId: number,
  previous: string,
  status: string,
  event: string,
  runId: number | null,
  actor: string,
) {
  if (!(await tableExists(db, 'integrations'))) return;
  const rows = await db.all<
    Integration & { project_id: number; workflow_id: number; task_type: string; custom_fields_json: string }
  >(
    `SELECT i.*,t.project_id,t.workflow_id,t.task_type,t.custom_fields_json FROM tasks t JOIN core.integrations i
     ON t.tenant_id=i.tenant_id WHERE t.id=? AND i.enabled AND i.settings->>'receive'='true'
     AND jsonb_exists(i.settings->'subscribe',?::text)`,
    taskId,
    event,
  );
  for (const i of rows) {
    const s = i.settings;
    if (!allowed(s, i.project_id, i.workflow_id, i.task_type)) continue;
    const agent = runId
      ? await db.get<{ agent_id: number }>(
          `SELECT j.agent_id FROM job_instances j JOIN agents a ON a.id=j.agent_id
      WHERE j.id=? AND j.task_id=? AND j.tenant_id=? AND j.task_outcome=? AND a.agent_kind='managed'
      AND (a.openclaw_agent_id=? OR a.slug=? OR a.name=?)`,
          runId,
          taskId,
          i.tenant_id,
          event,
          actor,
          actor,
          actor,
        )
      : undefined;
    const receipt = await db.get<Record<string, string>>(
      `SELECT lease_id,queue_id,environment_id,commit_sha FROM external_task_event_receipts
      WHERE task_id=? AND source='dev_environment_lease_manager' AND event='deployed_for_qa' AND processing_state='processed'
      ORDER BY id DESC LIMIT 1`,
      taskId,
    );
    const data = { ...getCanonicalTaskCustomFields({ ...i }), ...receipt };
    const evidence = Object.fromEntries(
      s.fields.filter((f) => fields.includes(f) && typeof data[f] === 'string').map((f) => [f, data[f]]),
    );
    const payload = {
      version: 1,
      tenant_id: i.tenant_id,
      project_id: i.project_id,
      workflow_id: i.workflow_id,
      task_id: taskId,
      task_type: i.task_type,
      previous_status: previous,
      current_status: status,
      outcome: event,
      instance_id: runId,
      agent_id: agent?.agent_id ?? null,
      evidence,
    };
    await db.run(
      `INSERT INTO core.integration_deliveries(tenant_id,integration_id,revision,task_id,event_name,payload)
      VALUES(?,?,?,?,?,?::jsonb)`,
      i.tenant_id,
      i.id,
      i.revision,
      taskId,
      event,
      JSON.stringify(payload),
    );
  }
}
export async function deliver(db: Db) {
  const d = await db.get<{
    id: number;
    integration_id: number;
    revision: number;
    attempts: number;
    payload: Record<string, unknown>;
    created_at: string;
  }>(`
    UPDATE core.integration_deliveries SET state='sending',attempts=attempts+1,due_at=now()+interval '60 seconds'
    WHERE id=(SELECT d.id FROM core.integration_deliveries d WHERE d.state IN ('queued','sending') AND d.due_at<=now()
     AND NOT EXISTS(SELECT 1 FROM core.integration_deliveries x WHERE x.integration_id=d.integration_id AND x.task_id=d.task_id
       AND x.id<d.id AND x.state IN ('queued','sending'))
     ORDER BY d.id LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING *`);
  if (!d) return false;
  let state = 'delivered',
    error: string | null = null;
  try {
    const i = await db.get<Integration>('SELECT * FROM core.integrations WHERE id=?', d.integration_id);
    if (!i?.enabled || !i.settings.receive || i.revision !== d.revision) {
      state = 'revoked';
      error = 'Subscription changed';
    } else {
      const body = JSON.stringify({ ...d.payload, event_id: String(d.id), occurred_at: d.created_at });
      const stamp = String(Math.floor(Date.now() / 1000));
      const response = await fetch(endpoint(i.settings.url), {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(10000),
        headers: {
          'content-type': 'application/json',
          'x-hq-time': stamp,
          'x-hq-signature': sign(signingKey(i), 'out', stamp, body),
        },
        body,
      });
      await response.body?.cancel();
      if (!response.ok) throw Error('HTTP ' + response.status);
    }
  } catch (e) {
    state = d.attempts >= 10 ? 'failed' : 'queued';
    error =
      e instanceof Error && /^HTTP \d+$/.test(e.message)
        ? e.message
        : 'Delivery failed. Check endpoint and signing key';
  }
  await db.run(
    `UPDATE core.integration_deliveries SET state=?,last_error=?,due_at=now()+?::int*interval '1 second',
    delivered_at=CASE WHEN ?::text='delivered' THEN now() END WHERE id=? AND attempts=?`,
    state,
    error,
    Math.min(300, 2 ** d.attempts),
    state,
    d.id,
    d.attempts,
  );
  return true;
}
export function startDelivery(db: Db) {
  let running = false;
  setInterval(async () => {
    if (running) return;
    running = true;
    try {
      for (let n = 0; n < 20 && (await deliver(db)); n++) {}
    } catch (e) {
      console.error('[integration delivery]', e instanceof Error ? e.message : 'error');
    } finally {
      running = false;
    }
  }, 2000).unref();
}
