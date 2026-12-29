import { Router, type Request, type Response } from 'express';
import { getDb } from '../db/client';
import type { Db } from '../db/adapter/types';
import { resolveTenantIdFromRequest } from '../lib/tenantContext';
import { hostKey, categories, type Item } from '../domains/storage/inventory';
import {
  currentPolicy,
  expireInterrupted,
  jobFields,
  runInventory,
  savePolicy,
  scopedItem,
  startInventory,
} from '../domains/storage/jobs';
import { validatePolicy } from '../domains/storage/policy';
import { dispatchFailureBackoffSeconds } from '../lib/dispatchBackoff';

const router = Router();
router.use((req, res, next) => {
  res.set('Cache-Control', 'private, no-store');
  if (req.apiCredential !== 'operator' || req.mcpIdentity || req.person) {
    return res.status(403).json({ error: 'Host operator required' });
  }
  next();
});

function endpoint(handler: (db: Db, req: Request, res: Response) => Promise<unknown>) {
  return async (req: Request, res: Response) => {
    try {
      await handler(getDb(), req, res);
    } catch (error) {
      const status = (error as { status?: number })?.status;
      if (error instanceof Error && (status === 400 || status === 409))
        return res.status(status).json({ error: error.message });
      return res.status(500).json({ error: 'Storage request failed' });
    }
  };
}

function positive(value: unknown) {
  if (typeof value !== 'string' || !/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw Object.assign(new Error('Invalid ID or pagination'), { status: 400 });
  }
  return Number(value);
}

router.get(
  '/policy',
  endpoint(async (db, _req, res) => res.json(await currentPolicy(db))),
);
router.put(
  '/policy',
  endpoint(async (db, req, res) => {
    if (!req.body || Object.keys(req.body).some((k) => !['revision', 'policy'].includes(k))) {
      return res.status(400).json({ error: 'Expected a policy and revision' });
    }
    return res.json(await savePolicy(db, req.body.revision, req.body.policy));
  }),
);

router.get(
  '/overview',
  endpoint(async (db, req, res) => {
    const tenant = await resolveTenantIdFromRequest(db, req);
    await expireInterrupted(db);
    const last = await db.all(
      `SELECT ${jobFields} FROM storage_jobs WHERE host=? AND status='completed' ORDER BY id DESC LIMIT 2`,
      hostKey(),
    );
    const active = await db.get(
      `SELECT ${jobFields} FROM storage_jobs WHERE host=? AND status='running'`,
      hostKey(),
    );
    const tasks = await db.all(
      `SELECT id, workflow_id, status, paused_at, active_instance_id, dispatch_retry
    FROM tasks WHERE tenant_id=? AND dispatch_retry IS NOT NULL
    ORDER BY (dispatch_retry->>'hold' IS NOT NULL) DESC, id DESC LIMIT 50`,
      tenant,
    );
    return res.json({
      latest: last[0] ?? null,
      previous: last[1] ?? null,
      active: active ?? null,
      tasks,
      retries: [1, 2, 3].map(dispatchFailureBackoffSeconds),
    });
  }),
);

router.get(
  '/jobs',
  endpoint(async (db, req, res) => {
    const before = req.query.before === undefined ? Number.MAX_SAFE_INTEGER : positive(req.query.before);
    const jobs = await db.all<{ id: number }>(
      `SELECT ${jobFields} FROM storage_jobs WHERE host=? AND id<? ORDER BY id DESC LIMIT 21`,
      hostKey(),
      before,
    );
    const revisions = await db.all(
      'SELECT revision,actor,created_at FROM storage_policies WHERE host=? ORDER BY revision DESC LIMIT 10',
      hostKey(),
    );
    return res.json({ jobs: jobs.slice(0, 20), next: jobs.length > 20 ? jobs[19].id : null, revisions });
  }),
);

router.get(
  '/jobs/:id',
  endpoint(async (db, req, res) => {
    const id = positive(req.params.id);
    const job = await db.get(`SELECT ${jobFields} FROM storage_jobs WHERE id=? AND host=?`, id, hostKey());
    if (!job) return res.status(404).json({ error: 'Unknown storage job' });
    const tenant = await resolveTenantIdFromRequest(db, req);
    const cursor = req.query.after === undefined ? 0 : positive(req.query.after);
    const filters = ['job_id=?', 'ordinal>?'];
    const values: unknown[] = [id, cursor];
    if (req.query.category) {
      if (!categories.some((c) => c === req.query.category))
        return res.status(400).json({ error: 'Unknown category' });
      filters.push("item->>'category'=?");
      values.push(req.query.category);
    }
    for (const key of ['reason', 'failure', 'review', 'status'] as const) {
      if (typeof req.query[key] === 'string') {
        if (key === 'failure') {
          filters.push("item->>'tenantId'=?");
          values.push(String(tenant));
        }
        filters.push(`item->>'${key}'=?`);
        values.push(req.query[key]);
      }
    }
    if (req.query.olderHours !== undefined) {
      filters.push("(item->>'modified')::bigint BETWEEN 1 AND ?");
      values.push(Date.now() - Math.min(87600, positive(req.query.olderHours)) * 3600000);
    }
    if (req.query.agent) {
      filters.push("item->>'tenantId'=? AND item->>'agentId'=?");
      values.push(String(tenant), String(positive(req.query.agent)));
    }
    const rows = await db.all<{ ordinal: number; item: Item }>(
      `SELECT ordinal,item FROM storage_items
    WHERE ${filters.join(' AND ')} ORDER BY ordinal LIMIT 51`,
      ...values,
    );
    return res.json({
      job,
      items: rows.slice(0, 50).map((row) => scopedItem(row.item, tenant)),
      next: rows.length > 50 ? rows[49].ordinal : null,
    });
  }),
);

function launch(kind: 'scan' | 'preview') {
  return endpoint(async (db, req, res) => {
    const keys = Object.keys(req.body ?? {});
    if (
      keys.length &&
      (kind !== 'preview' ||
        keys.length !== 2 ||
        !keys.includes('policy') ||
        !keys.includes('revision') ||
        !Number.isSafeInteger(req.body.revision) ||
        req.body.revision < 0)
    ) {
      return res
        .status(400)
        .json({ error: 'Only registered host roots and a validated preview policy are allowed' });
    }
    const draft = keys.length ? validatePolicy(req.body.policy) : undefined;
    const job = await startInventory(db, kind, null, req.body?.revision, draft);
    if (!job)
      return res
        .status(409)
        .json({ error: 'A job is running or the policy changed. Refresh and try again.' });
    res.status(202).json(job);
    setImmediate(() => {
      void runInventory(db, job.id).catch(() => console.error('[storage] Inventory unavailable'));
    });
  });
}
router.post('/scans', launch('scan'));
router.post('/previews', launch('preview'));
router.post(
  '/jobs/:id/cancel',
  endpoint(async (db, req, res) => {
    const result = await db.run(
      "UPDATE storage_jobs SET cancel_requested=true WHERE host=? AND id=? AND status='running'",
      hostKey(),
      positive(req.params.id),
    );
    if (!result.changes) return res.status(409).json({ error: 'Job is not running' });
    return res.json({ ok: true });
  }),
);

export default router;
