import { changeProjectMembership } from '../domains/agents/projectMemberships';
import {projectContext} from '../domains/access/projectContext';
import { Router, Request, Response } from 'express';
import { getDb } from '../db/client';
import { writeProjectAudit, diffFields, extractActor } from '../lib/projectAudit';
import { ensureProjectBacklogWorkflow } from '../lib/starterSetup';
import { getDefaultProjectId, setDefaultProjectId } from '../lib/defaultProject';
import {
  requireTenantOwnedRow,
  resolveTenantIdFromRequest,
  runTenantScopedDelete,
  runTenantScopedInsert,
  runTenantScopedUpdate,
  tenantScopedParams,
  tenantScopedWhere,
} from '../lib/tenantContext';
import {
  exportProjectManifest,
  importProjectManifest,
  manifestJson,
  validateProjectManifest,
} from '../lib/projectPortability';

import { requireNumericId } from '../lib/routeParams';
import { archivedScopeFromQuery } from '../lib/projectArchive';
import { triggerDispatch } from '../services/dispatchTrigger';
import { deleteAgentWithCleanup } from './agents';

const router = Router();
// Rejects a non-numeric :id with a 404 before it reaches the database. Must be per-router:
// app.param() does not fire for a param declared on a mounted sub-router.
router.param('id', requireNumericId);
const PROJECT_REPO_FIELDS = ['repo_path', 'repo_url', 'repo_access_mode'] as const;
const PROJECT_REPO_FIELDS_ERROR = 'Project-level repository configuration is deprecated. Configure repository access on the workflow instead.';

function routeErrorStatus(err: unknown): number {
  const status = typeof err === 'object' && err && 'status' in err ? Number((err as { status?: number }).status) : 500;
  return Number.isInteger(status) && status >= 400 && status < 600 ? status : 500;
}

function routeErrorCode(err: unknown): string | undefined {
  return typeof err === 'object' && err && 'code' in err && typeof (err as { code?: unknown }).code === 'string'
    ? (err as { code: string }).code
    : undefined;
}

function routeErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function sendRouteError(res: Response, err: unknown): Response {
  const code = routeErrorCode(err);
  return res.status(routeErrorStatus(err)).json({
    error: routeErrorMessage(err),
    ...(code ? { code } : {}),
  });
}

function rejectProjectRepoFields(body: Record<string, unknown>, res: Response): Response | null {
  const rejectedFields = PROJECT_REPO_FIELDS.filter((field) => Object.prototype.hasOwnProperty.call(body, field));
  if (rejectedFields.length === 0) return null;
  return res.status(400).json({
    error: PROJECT_REPO_FIELDS_ERROR,
    code: 'project_repo_fields_deprecated',
    rejected_fields: rejectedFields,
  });
}

interface Project {
  id: number;
  name: string;
  description: string;
  context_md: string;
  repo_path: string | null;
  repo_url: string | null;
  repo_access_mode: 'worktree' | 'clone' | null;
  created_at: string;
  archived_at: string | Date | null;
  is_default?: number;
}

function projectSelectSql(whereClause = ''): string {
  return `
    SELECT p.*,
      COUNT(m.agent_id) as agent_count,
      CASE WHEN p.id = CAST((SELECT value FROM app_settings WHERE key = 'default_project_id') AS INTEGER)
        THEN 1 ELSE 0 END as is_default
    FROM projects p
    LEFT JOIN agent_project_memberships m ON m.project_id = p.id AND m.tenant_id = p.tenant_id
    ${whereClause}
    GROUP BY p.id
  `;
}

function projectSelectSqlForTenant(whereClause = ''): string {
  return projectSelectSql(tenantScopedWhere({ alias: 'p', where: whereClause.replace(/^WHERE\s+/i, '') }));
}

async function requireProjectForTenant(db: ReturnType<typeof getDb>, projectId: number | string, tenantId: number): Promise<void> {
  await requireTenantOwnedRow(db, 'projects', projectId, tenantId, { notFoundMessage: 'Project not found' });
}

