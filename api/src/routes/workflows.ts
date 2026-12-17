import { Router, Request, Response } from 'express';
import { getDb } from '../db/client';
import { taskUniqueness } from '../domains/workflow-definitions/taskUniqueness';
import workflowDefinitionsRouter from '../domains/workflow-definitions/router';
import { extractActor } from '../lib/projectAudit';
import { attachWorkflowJob, closeWorkflow, completeWorkflowRoute, createWorkflow, deleteWorkflow, detachWorkflowJob, updateWorkflow } from '../domains/workflows/admin';
import { checkWorkflowCompletion } from '../domains/workflows/lifecycle';
import { getWorkflowDetail, getWorkflowMetrics, listWorkflowJobs, listWorkflows } from '../domains/workflows/readModel';
import { resolveTenantIdFromRequest } from '../lib/tenantContext';
import { columnExists as sharedColumnExists } from "../db/introspection";
import { parseIdParam } from '../lib/routeParams';
import { OperatorApproval } from '../domains/execution/operatorApproval';

export { checkWorkflowCompletion };

import { requireNumericId } from '../lib/routeParams';

const router = Router();
// Rejects a non-numeric :id with a 404 before it reaches the database. Must be per-router:
// app.param() does not fire for a param declared on a mounted sub-router.
router.param('id', requireNumericId);

// ── Types ─────────────────────────────────────────────────────────────────────

interface Workflow {
  id: number;
  project_id: number;
  name: string;
  goal: string;
  workflow_type: string;
  status: 'planning' | 'planned' | 'active' | 'paused' | 'complete' | 'closed';
  length_kind: 'time' | 'runs';
  length_value: string;
  started_at: string | null;
  ended_at: string | null;
  created_at: string;
}

// ── Helpers ───────────────────────────────────────────────────────────────────

/** Optional free-text reason on a lifecycle POST, recorded in the audit row. */
function lifecycleNote(req: Request): string | undefined {
  const body = (req.body && typeof req.body === 'object') ? req.body as Record<string, unknown> : {};
  return typeof body.note === 'string' && body.note.trim() ? body.note.trim() : undefined;
}

router.use(workflowDefinitionsRouter);
router.get('/types/:key/task-uniqueness', taskUniqueness);
router.get('/types/:key/task-uniqueness/:taskType', taskUniqueness);
router.post('/types/:key/task-uniqueness/:taskType/preview', taskUniqueness);
router.put('/types/:key/task-uniqueness/:taskType', taskUniqueness);

async function requireWorkflowVisibleForTenant(db: ReturnType<typeof getDb>, workflowId: number | string, tenantId: number): Promise<boolean> {
  if (!await routeTableHasColumn(db, 'workflows', 'tenant_id')) {
    return Boolean(await db.get(`SELECT id FROM workflows WHERE id = ?`, workflowId));
  }
  return Boolean(await db.get(`SELECT id FROM workflows WHERE id = ? AND tenant_id = ?`, workflowId, tenantId));
}

async function routeTableHasColumn(db: ReturnType<typeof getDb>, table: string, column: string): Promise<boolean> {
  try {
    return await sharedColumnExists(db, `${table}`, column);
  } catch {
    return false;
  }
}

async function requireProjectVisibleForTenant(db: ReturnType<typeof getDb>, projectId: number, tenantId: number): Promise<boolean> {
  if (!await routeTableHasColumn(db, 'projects', 'tenant_id')) {
    return Boolean(await db.get(`SELECT id FROM projects WHERE id = ?`, projectId));
  }
  return Boolean(await db.get(`SELECT id FROM projects WHERE id = ? AND tenant_id = ?`, projectId, tenantId));
}

async function requireAgentVisibleForTenant(db: ReturnType<typeof getDb>, agentId: number, tenantId: number): Promise<boolean> {
  if (!await routeTableHasColumn(db, 'agents', 'tenant_id')) {
    return Boolean(await db.get(`SELECT id FROM agents WHERE id = ?`, agentId));
  }
  return Boolean(await db.get(`SELECT id FROM agents WHERE id = ? AND tenant_id = ?`, agentId, tenantId));
}

// ── GET /api/v1/workflows ───────────────────────────────────────────────────────

router.get('/', async (req: Request, res: Response) => {
  try {
    const db = getDb();
    const tenantId = await resolveTenantIdFromRequest(db, req);
    res.json(await listWorkflows(db, { ...req.query, tenant_id: tenantId }));
  } catch (err) {
    res.status(500).json({ error: String(err) });
  }
});

// ── GET /api/v1/workflows/:id ───────────────────────────────────────────────────

