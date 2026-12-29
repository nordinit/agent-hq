import { Router, type Request, type Response } from 'express';
import { getDb } from '../db/client';
import type { Db } from '../db/adapter/types';
import { currentPolicy, overview, runInventory, savePolicy, startInventory } from '../domains/storage/jobs';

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
  endpoint(async (db, _req, res) => res.json(await overview(db))),
);

router.post(
  '/scans',
  endpoint(async (db, req, res) => {
    if (Object.keys(req.body ?? {}).length)
      return res.status(400).json({ error: 'Only registered storage can be measured' });
    const job = await startInventory(db);
    if (job)
      setImmediate(() => {
        void runInventory(db, job.id).catch(() => console.error('[storage] Refresh unavailable'));
      });
    return res.status(202).json({ running: true });
  }),
);

export default router;