async function projectExistsForTenant(db: ReturnType<typeof getDb>, projectId: number | string, tenantId: number): Promise<boolean> {
  try {
    await requireProjectForTenant(db, projectId, tenantId);
    return true;
  } catch (err) {
    if ((err as Error & { status?: number }).status === 404) return false;
    throw err;
  }
}

async function projectArchivedAt(db: ReturnType<typeof getDb>, projectId: number): Promise<string | Date | null> {
  const row = await db.get<{ archived_at: string | Date | null }>('SELECT archived_at FROM projects WHERE id = ?', projectId);
  return row?.archived_at ?? null;
}

async function countRunningProjectInstances(db: ReturnType<typeof getDb>, projectId: number, tenantId: number): Promise<number> {
  const row = await db.get<{ count: number }>(`
    SELECT COUNT(*) as count FROM job_instances ji
    JOIN agents a ON a.id = ji.agent_id
    LEFT JOIN tasks t ON t.id = ji.task_id
    WHERE COALESCE(t.project_id, a.project_id) = ? AND a.tenant_id = ? AND ji.status IN ('queued', 'dispatched', 'running')
  `, projectId, tenantId);
  return Number(row?.count ?? 0);
}

// GET /api/v1/projects — active projects. ?archived=true lists archived ones instead, and
// ?include_archived=true lists both.
router.get('/', async (req: Request, res: Response) => {
  try {
    const db = getDb();
    const tenantId = await resolveTenantIdFromRequest(db, req);
    const scope = archivedScopeFromQuery(req.query as Record<string, unknown>);
    const where = scope === 'active' ? 'WHERE p.archived_at IS NULL'
      : scope === 'archived' ? 'WHERE p.archived_at IS NOT NULL' : '';
    const projects = await db.all(`
      ${projectSelectSqlForTenant(where)}
      ORDER BY ${scope === 'archived' ? 'p.archived_at DESC' : 'p.created_at DESC'}
    `, tenantId);
    res.json(projects);
  } catch (err) {
    return sendRouteError(res, err);
  }
});

// POST /api/v1/projects
router.post('/', async (req: Request, res: Response) => {
  try {
    const db = getDb();
    const tenantId = await resolveTenantIdFromRequest(db, req);
    const body = (req.body && typeof req.body === 'object') ? req.body as Record<string, unknown> : {};
    const repoRejection = rejectProjectRepoFields(body, res);
    if (repoRejection) return repoRejection;

    const { name, description, context_md } = body as Partial<Project>;

    if (!name) {
      return res.status(400).json({ error: 'name is required' });
    }

    const result = await runTenantScopedInsert(db, {
          table: 'projects',
          tenantId,
          values: {
            name,
            description: description ?? '',
            context_md: context_md ?? '',
          },
        });

    const newId = Number(result.lastInsertId);
    await ensureProjectBacklogWorkflow(db, newId);
    const actor = extractActor(req);
    await writeProjectAudit(db, newId, 'project', newId, 'created', actor, {
            name,
            description: description ?? '',
            context_md: context_md ?? '',
          });

    const project = await db.get(projectSelectSqlForTenant('WHERE p.id = ?'),newId, tenantId);
    return res.status(201).json(project);
  } catch (err) {
    return sendRouteError(res, err);
  }
});

// GET /api/v1/projects/default
router.get('/default', async (_req: Request, res: Response) => {
  try {
    const db = getDb();
    const tenantId = await resolveTenantIdFromRequest(db, _req);
    const defaultProjectId = await getDefaultProjectId(db);
    if (!defaultProjectId) return res.json({ project: null, default_project_id: null });

    const project = await db.get(projectSelectSqlForTenant('WHERE p.id = ?'),defaultProjectId, tenantId);
    return res.json({ project, default_project_id: defaultProjectId });
  } catch (err) {
    return sendRouteError(res, err);
  }
});