router.get('/:id', async (req: Request, res: Response) => {
  try {
    // Reject a non-numeric id (e.g. `/workflows/types`) before it reaches the database;
    // PostgreSQL rejects the cast and would 500 with a database error instead of a 404.
    if (parseIdParam(req.params.id) === null) return res.status(404).json({ error: 'Workflow not found' });
    const db = getDb();
    const tenantId = await resolveTenantIdFromRequest(db, req);
    if (!await requireWorkflowVisibleForTenant(db, req.params.id, tenantId)) return res.status(404).json({ error: 'Workflow not found' });
    const workflow = await getWorkflowDetail(db, Number(req.params.id));
    if (!workflow) return res.status(404).json({ error: 'Workflow not found' });
    return res.json(workflow);
  } catch (err) {
    return res.status(500).json({ error: String(err) });
  }
});

// ── POST /api/v1/workflows ──────────────────────────────────────────────────────

router.post('/', async (req: Request, res: Response) => {
  try {
    const db = getDb();
    const tenantId = await resolveTenantIdFromRequest(db, req);
    const projectId = Number((req.body as Partial<Workflow>)?.project_id);
    if (Number.isInteger(projectId) && projectId > 0) {
      if (!await requireProjectVisibleForTenant(db, projectId, tenantId)) return res.status(404).json({ error: 'Project not found' });
    }
    const created = await createWorkflow(db, { ...(req.body as Partial<Workflow>), tenant_id: tenantId } as Partial<Workflow>, extractActor(req));
    // A workflow the operator creates starts with an approved setup; routing an agent to it binds it.
    await (await OperatorApproval.begin(req, db, tenantId)).markCreated({ workflows: [Number((created as { id?: unknown }).id)] }).finish();
    return res.status(201).json(created);
  } catch (err) {
    const typedErr = err as Error & { status?: number; body?: Record<string, unknown> };
    return res.status(typedErr.status ?? 500).json(typedErr.body ?? { error: typedErr.message });
  }
});

// ── PUT /api/v1/workflows/:id ───────────────────────────────────────────────────

router.put('/:id', async (req: Request, res: Response) => {
  try {
    const db = getDb();
    const tenantId = await resolveTenantIdFromRequest(db, req);
    if (!await requireWorkflowVisibleForTenant(db, req.params.id, tenantId)) return res.status(404).json({ error: 'Workflow not found' });
    const body = (req.body && typeof req.body === 'object') ? req.body as Record<string, unknown> : {};
    if (body.project_id !== undefined) {
      const projectId = Number(body.project_id);
      if (!await requireProjectVisibleForTenant(db, projectId, tenantId)) return res.status(404).json({ error: 'Project not found' });
    }
    // The workflow's repository and environment setup are approved per agent; an operator's edit re-approves them.
    const approval = await OperatorApproval.begin(req, db, tenantId, { workflows: [Number(req.params.id)] });
    const updated = await updateWorkflow(db, Number(req.params.id), body, extractActor(req));
    await approval.finish();
    return res.json(updated);
  } catch (err) {
    if ((err as { code?: string }).code === 'AU002') return res.status(409).json({ error: (err as Error).message });
    const typedErr = err as Error & { status?: number; body?: Record<string, unknown> };
    return res.status(typedErr.status ?? 500).json(typedErr.body ?? { error: typedErr.message });
  }
});

// ── DELETE /api/v1/workflows/:id ────────────────────────────────────────────────

router.delete('/:id', async (req: Request, res: Response) => {
  try {
    const db = getDb();
    const tenantId = await resolveTenantIdFromRequest(db, req);
    return res.json(await deleteWorkflow(db, Number(req.params.id), extractActor(req), tenantId));
  } catch (err) {
    const typedErr = err as Error & { status?: number };
    return res.status(typedErr.status ?? 500).json({ error: typedErr.message });
  }
});

// ── POST /api/v1/workflows/:id/close ───────────────────────────────────────────

router.post('/:id/close', async (req: Request, res: Response) => {
  try {
    const db = getDb();
    const tenantId = await resolveTenantIdFromRequest(db, req);
    if (!await requireWorkflowVisibleForTenant(db, req.params.id, tenantId)) return res.status(404).json({ error: 'Workflow not found' });
    return res.json(await closeWorkflow(db, Number(req.params.id), extractActor(req), lifecycleNote(req)));
  } catch (err) {
    const typedErr = err as Error & { status?: number };
    return res.status(typedErr.status ?? 500).json({ error: typedErr.message });
  }
});

// ── POST /api/v1/workflows/:id/complete ────────────────────────────────────────

