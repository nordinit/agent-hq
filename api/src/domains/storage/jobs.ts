import type { Db } from '../../db/adapter/types';
import { hostConfig, hostKey, inventory } from './inventory';
import { defaults, type Policy, storedPolicy, validatePolicy } from './policy';

type Revision = { revision: number; policy: Policy };

export async function currentPolicy(db: Db): Promise<Revision> {
  const saved = await db.get<Revision>(
    'SELECT revision,policy FROM storage_policies WHERE host=? ORDER BY revision DESC LIMIT 1',
    hostKey(),
  );
  return saved
    ? { revision: saved.revision, policy: storedPolicy(saved.policy) }
    : { revision: 0, policy: defaults };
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
  if (!next) throw Object.assign(new Error('Retention changed. Reload before saving.'), { status: 409 });
  return next;
}

async function expireInterrupted(db: Db) {
  await db.run(
    `UPDATE storage_jobs SET status='interrupted', finished_at=now(), error='Scan stopped responding'
    WHERE host=? AND status='running' AND heartbeat_at < now() - interval '10 minutes'`,
    hostKey(),
  );
}

export async function overview(db: Db) {
  await expireInterrupted(db);
  // Older snapshots counted different locations. Never mix them into the new total.
  const latest = await db.get<{ finished_at: string; usage: Awaited<ReturnType<typeof inventory>> }>(
    `SELECT finished_at, summary->'usage' AS usage FROM storage_jobs
    WHERE host=? AND kind='scan' AND status='completed' AND summary->'usage' IS NOT NULL AND summary->>'version'='3'
    ORDER BY id DESC LIMIT 1`,
    hostKey(),
  );
  const last = await db.get<{ status: string }>(
    "SELECT status FROM storage_jobs WHERE host=? AND kind='scan' ORDER BY id DESC LIMIT 1",
    hostKey(),
  );
  return {
    updatedAt: latest?.finished_at ?? null,
    usage: latest?.usage ?? null,
    running: last?.status === 'running',
    failed: last?.status === 'failed' || last?.status === 'interrupted',
  };
}

export async function startInventory(db: Db) {
  await expireInterrupted(db);
  const { revision } = await currentPolicy(db);
  return db.get<{ id: number }>(
    `INSERT INTO storage_jobs(host,kind,revision,actor) VALUES (?,'scan',?,'operator')
    ON CONFLICT DO NOTHING RETURNING id`,
    hostKey(),
    revision,
  );
}

export async function runInventory(db: Db, id: number) {
  const host = hostKey();
  const claimed = await db.run(
    `UPDATE storage_jobs SET claimed_at=now(), heartbeat_at=now()
    WHERE id=? AND host=? AND kind='scan' AND actor='operator' AND status='running' AND claimed_at IS NULL`,
    id,
    host,
  );
  if (!claimed.changes) return;
  let checked = Date.now();
  try {
    const check = async () => {
      if (Date.now() - checked < 1000) return;
      const alive = await db.run(
        `UPDATE storage_jobs SET heartbeat_at=now() WHERE id=? AND host=?
        AND status='running' AND NOT cancel_requested`,
        id,
        host,
      );
      if (!alive.changes) throw new Error('Scan interrupted');
      checked = Date.now();
    };
    const usage = await inventory(db, await hostConfig(), check);
    await db.run(
      `UPDATE storage_jobs SET status='completed', finished_at=now(), summary=?::jsonb
      WHERE id=? AND host=? AND status='running'`,
      JSON.stringify({ version: 3, usage }),
      id,
      host,
    );
  } catch {
    // Host filesystem errors can contain private paths.
    await db.run(
      `UPDATE storage_jobs SET status='failed',finished_at=now(),error='Storage refresh failed'
      WHERE id=? AND host=? AND status='running'`,
      id,
      host,
    );
  }
}