// PUT /api/v1/projects/:id/default
router.put('/:id/default', async (req: Request, res: Response) => {
  try {
    const db = getDb();
    const tenantId = await resolveTenantIdFromRequest(db, req);
    const projectId = Number(req.params.id);
    if (!Number.isInteger(projectId) || projectId <= 0) {
      return res.status(400).json({ error: 'Project id must be a positive integer' });
    }

    if (!await projectExistsForTenant(db, projectId, tenantId)) return res.status(404).json({ error: 'Project not found' });
    if (await projectArchivedAt(db, projectId)) {
      return res.status(409).json({ error: 'An archived project cannot be the default project. Unarchive it first.', code: 'project_archived' });
    }
    await setDefaultProjectId(db, projectId);
    const actor = extractActor(req);
    await writeProjectAudit(db, projectId, 'project', projectId, 'updated', actor, { default_project: true });

    const selectedProject = await db.get(projectSelectSqlForTenant('WHERE p.id = ?'),projectId, tenantId);
    return res.json({ ok: true, project: selectedProject, default_project_id: projectId });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return message === 'Project not found' ? res.status(404).json({ error: message }) : sendRouteError(res, err);
  }
});

// GET /api/v1/projects/:id/export?include_files=true
router.get('/:id/export', async (req: Request, res: Response) => {
  try {
    const db = getDb();
    const tenantId = await resolveTenantIdFromRequest(db, req);
    const projectId = Number(req.params.id);
    if (!Number.isInteger(projectId) || projectId <= 0) {
      return res.status(400).json({ error: 'Project id must be a positive integer' });
    }
    const project = await db.get(`SELECT id, name FROM projects ${tenantScopedWhere({ where: 'id = ?' })}`, ...tenantScopedParams(tenantId, [projectId])) as { id: number; name: string } | undefined;
    if (!project) return res.status(404).json({ error: 'Project not found' });

    const includeFiles = req.query.include_files === 'true';
    const { manifest, warnings } = await exportProjectManifest(db, projectId, includeFiles);
    const filename = `${project.name.replace(/[^a-zA-Z0-9_.-]/g, '_') || 'project'}-manifest-v1.json`;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    if (warnings.length > 0) res.setHeader('X-Agent-HQ-Export-Warnings', String(warnings.length));
    return res.send(manifestJson(manifest));
  } catch (err) {
    return sendRouteError(res, err);
  }
});

// POST /api/v1/projects/import/preview
router.post('/import/preview', async (req: Request, res: Response) => {
  try {
    const db = getDb();
    const manifest = (req.body as { manifest?: unknown }).manifest ?? req.body;
    const preview = await validateProjectManifest(db, manifest, {
          projectName: typeof req.body?.project_name === 'string' ? req.body.project_name : undefined,
          importFiles: Boolean(req.body?.include_files),
        });
    return res.status(preview.valid ? 200 : 400).json(preview);
  } catch (err) {
    return sendRouteError(res, err);
  }
});

// POST /api/v1/projects/import
router.post('/import', async (req: Request, res: Response) => {
  try {
    const db = getDb();
    const tenantId = await resolveTenantIdFromRequest(db, req);
    const manifest = (req.body as { manifest?: unknown }).manifest ?? req.body;
    const actor = extractActor(req);
    const result = await importProjectManifest(db, manifest, {
          projectName: typeof req.body?.project_name === 'string' ? req.body.project_name : undefined,
          enableAgents: Boolean(req.body?.enable_agents),
          activateWorkflows: Boolean(req.body?.activate_workflows),
          importFiles: Boolean(req.body?.include_files),
          tenantId,
          actor,
        });
    const project = await db.get(projectSelectSqlForTenant('WHERE p.id = ?'),result.project_id, tenantId);
    return res.status(201).json({ ok: true, project, ...result });
  } catch (err) {
    const withPreview = err as { status?: number; preview?: unknown; message?: string };
    return res.status(withPreview.status ?? 500).json({
      error: err instanceof Error ? err.message : String(err),
      preview: withPreview.preview,
    });
  }
});

router.get('/:id/context',async(req,res)=>{try{res.json(await projectContext(getDb(),await resolveTenantIdFromRequest(getDb(),req),Number(req.params.id),Number(req.query.limit??20)));}catch(e){sendRouteError(res,e);}});

// GET /api/v1/projects/:id
router.get('/:id', async (req: Request, res: Response) => {
  try {
    const db = getDb();
    const tenantId = await resolveTenantIdFromRequest(db, req);
    const project = await db.get(projectSelectSqlForTenant('WHERE p.id = ?'),req.params.id, tenantId);
    if (!project) return res.status(404).json({ error: 'Project not found' });
    return res.json(project);
  } catch (err) {
    return sendRouteError(res, err);
  }
});