router.post('/:id/complete', async (req: Request, res: Response) => {
  try {
    const db = getDb();
    const tenantId = await resolveTenantIdFromRequest(db, req);
    if (!await requireWorkflowVisibleForTenant(db, req.params.id, tenantId)) return res.status(404).json({ error: 'Workflow not found' });
    return res.json(await completeWorkflowRoute(db, Number(req.params.id), extractActor(req), lifecycleNote(req)));
  } catch (err) {
    const typedErr = err as Error & { status?: number };
    return res.status(typedErr.status ?? 500).json({ error: typedErr.message });
  }
});

// ── GET /api/v1/workflows/:id/metrics ──────────────────────────────────────────

router.get('/:id/metrics', async (req: Request, res: Response) => {
  try {
    const db = getDb();
    const tenantId = await resolveTenantIdFromRequest(db, req);
    if (!await requireWorkflowVisibleForTenant(db, req.params.id, tenantId)) return res.status(404).json({ error: 'Workflow not found' });
    const metrics = await getWorkflowMetrics(db, Number(req.params.id));
    if (!metrics) return res.status(404).json({ error: 'Workflow not found' });
    return res.json(metrics);
  } catch (err) {
    return res.status(500).json({ error: String(err) });
  }
});

// ── GET /api/v1/workflows/:id/jobs ─────────────────────────────────────────────

router.get('/:id/jobs', async (req: Request, res: Response) => {
  try {
    const db = getDb();
    const tenantId = await resolveTenantIdFromRequest(db, req);
    if (!await requireWorkflowVisibleForTenant(db, req.params.id, tenantId)) return res.status(404).json({ error: 'Workflow not found' });
    const jobs = await listWorkflowJobs(db, Number(req.params.id));
    if (!jobs) return res.status(404).json({ error: 'Workflow not found' });
    return res.json(jobs);
  } catch (err) {
    return res.status(500).json({ error: String(err) });
  }
});

// ── POST /api/v1/workflows/:id/jobs ────────────────────────────────────────────
// Task #605: workflow-scoped agents are deprecated. Use workflow_task_routing_rules.
router.post('/:id/jobs', async (req: Request, res: Response) => {
  try {
    const db = getDb();
    const tenantId = await resolveTenantIdFromRequest(db, req);
    if (!await requireWorkflowVisibleForTenant(db, req.params.id, tenantId)) return res.status(404).json({ error: 'Workflow not found' });
    const { job_id } = req.body as { job_id?: number };
    if (job_id) {
      if (!await requireAgentVisibleForTenant(db, job_id, tenantId)) return res.status(404).json({ error: 'Agent/job not found' });
    }
    return res.status(201).json(await attachWorkflowJob(db, Number(req.params.id), job_id));
  } catch (err) {
    const typedErr = err as Error & { status?: number };
    return res.status(typedErr.status ?? 500).json({ error: typedErr.message });
  }
});

// ── DELETE /api/v1/workflows/:id/jobs/:jobId ───────────────────────────────────
// Task #605: workflow-scoped agents are deprecated. Use workflow_task_routing_rules.
router.delete('/:id/jobs/:jobId', async (req: Request, res: Response) => {
  try {
    const db = getDb();
    const tenantId = await resolveTenantIdFromRequest(db, req);
    if (!await requireWorkflowVisibleForTenant(db, req.params.id, tenantId)) return res.status(404).json({ error: 'Workflow not found' });
    if (!await requireAgentVisibleForTenant(db, Number(req.params.jobId), tenantId)) return res.status(404).json({ error: 'Agent/job not found' });
    return res.json(await detachWorkflowJob(db, Number(req.params.id), Number(req.params.jobId)));
  } catch (err) {
    const typedErr = err as Error & { status?: number };
    return res.status(typedErr.status ?? 500).json({ error: typedErr.message });
  }
});

// ── GET /api/v1/workflows/:id/schedules ────────────────────────────────────────
// Task #596: workflow_job_schedules table removed. Return empty array for backward compat.
router.get('/:id/schedules', (_req: Request, res: Response) => {
  return res.json([]);
});

// ── POST /api/v1/workflows/:id/schedules ───────────────────────────────────────
// Task #596: workflow_job_schedules table removed.
router.post('/:id/schedules', (_req: Request, res: Response) => {
  return res.status(410).json({ error: 'Workflow job schedules have been removed. Use recurring task series instead.' });
});

// ── DELETE /api/v1/workflows/:id/schedules/:scheduleId ─────────────────────────
// Task #596: workflow_job_schedules table removed.
router.delete('/:id/schedules/:scheduleId', (_req: Request, res: Response) => {
  return res.status(410).json({ error: 'Workflow job schedules have been removed. Use recurring task series instead.' });
});

export default router;
