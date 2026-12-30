import { Router, type Request, type Response } from 'express';
import { getDb } from '../db/client';
import { resolveTenantIdFromRequest } from '../lib/tenantContext';
import {
  allowed,
  emptySettings,
  endpoint,
  fields,
  options,
  signingKey,
  verify,
  type Integration,
} from '../lib/integrationEvents';
import { receiveTaskEvent } from './external-task-events';

const router = Router();
function guard(fn: import('express').RequestHandler): import('express').RequestHandler {
  return (req, res, next) => {
    Promise.resolve(fn(req, res, next)).catch(() => {
      if (!res.headersSent) res.status(500).json({ error: 'Integration operation failed' });
    });
  };
}
router.use(
  guard(async (req, res, next) => {
    if (req.mcpIdentity || !(req.apiCredential === 'operator' || req.tenantOperatorAuthorized))
      return res.sendStatus(403);
    res.locals.scope = await resolveTenantIdFromRequest(getDb(), req);
    next();
  }),
);
router.get(
  '/',
  guard(async (_req, res) => {
    const db = getDb(),
      tenant = res.locals.scope;
    const integrations = await db.all<Integration>(
      `SELECT * FROM core.integrations WHERE tenant_id=? ORDER BY name`,
      tenant,
    );
    const projects = await db.all(
      `SELECT p.id,p.name,w.id AS workflow,w.name AS workflow_name FROM projects p LEFT JOIN workflows w
    ON w.project_id=p.id WHERE p.tenant_id=? AND p.archived_at IS NULL ORDER BY p.name,w.name`,
      tenant,
    );
    const history = await db.all(
      `SELECT id,integration_id,task_id,event_name,state,attempts,created_at,last_error
    FROM core.integration_deliveries WHERE tenant_id=? ORDER BY id DESC LIMIT 250`,
      tenant,
    );
    const incoming = await db.all(
      `SELECT r.id,i.id AS integration_id,r.event AS event_name,r.task_id,r.processing_state AS state,r.created_at
    FROM external_task_event_receipts r JOIN tasks t ON t.id=r.task_id JOIN core.integrations i ON i.tenant_id=t.tenant_id AND i.slug=r.source
    WHERE i.tenant_id=? ORDER BY r.id DESC LIMIT 100`,
      tenant,
    );
    res.json({
      projects,
      fields,
      history,
      incoming,
      integrations: integrations.map((i) => {
        let configured = false;
        try {
          signingKey(i);
          configured = true;
        } catch {}
        return { ...i, configured, settings: { ...emptySettings, ...i.settings } };
      }),
    });
  }),
);
router.post(
  '/',
  guard(async (req, res) => {
    const db = getDb(),
      tenant = res.locals.scope;
    const { name, slug, revision, id } = req.body;
    if (
      typeof name !== 'string' ||
      !name.trim() ||
      name.length > 100 ||
      typeof slug !== 'string' ||
      !/^[a-z][a-z0-9_-]{1,60}$/.test(slug) ||
      (/^(agent_hq|client-)/.test(slug) && !id)
    )
      return res.status(400).json({ error: 'Invalid name or reserved key' });
    const parsed = options.safeParse(req.body.settings);
    if (!parsed.success) return res.status(400).json({ error: 'Invalid event settings' });
    const s = parsed.data;
    if (s.fields.some((f) => !fields.includes(f))) return res.sendStatus(400);
    if (s.receive || s.send) {
      if (!s.scopes.length) return res.status(400).json({ error: 'Select a project or workflow' });
      try {
        if (s.receive) endpoint(s.url);
        signingKey({ tenant_id: tenant, slug });
      } catch {
        return res
          .status(400)
          .json({ error: 'Check endpoint and provision the signing key before enabling events' });
      }
    }
    for (const x of s.scopes) {
      if (
        !(await db.value(
          `SELECT 1 FROM projects p WHERE p.tenant_id=? AND p.id=? AND p.archived_at IS NULL
       AND (?::bigint IS NULL OR EXISTS(SELECT 1 FROM workflows w WHERE w.project_id=p.id AND w.id=?))`,
          tenant,
          x.project,
          x.workflow,
          x.workflow,
        ))
      )
        return res.sendStatus(403);
    }
    const result = id
      ? await db.get(
          `UPDATE agents SET event_settings=?::jsonb,event_revision=event_revision+1
    WHERE tenant_id=? AND id=? AND slug=? AND event_revision=? AND agent_kind='integration' RETURNING id`,
          JSON.stringify(s),
          tenant,
          id,
          slug,
          revision,
        )
      : await db.get(
          `INSERT INTO agents(tenant_id,name,slug,event_settings,agent_kind,session_key,role,runtime_type,preferred_provider,enabled)
      VALUES(?,?,?,?::jsonb,'integration',?,'Webhook',NULL,NULL,1)
      ON CONFLICT DO NOTHING RETURNING id`,
          tenant,
          name.trim(),
          slug,
          JSON.stringify(s),
          'integration:' + tenant + ':' + slug,
        );
    if (!result) return res.status(409).json({ error: 'Key taken or settings changed. Reload and retry.' });
    res.json(result);
  }),
);
router.post(
  '/deliveries/:id/retry',
  guard(async (req, res) => {
    const row = await getDb().get(
      `UPDATE core.integration_deliveries d SET state='queued',due_at=now(),last_error=NULL
     WHERE d.tenant_id=? AND d.id=? AND d.state='failed'
     AND EXISTS(SELECT 1 FROM core.integrations i WHERE i.id=d.integration_id AND i.revision=d.revision AND i.enabled)
     RETURNING id`,
      res.locals.scope,
      req.params.id,
    );
    if (!row) return res.sendStatus(409);
    res.json(row);
  }),
);
export default router;

// Separate authentication for inbound events. No bearer credential or general API access.
export const inbound = guard(async (req: Request, res: Response) => {
  const db = getDb();
  const i = await db.get<Integration>(
    'SELECT * FROM core.integrations WHERE tenant_id=? AND slug=? AND enabled',
    Number(req.params.tenant) || 0,
    req.params.slug,
  );
  if (!Buffer.isBuffer(req.body)) return res.sendStatus(415);
  const raw = req.body.toString('utf8');
  try {
    if (!i?.settings.send || !verify(i, req.get('x-hq-time') || '', raw, req.get('x-hq-signature') || ''))
      return res.sendStatus(401);
    req.body = JSON.parse(raw);
  } catch {
    return res.sendStatus(401);
  }
  const body = req.body;
  if (
    !body ||
    !i.settings.publish.includes(body.event) ||
    body.source !== i.slug ||
    !Number.isSafeInteger(Number(body.task_id))
  )
    return res.sendStatus(403);
  const t = await db.get<{ project_id: number; workflow_id: number; task_type: string }>(
    'SELECT project_id,workflow_id,task_type FROM tasks WHERE tenant_id=? AND id=?',
    i.tenant_id,
    body.task_id,
  );
  if (!t || !allowed(i.settings, t.project_id, t.workflow_id, t.task_type)) return res.sendStatus(403);
  if (i.slug !== 'dev_environment_lease_manager') {
    if (!/^[a-zA-Z0-9.-]{1,100}$/.test(body.event_id || '')) return res.sendStatus(400);
    body.environment_id = i.slug;
    body.lease_id = body.queue_id = String(body.event_id);
    body.message ??= body.event;
  }
  return receiveTaskEvent(req, res, i);
});