// PUT /api/v1/projects/:id
router.put('/:id', async (req: Request, res: Response) => {
  try {
    const db = getDb();
    const tenantId = await resolveTenantIdFromRequest(db, req);
    const existing = await db.get(`SELECT * FROM projects ${tenantScopedWhere({ where: 'id = ?' })}`, ...tenantScopedParams(tenantId, [req.params.id])) as Project | undefined;
    if (!existing) return res.status(404).json({ error: 'Project not found' });

    const body = (req.body && typeof req.body === 'object') ? req.body as Record<string, unknown> : {};
    const repoRejection = rejectProjectRepoFields(body, res);
    if (repoRejection) return repoRejection;

    const allowedFields = new Set(['name', 'description', 'context_md']);
    const unsupportedFields = Object.keys(body).filter((key) => !allowedFields.has(key));
    if (unsupportedFields.length > 0) {
      return res.status(400).json({
        error: `Unsupported project update field(s): ${unsupportedFields.join(', ')}`,
        code: 'unsupported_project_update_fields',
        unsupported_fields: unsupportedFields,
        allowed_fields: Array.from(allowedFields),
      });
    }

    const { name, description, context_md } = body as Partial<Project>;

    const newValues = {
      name: name ?? existing.name,
      description: description !== undefined ? description : existing.description,
      context_md: context_md !== undefined ? context_md : existing.context_md,
    };

    await runTenantScopedUpdate(db, {
            table: 'projects',
            id: req.params.id,
            tenantId,
            values: newValues,
          });

    const changes = diffFields(
      {
        name: existing.name,
        description: existing.description,
        context_md: existing.context_md,
      },
      newValues,
    );
    if (Object.keys(changes).length > 0) {
      const actor = extractActor(req);
      await writeProjectAudit(db, existing.id, 'project', existing.id, 'updated', actor, changes);
    }

    const updated = await db.get(projectSelectSqlForTenant('WHERE p.id = ?'),req.params.id, tenantId);
    return res.json(updated);
  } catch (err) {
    return sendRouteError(res, err);
  }
});

// POST /api/v1/projects/:id/archive — stop automation and hide the project and its contents.
// Runs already in flight finish normally; nothing new is dispatched or scheduled.
router.post('/:id/archive', async (req: Request, res: Response) => {
  try {
    const db = getDb();
    const tenantId = await resolveTenantIdFromRequest(db, req);
    const projectId = Number(req.params.id);
    const project = await db.get(`SELECT * FROM projects ${tenantScopedWhere({ where: 'id = ?' })}`, ...tenantScopedParams(tenantId, [projectId])) as Project | undefined;
    if (!project) return res.status(404).json({ error: 'Project not found' });
    if (await getDefaultProjectId(db) === projectId) {
      return res.status(409).json({
        error: 'The default project cannot be archived. Make another project the default first.',
        code: 'project_is_default',
      });
    }

    if (!project.archived_at) {
      await runTenantScopedUpdate(db, {
        table: 'projects',
        id: projectId,
        tenantId,
        values: { archived_at: new Date().toISOString() },
      });
      await writeProjectAudit(db, projectId, 'project', projectId, 'updated', extractActor(req), { archived: true });
    }

    const archived = await db.get(projectSelectSqlForTenant('WHERE p.id = ?'), projectId, tenantId);
    return res.json({
      ok: true,
      project: archived,
      running_instances: await countRunningProjectInstances(db, projectId, tenantId),
    });
  } catch (err) {
    return sendRouteError(res, err);
  }
});

