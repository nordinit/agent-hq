import type { Db } from '../../db/adapter/types';
import { hostConfig, hostKey, inventory, type Item } from './inventory';
import { defaults, type Policy, scheduledDate, validatePolicy } from './policy';

export const jobFields =
  'id, kind, actor, revision, status, started_at, finished_at, cancel_requested, draft, summary, error';
type Revision = { revision: number; policy: Policy };

export async function currentPolicy(db: Db): Promise<Revision> {
  return (
    (await db.get<Revision>(
      'SELECT revision,policy FROM storage_policies WHERE host=? ORDER BY revision DESC LIMIT 1',
      hostKey(),
    )) ?? { revision: 0, policy: defaults }
  );
}

export async function savePolicy(db: Db, expected: number, input: unknown) {
  const policy = validatePolicy(input);
  if (!Number.isSafeInteger(expected) || expected < 0)
    throw Object.assign(new Error('Invalid revision'), { status: 400 });
  const next = await db.get<Revision>(
    `INSERT INTO storage_policies(host, revision, policy, actor)
      SELECT ?, ?, ?::jsonb, 'operator'
      WHERE COALESCE((SELECT max(revision) FROM storage_policies WHERE host=?),0)=?
      ON CONFLICT DO NOTHING RETURNING revision, policy`,
    hostKey(),
    expected + 1,
    JSON.stringify(policy),
    hostKey(),
    expected,
  );
  if (!next) throw Object.assign(new Error('Policy changed. Reload before saving.'), { status: 409 });
  return next;
}

export async function expireInterrupted(db: Db) {
  await db.run(
    `UPDATE storage_jobs SET status='interrupted', finished_at=now(), error='Scan stopped responding'
    WHERE host=? AND status='running' AND heartbeat_at < now() - interval '10 minutes'`,
    hostKey(),
  );
}

export async function startInventory(
  db: Db,
  kind: 'scan' | 'preview',
  scheduled: string | null = null,
  expectedRevision?: number,
  draft?: Policy,
) {
  await expireInterrupted(db);
  const { revision } = await currentPolicy(db);
  if (expectedRevision !== undefined && expectedRevision !== revision) return null;
  return await db.get<{ id: number }>(
    `INSERT INTO storage_jobs(host,kind,revision,actor,scheduled_date,draft)
    VALUES (?,?,?,?,?::date,?::jsonb) ON CONFLICT DO NOTHING RETURNING id`,
    hostKey(),
    kind,
    revision,
    scheduled ? 'schedule' : 'operator',
    scheduled,
    draft ? JSON.stringify(validatePolicy(draft)) : null,
  );
}

async function publish(db: Db, id: number, revision: number, result: Awaited<ReturnType<typeof inventory>>) {
  const { items, ...summary } = result;
  const reasons: Record<string, { count: number; bytes: number }> = {};
  for (const item of items) {
    const bucket = (reasons[item.reason] ??= { count: 0, bytes: 0 });
    bucket.count++;
    bucket.bytes += item.bytes;
  }
  await db.withTransaction(async (tx) => {
    const updated = await tx.run(
      `UPDATE storage_jobs SET status='completed', finished_at=now(), summary=?::jsonb
      WHERE id=? AND host=? AND revision=? AND status='running' AND NOT cancel_requested`,
      JSON.stringify({ ...summary, reasons, itemCount: items.length }),
      id,
      hostKey(),
      revision,
    );
    if (!updated.changes) throw new Error('Cancelled or expired');
    for (let i = 0; i < items.length; i += 500) {
      await tx.run(
        `INSERT INTO storage_items(job_id,ordinal,item)
        SELECT ?, ?::int+ord, item FROM jsonb_array_elements(?::jsonb) WITH ORDINALITY AS rows(item,ord)`,
        id,
        i,
        JSON.stringify(items.slice(i, i + 500)),
      );
    }
    await tx.run(
      `DELETE FROM storage_items WHERE job_id IN (SELECT id FROM storage_jobs
      WHERE host=? AND status='completed' ORDER BY id DESC OFFSET 2)`,
      hostKey(),
    );
  });
}

// Jobs start only from an authenticated request or an operator-saved schedule.
// Never replay a job with a missing heartbeat or accept arbitrary worker inputs.
export async function runInventory(db: Db, id: number) {
  let checked = 0;
  try {
    const job = await db.get<{
      revision: number;
      actor: string;
      kind: 'scan' | 'preview';
      draft: Policy | null;
      cancel_requested: boolean;
    }>(
      `UPDATE storage_jobs SET claimed_at=now(),heartbeat_at=now()
        WHERE id=? AND host=? AND status='running' AND claimed_at IS NULL
        RETURNING revision, actor, kind, draft, cancel_requested`,
      id,
      hostKey(),
    );
    if (!job) return;
    const current = await currentPolicy(db);
    if (
      job.cancel_requested ||
      job.revision !== current.revision ||
      !(job.actor === 'operator' || (job.actor === 'schedule' && current.policy.nightly))
    ) {
      throw new Error('Stale job');
    }
    const check = async () => {
      if (Date.now() - checked < 1000) return;
      const alive = await db.run(
        `UPDATE storage_jobs SET heartbeat_at=now() WHERE id=? AND host=?
        AND status='running' AND NOT cancel_requested`,
        id,
        hostKey(),
      );
      if (!alive.changes) throw new Error('Cancelled or expired');
      checked = Date.now();
    };
    const config = await hostConfig();
    const result = await inventory(
      db,
      config.roots,
      validatePolicy(job.draft ?? current.policy),
      check,
      config,
      job.kind,
    );
    await publish(db, id, job.revision, result);
  } catch {
    // Filesystem exceptions frequently contain absolute paths.
    await db.run(
      `UPDATE storage_jobs SET status=CASE WHEN cancel_requested THEN 'cancelled' ELSE 'failed' END,
      finished_at=now(), error=CASE WHEN cancel_requested THEN NULL ELSE 'Check host configuration, access and policy revision' END
      WHERE id=? AND host=? AND status='running'`,
      id,
      hostKey(),
    );
  }
}

export async function scheduleStorageScan(db: Db, now = new Date()) {
  const current = await currentPolicy(db);
  const date = scheduledDate(current.policy, now);
  if (!date) return;
  const job = await startInventory(db, 'scan', date, current.revision);
  if (job) await runInventory(db, job.id);
}

export function startStorageScheduler(db: Db) {
  const tick = () => {
    void scheduleStorageScan(db).catch(() => console.error('[storage] Scheduled inventory unavailable'));
  };
  tick();
  setInterval(tick, 30000).unref();
}

export function scopedItem(item: Item, tenantId: number) {
  const { tenantId: owner, agentId, instanceId, taskId, failure, ...safe } = item;
  return owner === tenantId ? { ...safe, agentId, instanceId, taskId, failure } : safe;
}
