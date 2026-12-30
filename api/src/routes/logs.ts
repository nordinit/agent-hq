import { Router, Request, Response } from 'express';
import { getDb } from '../db/client';
import { resolveTenantIdFromRequest } from '../lib/tenantContext';
import { instanceTenantScope, logTenantScope } from '../lib/runtimeTenantScope';

const router = Router();

// GET /api/v1/logs
router.get('/', async (req: Request, res: Response) => {
  try {
    const db = getDb();
    const tenantId = await resolveTenantIdFromRequest(db, req);
    const { agent_id, level, from, to, limit, instance_id } = req.query as {
      agent_id?: string;
      level?: string;
      from?: string;
      to?: string;
      limit?: string;
      instance_id?: string;
    };

    const conditions: string[] = [];
    const params: (string | number)[] = [];
    const tenantScope = await logTenantScope(db, 'l', tenantId);
    conditions.push(tenantScope.sql);
    params.push(...tenantScope.params as (string | number)[]);

    if (agent_id) {
      conditions.push('l.agent_id = ?');
      params.push(Number(agent_id));
    }
    if (typeof req.query.q === 'string' && req.query.q.trim()) {
      conditions.push('strpos(lower(l.message), lower(?)) > 0');
      params.push(req.query.q.trim());
    }
    if (from) {
      conditions.push('l.created_at::timestamptz >= ?::timestamptz');
      params.push(from);
    }
    if (to) {
      conditions.push('l.created_at::timestamptz <= ?::timestamptz');
      params.push(to);
    }
    if (instance_id) {
      conditions.push('l.instance_id = ?');
      params.push(Number(instance_id));
    }

    const page = req.query.page === '1';
    const size = Number(limit ?? 100);
    const cursor = req.query.before_id;
    if (![size, ...[agent_id, instance_id, cursor].filter(v => v !== undefined).map(Number)].every(n => Number.isSafeInteger(n) && n > 0)
      || [from, to].some(t => t && !Number.isFinite(Date.parse(t)))) {
      return res.status(400).json({ error: 'Invalid log filter or page size' });
    }
    const take = Math.min(size, 500);
    const counts = page && !cursor ? await db.all<{level: string; total: number}>(`
      SELECT l.level, count(*)::integer AS total FROM logs l
      WHERE ${conditions.join(' AND ')} GROUP BY l.level`, ...params) : [];
    if (level) {
      conditions.push('l.level = ?');
      params.push(level);
    }
    if (cursor) {
      const before = req.query.before;
      if (typeof before !== 'string' || !Number.isFinite(Date.parse(before))) {
        return res.status(400).json({ error: 'Invalid log cursor' });
      }
      conditions.push('(l.created_at::timestamptz, l.id) < (?::timestamptz, ?)');
      params.push(before, Number(cursor));
    }
    const logs = await db.all(`
      SELECT l.*, a.name as agent_name
      FROM logs l
      LEFT JOIN agents a ON a.id = l.agent_id
      WHERE ${conditions.join(' AND ')}
      ORDER BY l.created_at::timestamptz DESC, l.id DESC
      LIMIT ?
    `, ...params, take + Number(page));
    if (!page) return res.json(logs);
    res.json({
      entries: logs.slice(0, take),
      more: logs.length > take,
      counts: Object.fromEntries(counts.map(row => [row.level, row.total])),
    });
  } catch (err) {
    res.status(500).json({ error: String(err) });
  }
});

// GET /api/v1/instances — all instances for Kanban
// Reads job_title from agents table directly.
router.get('/instances', async (req: Request, res: Response) => {
  try {
    const db = getDb();
    const tenantId = await resolveTenantIdFromRequest(db, req);
    const tenantScope = await instanceTenantScope(db, 'ji', tenantId);
    const instances = await db.all(`
      SELECT ji.*, a.job_title as job_title, a.name as agent_name, a.session_key as agent_session_key
      FROM job_instances ji
      LEFT JOIN agents a ON a.id = ji.agent_id
      WHERE ${tenantScope.sql}
      ORDER BY ji.created_at DESC
      LIMIT 200
    `, ...tenantScope.params);
    res.json(instances);
  } catch (err) {
    res.status(500).json({ error: String(err) });
  }
});

export default router;