// POST /api/v1/projects/:id/unarchive — return the project to navigation and automation.
router.post('/:id/unarchive', async (req: Request, res: Response) => {
  try {
    const db = getDb();
    const tenantId = await resolveTenantIdFromRequest(db, req);
    const projectId = Number(req.params.id);
    const project = await db.get(`SELECT * FROM projects ${tenantScopedWhere({ where: 'id = ?' })}`, ...tenantScopedParams(tenantId, [projectId])) as Project | undefined;
    if (!project) return res.status(404).json({ error: 'Project not found' });

    if (project.archived_at) {
      await runTenantScopedUpdate(db, { table: 'projects', id: projectId, tenantId, values: { archived_at: null } });
      await writeProjectAudit(db, projectId, 'project', projectId, 'updated', extractActor(req), { archived: false });
      triggerDispatch(projectId);
    }

    const restored = await db.get(projectSelectSqlForTenant('WHERE p.id = ?'), projectId, tenantId);
    return res.json({ ok: true, project: restored });
  } catch (err) {
    return sendRouteError(res, err);
  }
});

// GET /api/v1/projects/:id/cascade-check — check for active work before deleting
router.get('/:id/cascade-check', async (req: Request, res: Response) => {
  try {
    const db = getDb();
    const tenantId = await resolveTenantIdFromRequest(db, req);
    if (!await projectExistsForTenant(db, req.params.id, tenantId)) return res.status(404).json({ error: 'Project not found' });

    const activeTasksRow = await db.get(`
      SELECT COUNT(*) as count FROM tasks
      WHERE project_id = ? AND tenant_id = ? AND status IN ('in_progress', 'review')
    `, req.params.id, tenantId) as { count: number };

    const runningInstancesRow = await db.get(`
      SELECT COUNT(*) as count FROM job_instances ji
      JOIN agents a ON a.id = ji.agent_id
      LEFT JOIN tasks t ON t.id = ji.task_id
      WHERE COALESCE(t.project_id, a.project_id) = ? AND a.tenant_id = ? AND ji.status IN ('queued', 'dispatched', 'running')
    `, req.params.id, tenantId) as { count: number };

    const workflowCountRow = await db.get(`SELECT COUNT(*) as count FROM workflows WHERE project_id = ? AND tenant_id = ?`, req.params.id, tenantId) as { count: number };
    const taskCountRow = await db.get(`SELECT COUNT(*) as count FROM tasks WHERE project_id = ? AND tenant_id = ?`, req.params.id, tenantId) as { count: number };
    const agentCountRow = await db.get(`SELECT COUNT(*) as count FROM agent_project_memberships WHERE project_id = ? AND tenant_id = ?`, req.params.id, tenantId) as { count: number };

    return res.json({
      active_tasks: activeTasksRow.count ?? 0,
      running_instances: runningInstancesRow.count ?? 0,
      dependent_workflows: workflowCountRow.count ?? 0,
      dependent_tasks: taskCountRow.count ?? 0,
      dependent_agents: agentCountRow.count ?? 0,
    });
  } catch (err) {
    return sendRouteError(res, err);
  }
});

// DELETE /api/v1/projects/:id — permanently delete an archived project with everything it owns:
// workflows, tasks and their history, recurring series and files cascade with the project row,
// and each agent is deleted the way DELETE /agents/:id does it (soft-deleted when run or chat
// history still references it). Archiving first is the confirmation step.
router.delete('/:id', async (req: Request, res: Response) => {
  try {
    const result = await getDb().withTransaction(async db => {
      const tenantId = await resolveTenantIdFromRequest(db, req);
      const projectId = Number(req.params.id);
      const project = await db.get(`SELECT * FROM projects ${tenantScopedWhere({ where: 'id = ?' })} FOR UPDATE`, ...tenantScopedParams(tenantId, [projectId])) as Project | undefined;
      if (!project) return { status: 404, body: { error: 'Project not found' } };

      if (!project.archived_at) {
        return { status: 409, body: {
          error: 'Only an archived project can be deleted. Archive it first.',
          code: 'project_not_archived',
        } };
      }

      const runningInstances = await countRunningProjectInstances(db, projectId, tenantId);
      if (runningInstances > 0) {
        return { status: 409, body: {
          error: `Project ${projectId} still has ${runningInstances} run(s) in flight. Wait for them to finish, then delete it.`,
          code: 'project_has_running_instances',
          running_instances: runningInstances,
        } };
      }

      // Serialize assignment changes before deciding which agents the project owns exclusively.
      await db.all('SELECT id FROM agents WHERE project_id = ? AND tenant_id = ? ORDER BY id FOR UPDATE', projectId, tenantId);
      const agents = await db.all<Record<string, unknown>>(
        `SELECT a.* FROM agents a WHERE a.project_id = ? AND a.tenant_id = ? AND a.deleted_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM agent_additional_projects m WHERE m.agent_id = a.id AND m.project_id <> a.project_id) ORDER BY a.id`,
        projectId,
        tenantId,
      );
      if (req.person && agents.some(agent => agent.agent_kind !== 'external' && agent.agent_kind !== 'integration')) {
        return {status: 403, body: {error: 'This project contains managed agents that require host cleanup by the installation operator.'}};
      }
      const busy = agents.filter((agent) => agent.status !== 'idle');
      if (busy.length > 0) {
        return { status: 409, body: {
          error: `Agents still busy: ${busy.map((agent) => `${agent.name} (${agent.status})`).join(', ')}. Wait until they are idle.`,
          code: 'project_agents_busy',
        } };
      }

      // Promote another membership before the primary project's FK is cleared.
      const shared = await db.all<{id: number}>(`SELECT a.id FROM agents a WHERE a.project_id = ? AND a.tenant_id = ?
        AND EXISTS (SELECT 1 FROM agent_additional_projects m WHERE m.agent_id = a.id AND m.project_id <> a.project_id)`, projectId, tenantId);
      for (const agent of shared) await changeProjectMembership(db, tenantId, agent.id, projectId, false);

      let agentsDeleted = 0;
      let agentsArchived = 0;
      for (const agent of agents) {
        const result = await deleteAgentWithCleanup(db, agent);
        if (result.archived) agentsArchived++; else agentsDeleted++;
      }

      const actor = extractActor(req);
      await writeProjectAudit(db, project.id, 'project', project.id, 'deleted', actor, {
              name: project.name, description: project.description,
            });

      await runTenantScopedDelete(db, { table: 'projects', id: projectId, tenantId });
      return { status: 200, body: {
        ok: true,
        deleted: true,
        project_id: projectId,
        agents_deleted: agentsDeleted,
        agents_archived: agentsArchived,
       } };
    });
    return res.status(result.status).json(result.body);
  } catch (err) {
    return sendRouteError(res, err);
  }
});

// GET /api/v1/projects/:id/metrics — aggregate metrics across all workflows
router.get('/:id/metrics', async (req: Request, res: Response) => {
  try {
    const db = getDb();
    const tenantId = await resolveTenantIdFromRequest(db, req);
    if (!await projectExistsForTenant(db, req.params.id, tenantId)) return res.status(404).json({ error: 'Project not found' });

    const taskRow = await db.get(`
      SELECT
        COUNT(*) as tasks_total,
        COUNT(CASE WHEN t.status = 'done' THEN 1 END) as tasks_done
      FROM tasks t
      WHERE t.project_id = ? AND t.tenant_id = ?
    `, Number(req.params.id), tenantId) as { tasks_total: number; tasks_done: number };

    const blockerRow = await db.get(`
      SELECT COUNT(DISTINCT td.blocked_id) as blocker_count
      FROM task_dependencies td
      JOIN tasks blocked ON blocked.id = td.blocked_id
      JOIN tasks blocker ON blocker.id = td.blocker_id
      WHERE blocked.project_id = ?
        AND blocked.tenant_id = ?
        AND blocker.tenant_id = ?
        AND blocker.status != 'done'
    `, Number(req.params.id), tenantId, tenantId) as { blocker_count: number };

    const durationRow = await db.get(`
      SELECT AVG(
        (EXTRACT(EPOCH FROM (updated_at)::timestamp) - EXTRACT(EPOCH FROM (created_at)::timestamp)) * 1000
      ) as avg_ms
      FROM tasks
      WHERE project_id = ? AND tenant_id = ? AND status = 'done'
    `, Number(req.params.id), tenantId) as { avg_ms: number | null };

    const runRow = await db.get(`
      SELECT
        COUNT(*) as job_runs_total,
        COUNT(CASE WHEN ji.status = 'done' THEN 1 END) as job_runs_success,
        COUNT(CASE WHEN ji.status = 'failed' THEN 1 END) as job_runs_failed
      FROM job_instances ji
      JOIN agents a ON a.id = ji.agent_id
      LEFT JOIN tasks t ON t.id = ji.task_id
      WHERE COALESCE(t.project_id, a.project_id) = ? AND a.tenant_id = ?
    `, Number(req.params.id), tenantId) as { job_runs_total: number; job_runs_success: number; job_runs_failed: number };

    const workflowCount = (await db.get('SELECT COUNT(*) as n FROM workflows WHERE project_id = ? AND tenant_id = ?', Number(req.params.id), tenantId) as { n: number }).n;

    const tasks_total = taskRow.tasks_total ?? 0;
    const tasks_done = taskRow.tasks_done ?? 0;
    const completion_rate = tasks_total > 0 ? Math.round((tasks_done / tasks_total) * 100) : 0;
    const job_runs_total = runRow.job_runs_total ?? 0;
    const job_runs_success = runRow.job_runs_success ?? 0;
    const job_runs_failed = runRow.job_runs_failed ?? 0;
    const success_rate = job_runs_total > 0
      ? Math.round((job_runs_success / job_runs_total) * 1000) / 10
      : 0;

    return res.json({
      project_id: Number(req.params.id),
      workflow_count: workflowCount,
      tasks_total,
      tasks_done,
      completion_rate,
      job_runs_total,
      job_runs_success,
      job_runs_failed,
      success_rate,
      blocker_count: blockerRow.blocker_count ?? 0,
      avg_task_duration_ms: Math.round(durationRow.avg_ms ?? 0),
    });
  } catch (err) {
    return sendRouteError(res, err);
  }
});

// GET /api/v1/projects/:id/jobs — list this project's agents, shaped as the legacy "jobs" list.
// Job templates were merged into the agents table; the route keeps its name for old clients.
router.get('/:id/jobs', async (req: Request, res: Response) => {
  try {
    const db = getDb();
    const tenantId = await resolveTenantIdFromRequest(db, req);
    if (!await projectExistsForTenant(db, req.params.id, tenantId)) return res.status(404).json({ error: 'Project not found' });

    // The agents table holds every column the old job templates had.
    const jobs = await db.all(`
      SELECT a.*, a.name as agent_name, a.session_key as agent_session_key,
             a.job_title as title, p.name as project_name
      FROM agents a
      JOIN agent_project_memberships m ON m.agent_id = a.id
      JOIN projects p ON p.id = m.project_id
      WHERE m.project_id = ? AND a.tenant_id = ?
      ORDER BY a.created_at DESC
    `, req.params.id, tenantId);
    return res.json(jobs);
  } catch (err) {
    return sendRouteError(res, err);
  }
});

// GET /api/v1/projects/:id/audit — project-level audit history
router.get('/:id/audit', async (req: Request, res: Response) => {
  try {
    const db = getDb();
    const tenantId = await resolveTenantIdFromRequest(db, req);
    const projectId = Number(req.params.id);
    if (!Number.isInteger(projectId) || projectId <= 0) {
      return res.status(400).json({ error: 'Project id must be a positive integer' });
    }
    if (!await projectExistsForTenant(db, projectId, tenantId)) return res.status(404).json({ error: 'Project not found' });

    const limit = Math.min(Number(req.query.limit) || 100, 500);
    const offset = Number(req.query.offset) || 0;
    const entityType = req.query.entity_type as string | undefined;

    let query = `
      SELECT * FROM project_audit_log
      WHERE project_id = ?
    `;
    const params: unknown[] = [projectId];

    if (entityType && ['project', 'workflow', 'job_template'].includes(entityType)) {
      query += ` AND entity_type = ?`;
      params.push(entityType);
    }

    query += ` ORDER BY created_at DESC LIMIT ? OFFSET ?`;
    params.push(limit, offset);

    const rows = await db.all(query, ...params) as Array<Record<string, unknown>>;

    // Parse the changes JSON for each row
    const entries = rows.map(row => ({
      ...row,
      changes: (() => { try { return JSON.parse(row.changes as string); } catch { return {}; } })(),
    }));

    return res.json(entries);
  } catch (err) {
    return sendRouteError(res, err);
  }
});

export default router;
