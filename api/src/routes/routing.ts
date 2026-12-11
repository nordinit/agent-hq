import { Router, Request, Response } from 'express';
import { getDb } from '../db/client';
import { type Db } from '../db/adapter/types';
import {
  deleteWorkflowTypeContract,
  findWorkflowType,
  readContractContent,
  resolveWorkflowTypeContract,
  saveWorkflowTypeContract,
} from '../services/contracts';
import { agentContractResponse } from '../services/contracts/response';
import { VALID_TASK_TYPES } from '../lib/taskTypes';
import {
  getAllowedTaskTypesForWorkflowType,
  resolveWorkflowTypeForWorkflowId,
} from '../domains/workflow-definitions/config';
import { getNeedsAttentionEligibleStatuses, setNeedsAttentionEligibleStatuses } from '../lib/reconcilerConfig';
import { resolveTenantIdFromRequest } from '../lib/tenantContext';
import { OperatorApproval } from '../domains/execution/operatorApproval';
import { columnExists as sharedColumnExists } from "../db/introspection";
import {
  attachAuditActor,
  auditedRoutingWrite,
  requestAuditActor,
  listRoutingAudit,
} from '../domains/routing/audit';
import {
  createRoutingRule,
  createRoutingStatus,
  createRoutingTransition,
  createTransitionRequirement,
  deleteRoutingRule,
  deleteRoutingStatus,
  deleteRoutingTransition,
  deleteTransitionRequirement,
  getRoutingTransition,
  getRoutingRule,
  getWorkflowGraph,
  traceHypothetical,
  previewRoutingChange,
  listRoutingRulesForWorkflow,
  listRoutingStatuses,
  listRoutingTransitions,
  listTransitionRequirementFields,
  listTransitionRequirements,
  resolveRoutingRuleForWorkflow,
  updateRoutingRule,
  updateRoutingStatus,
  updateRoutingTransition,
  updateTransitionRequirement,
} from '../domains/routing/admin';
import {
  createWorkflowEventMapping,
  deleteWorkflowEventMapping,
  getWorkflowEventMapping,
  listWorkflowEventMappings,
  updateWorkflowEventMapping,
  createExternalEventMapping,
  deleteExternalEventMapping,
  getExternalEventMapping,
  listExternalEventMappings,
  updateExternalEventMapping,
} from '../domains/routing/externalEventMappings';

const router = Router();

function sendRoutingError(res: Response, err: unknown): Response {
  const status = (err as Error & { status?: number }).status ?? 500;
  const message = err instanceof Error ? err.message : String(err);
  const extras = Object.fromEntries(
    Object.entries(err as Record<string, unknown>).filter(([key]) => !['message', 'status', 'stack', 'name'].includes(key)),
  );
  return res.status(status).json({ error: message, ...extras });
}

function normalizeRoutingInput(input: unknown): Record<string, unknown> {
  return input && typeof input === 'object' ? { ...input as Record<string, unknown> } : {};
}

function isDryRunInput(input: unknown): boolean {
  if (!input || typeof input !== 'object') return false;
  const value = (input as Record<string, unknown>).dry_run;
  return value === true || value === 'true';
}

/**
 * Carries a completed dry-run payload out through the only exit a transaction has.
 *
 * `Db` exposes no rollback() — withTransaction commits on return and rolls back on throw
 * (db/adapter/types.ts) — so a successful preview has to leave by throwing. Caught by
 * `instanceof` below, never by shape: a shape check would silently convert a genuine
 * validation error into a 200 "preview".
 */
class DryRunRollback<T> extends Error {
  constructor(readonly payload: T) {
    super('dry-run rollback');
    this.name = 'DryRunRollback';
  }
}

/**
 * Run a config write, or preview it without persisting.
 *
 * The previous implementation issued SAVEPOINT / ROLLBACK TO / RELEASE as three separate
 * exec() calls on the pooled handle. That is wrong twice over on PostgreSQL: SAVEPOINT
 * outside a transaction block is an error, and each statement on a pooled handle may land
 * on a different connection, so even a bare BEGIN would not have helped.
 *
 * `run` therefore takes the transaction handle explicitly. Every routing domain mutation
 * already accepts a `Db` as its first argument and none of them reach for getDb(), so the
 * handle reaches every statement.
 *
 * The non-dry-run path deliberately stays OUTSIDE a transaction: wrapping real writes would
 * change production semantics and pin a pooled connection for every write.
 */
async function dryRunConfigWrite<T>(
  db: Db,
  action: 'create' | 'update' | 'delete',
  table: string,
  input: Record<string, unknown>,
  run: (tx: Db) => T | Promise<T>,
): Promise<T | { dry_run: true; preview: { action: string; table: string; affected: T; input: Record<string, unknown> } }> {
  if (!isDryRunInput(input)) return await run(db);
  type Preview = { dry_run: true; preview: { action: string; table: string; affected: T; input: Record<string, unknown> } };
  try {
    await db.withTransaction(async (tx) => {
      // Must be awaited inside the callback: the handle is poisoned the instant
      // withTransaction returns, so anything still in flight would fail.
      const affected = await run(tx);
      throw new DryRunRollback<Preview>({
        dry_run: true,
        preview: {
          action,
          table,
          affected,
          input: Object.fromEntries(Object.entries(input).filter(([key]) => key !== 'dry_run')),
        },
      });
    });
  } catch (err) {
    if (err instanceof DryRunRollback) return err.payload as Preview;
    throw err;
  }
  throw new Error('dry-run transaction committed without producing a preview');
}

function mergeRoutingInputs(query: unknown, body?: unknown): Record<string, unknown> {
  return { ...normalizeRoutingInput(query), ...normalizeRoutingInput(body) };
}

async function withRequestTenant<T extends Record<string, unknown>>(req: Request, input: T): Promise<T & { tenant_id: number }> {
  const db = getDb();
  const tenantId = await resolveTenantIdFromRequest(db, req);
  return attachAuditActor({ ...input, tenant_id: tenantId }, requestAuditActor(req));
}

/**
 * Routing an agent to a workflow with the operator token binds the workflow's approved setup to the
 * agent, so the agent can launch on that workflow's tasks. Runs inside the write's transaction, so a
 * dry run rolls it back with the rule.
 */
async function approveRoutedSetup<T>(req: Request, tx: Db, tenantId: number, rule: T): Promise<T> {
  const approval = await OperatorApproval.begin(req, tx, tenantId);
  await (await approval.assignRoutes([rule as Record<string, unknown>])).finish();
  return rule;
}

async function routeTableHasColumn(table: string, column: string): Promise<boolean> {
  try {
    const db = getDb();
    return await sharedColumnExists(db, `${table}`, column);
  } catch {
    return false;
  }
}

// ═══════════════════════════════════════════════════════════════════════════════
// ROUTING CONFIG — per-job settings
// ═══════════════════════════════════════════════════════════════════════════════

// GET /config — routing config for all agents
// Task #596: Reads from agents table directly (routing_config_legacy removed).
router.get('/config', async (req: Request, res: Response) => {
  try {
    const db = getDb();
    const tenantId = await resolveTenantIdFromRequest(db, req);
    const tenantWhere = await routeTableHasColumn('agents', 'tenant_id') ? 'AND a.tenant_id = ?' : '';
    // Primary source: agents table (Phase 4 target)
    const configs = await db.all(`
      SELECT a.id as agent_id, a.name as agent_name, a.job_title,
             a.stall_threshold_min, a.max_retries, a.sort_rules
      FROM agents a
      WHERE a.enabled = 1
        ${tenantWhere}
      ORDER BY a.id
    `, ...(tenantWhere ? [tenantId] : []));

    const parsed = (configs as any[]).map(c => ({
      ...c,
      sort_rules: (() => { try { return JSON.parse(c.sort_rules || '[]'); } catch { return []; } })(),
    }));

    res.json({ configs: parsed });
  } catch (err) {
    res.status(500).json({ error: String(err) });
  }
});

router.get('/reconciler-config', async (_req: Request, res: Response) => {
  try {
    const db = getDb();
    res.json({
      needs_attention_eligible_statuses: await getNeedsAttentionEligibleStatuses(db),
    });
  } catch (err) {
    res.status(500).json({ error: String(err) });
  }
});

router.put('/reconciler-config', async (req: Request, res: Response) => {
  try {
    const db = getDb();
    const statuses = await setNeedsAttentionEligibleStatuses(db, req.body?.needs_attention_eligible_statuses);
    res.json({ needs_attention_eligible_statuses: statuses });
  } catch (err) {
    res.status(500).json({ error: String(err) });
  }
});

// GET /config/:job_id — single routing config (accepts job_id or agent_id)
// Task #594: Reads from agents table. job_id is resolved to agent_id for compat.
router.get('/config/:job_id', async (req: Request, res: Response) => {
  try {
    const db = getDb();
    const tenantId = await resolveTenantIdFromRequest(db, req);
    const agentTenantWhere = await routeTableHasColumn('agents', 'tenant_id') ? 'AND tenant_id = ?' : '';
    const agentTenantParams = agentTenantWhere ? [tenantId] : [];
    const paramId = Number(req.params.job_id);

    // Try agent_id directly
    const agent = await db.get(`
      SELECT id as agent_id, name as agent_name, job_title,
             stall_threshold_min, max_retries, sort_rules
      FROM agents WHERE id = ? ${agentTenantWhere}
    `, paramId, ...agentTenantParams) as any;

    if (!agent) {
      return res.status(404).json({ error: `No routing config for id=${paramId}` });
    }

    agent.sort_rules = (() => { try { return JSON.parse(agent.sort_rules || '[]'); } catch { return []; } })();

    res.json(agent);
  } catch (err) {
    res.status(500).json({ error: String(err) });
  }
});

// PUT /config/:job_id — update routing config (accepts job_id or agent_id)
// Task #596: Writes to agents table (routing_config_legacy removed).
router.put('/config/:job_id', async (req: Request, res: Response) => {
  try {
    const db = getDb();
    const tenantId = await resolveTenantIdFromRequest(db, req);
    const agentTenantWhere = await routeTableHasColumn('agents', 'tenant_id') ? 'AND tenant_id = ?' : '';
    const agentTenantParams = agentTenantWhere ? [tenantId] : [];
    const paramId = Number(req.params.job_id);
    const { stall_threshold_min, max_retries, sort_rules } = req.body;

    // Resolve to agent_id
    const agentDirect = await db.get(`SELECT id FROM agents WHERE id = ? ${agentTenantWhere}`, paramId, ...agentTenantParams) as { id: number } | undefined;
    const agentId: number | null = agentDirect?.id ?? null;

    if (!agentId) {
      return res.status(404).json({ error: `Agent or job ${paramId} not found` });
    }

    // Update agents table (primary)
    const sets: string[] = [];
    const vals: any[] = [];
    if (stall_threshold_min !== undefined) { sets.push('stall_threshold_min = ?'); vals.push(stall_threshold_min); }
    if (max_retries !== undefined) { sets.push('max_retries = ?'); vals.push(max_retries); }
    if (sort_rules !== undefined) { sets.push('sort_rules = ?'); vals.push(JSON.stringify(sort_rules)); }

    if (sets.length === 0) {
      return res.status(400).json({ error: 'No fields to update' });
    }

    sets.push("last_active = to_char(now() AT TIME ZONE 'utc', 'YYYY-MM-DD HH24:MI:SS')");
    vals.push(agentId);
    if (agentTenantWhere) vals.push(tenantId);
    await db.run(`UPDATE agents SET ${sets.join(', ')} WHERE id = ? ${agentTenantWhere}`, ...vals);

    const updated = await db.get(`
      SELECT id as agent_id, name as agent_name, job_title,
             stall_threshold_min, max_retries, sort_rules
      FROM agents WHERE id = ? ${agentTenantWhere}
    `, agentId, ...agentTenantParams) as any;
    updated.sort_rules = (() => { try { return JSON.parse(updated.sort_rules || '[]'); } catch { return []; } })();

    res.json(updated);
  } catch (err) {
    res.status(500).json({ error: String(err) });
  }
});

// ═══════════════════════════════════════════════════════════════════════════════
// TASK STATUSES — status flow management
// ═══════════════════════════════════════════════════════════════════════════════

// GET /statuses — all task statuses
router.get('/statuses', async (_req: Request, res: Response) => {
  try {
    return res.json(await listRoutingStatuses(getDb(), await withRequestTenant(_req, normalizeRoutingInput(_req.query))));
  } catch (err) {
    return sendRoutingError(res, err);
  }
});

// PUT /statuses/:name — update a status
router.put('/statuses/:name', async (req: Request, res: Response) => {
  try {
    return res.json(await updateRoutingStatus(getDb(), await withRequestTenant(req, { ...mergeRoutingInputs(req.query, req.body), name: req.params.name })));
  } catch (err) {
    return sendRoutingError(res, err);
  }
});

// POST /statuses — add a new custom status
router.post('/statuses', async (req: Request, res: Response) => {
  try {
    return res.status(201).json(await createRoutingStatus(getDb(), await withRequestTenant(req, mergeRoutingInputs(req.query, req.body))));
  } catch (err) {
    return sendRoutingError(res, err);
  }
});

// DELETE /statuses/:name — delete a custom status (with safety checks)
router.delete('/statuses/:name', async (req: Request, res: Response) => {
  try {
    return res.json(await deleteRoutingStatus(getDb(), await withRequestTenant(req, { ...mergeRoutingInputs(req.query, req.body), name: req.params.name })));
  } catch (err) {
    return sendRoutingError(res, err);
  }
});

// ═══════════════════════════════════════════════════════════════════════════════
// ROUTING TRANSITIONS — outcome-driven state machine
// ═══════════════════════════════════════════════════════════════════════════════

// GET /transitions — all routing transition rules
router.get('/transitions', async (req: Request, res: Response) => {
  try {
    return res.json(await listRoutingTransitions(getDb(), await withRequestTenant(req, normalizeRoutingInput(req.query))));
  } catch (err) {
    const status = (err as Error & { status?: number }).status ?? 500;
    return res.status(status).json({ error: String((err as Error).message ?? err) });
  }
});

// GET /transitions/:id — fetch a single routing transition
router.get('/transitions/:id', async (req: Request, res: Response) => {
  try {
    return res.json(await getRoutingTransition(getDb(), await withRequestTenant(req, { id: req.params.id, ...normalizeRoutingInput(req.query) })));
  } catch (err) {
    const status = (err as Error & { status?: number }).status ?? 500;
    return res.status(status).json({ error: String((err as Error).message ?? err) });
  }
});

// POST /transitions — add a new routing transition
router.post('/transitions', async (req: Request, res: Response) => {
  try {
    const input = await withRequestTenant(req, mergeRoutingInputs(req.query, req.body));
    return res.status(isDryRunInput(input) ? 200 : 201).json(await dryRunConfigWrite(getDb(), 'create', 'workflow_task_transitions', input, async (tx) => await auditedRoutingWrite(tx, { table: 'workflow_task_transitions', action: 'created', input }, (t) => createRoutingTransition(t, input))));
  } catch (err) {
    const status = (err as Error & { status?: number }).status ?? 500;
    return res.status(status).json({ error: String((err as Error).message ?? err) });
  }
});

// PUT /transitions/:id — update a routing transition
router.put('/transitions/:id', async (req: Request, res: Response) => {
  try {
    const input = await withRequestTenant(req, { ...mergeRoutingInputs(req.query, req.body), id: req.params.id });
    return res.json(await dryRunConfigWrite(getDb(), 'update', 'workflow_task_transitions', input, async (tx) => await auditedRoutingWrite(tx, { table: 'workflow_task_transitions', action: 'updated', input, id: input.id }, (t) => updateRoutingTransition(t, input))));
  } catch (err) {
    const status = (err as Error & { status?: number }).status ?? 500;
    return res.status(status).json({ error: String((err as Error).message ?? err) });
  }
});

// DELETE /transitions/:id — remove a routing transition
router.delete('/transitions/:id', async (req: Request, res: Response) => {
  try {
    const input = await withRequestTenant(req, { ...mergeRoutingInputs(req.query, req.body), id: req.params.id });
    return res.json(await dryRunConfigWrite(getDb(), 'delete', 'workflow_task_transitions', input, async (tx) => await auditedRoutingWrite(tx, { table: 'workflow_task_transitions', action: 'deleted', input, id: input.id }, (t) => deleteRoutingTransition(t, input))));
  } catch (err) {
    const status = (err as Error & { status?: number }).status ?? 500;
    return res.status(status).json({ error: String((err as Error).message ?? err) });
  }
});

// ═══════════════════════════════════════════════════════════════════════════════
// ROUTING GRAPH — the workflow state machine as nodes + edges, derived server-side
// ═══════════════════════════════════════════════════════════════════════════════

// GET /graph?project_id=&workflow_type=&workflow_id=&task_type=
// Single representation shared by the canvas UI and MCP clients, so neither has to
// re-derive the machine from the raw tables and reach a different answer.
router.get('/graph', async (req: Request, res: Response) => {
  try {
    const input = await withRequestTenant(req, normalizeRoutingInput(req.query));
    return res.json(await getWorkflowGraph(getDb(), input));
  } catch (err) {
    return sendRoutingError(res, err);
  }
});

// POST /trace — "if a <task_type> task in <from_status> reports <outcome>, then what?"
// Resolves against the same graph the canvas draws, so the two cannot disagree.
// GET is accepted too so a trace is linkable.
const traceHandler = async (req: Request, res: Response) => {
  try {
    const input = await withRequestTenant(req, mergeRoutingInputs(req.query, req.body ?? {}));
    return res.json(await traceHypothetical(getDb(), input));
  } catch (err) {
    return sendRoutingError(res, err);
  }
};
router.post('/trace', traceHandler);
router.get('/trace', traceHandler);

// POST /preview — apply a set of config changes inside a transaction that never commits,
// and report what they would write plus which lint findings they introduce or clear.
// One canvas gesture is one preview, so a gesture that writes several rows is judged whole.
// Read the routing config audit trail. Paired with POST /preview under the same MCP
// capability: one says what a change would do, the other what changes were already made.
router.get('/audit', async (req: Request, res: Response) => {
  try {
    const input = await withRequestTenant(req, mergeRoutingInputs(req.query, {}));
    return res.json(await listRoutingAudit(getDb(), input));
  } catch (err) {
    return sendRoutingError(res, err);
  }
});

router.post('/preview', async (req: Request, res: Response) => {
  try {
    const input = await withRequestTenant(req, mergeRoutingInputs(req.query, req.body ?? {}));
    return res.json(await previewRoutingChange(getDb(), input));
  } catch (err) {
    return sendRoutingError(res, err);
  }
});

// ═══════════════════════════════════════════════════════════════════════════════
// TASK ROUTING RULES — deterministic task_type + status → job assignment
// ═══════════════════════════════════════════════════════════════════════════════

// GET /rules?workflow_id=X — all assignment rules for a workflow
const listAssignmentRulesHandler = async (req: Request, res: Response) => {
  try {
    return res.json(await listRoutingRulesForWorkflow(getDb(), await withRequestTenant(req, normalizeRoutingInput(req.query))));
  } catch (err) {
    const status = (err as Error & { status?: number }).status ?? 500;
    const message = err instanceof Error ? err.message : String(err);
    return res.status(status).json({ error: message });
  }
};
router.get(['/rules', '/assignment-rules'], listAssignmentRulesHandler);

// GET /rules/resolve — test assignment resolution for a given task_type + status + workflow
const resolveAssignmentRuleHandler = async (req: Request, res: Response) => {
  try {
    return res.json(await resolveRoutingRuleForWorkflow(getDb(), await withRequestTenant(req, normalizeRoutingInput(req.query))));
  } catch (err) {
    const status = (err as Error & { status?: number }).status ?? 500;
    const message = err instanceof Error ? err.message : String(err);
    return res.status(status).json({ error: message });
  }
};
router.get(['/rules/resolve', '/assignment-rules/resolve'], resolveAssignmentRuleHandler);

// GET /rules/:id — fetch a single workflow assignment rule
const getAssignmentRuleHandler = async (req: Request, res: Response) => {
  try {
    return res.json(await getRoutingRule(getDb(), await withRequestTenant(req, { id: req.params.id, ...normalizeRoutingInput(req.query) })));
  } catch (err) {
    const status = typeof (err as { status?: unknown })?.status === 'number' ? Number((err as { status?: number }).status) : 500;
    const message = err instanceof Error ? err.message : String(err);
    return res.status(status).json({ error: message });
  }
};
router.get(['/rules/:id', '/assignment-rules/:id'], getAssignmentRuleHandler);

// POST /rules — create a new workflow assignment rule
const createAssignmentRuleHandler = async (req: Request, res: Response) => {
  try {
    const input = await withRequestTenant(req, mergeRoutingInputs(req.query, req.body));
    return res.status(isDryRunInput(input) ? 200 : 201).json(await dryRunConfigWrite(getDb(), 'create', 'workflow_task_routing_rules', input, async (tx) => await auditedRoutingWrite(tx, { table: 'workflow_task_routing_rules', action: 'created', input }, async (t) => approveRoutedSetup(req, t, input.tenant_id, await createRoutingRule(t, input)))));
  } catch (err) {
    const status = typeof (err as { status?: unknown })?.status === 'number' ? Number((err as { status?: number }).status) : 500;
    const message = err instanceof Error ? err.message : String(err);
    return res.status(status).json({ error: message });
  }
};
router.post(['/rules', '/assignment-rules'], createAssignmentRuleHandler);

// PUT /rules/:id — update a workflow assignment rule
const updateAssignmentRuleHandler = async (req: Request, res: Response) => {
  try {
    const input = await withRequestTenant(req, { ...mergeRoutingInputs(req.query, req.body), id: req.params.id });
    return res.json(await dryRunConfigWrite(getDb(), 'update', 'workflow_task_routing_rules', input, async (tx) => await auditedRoutingWrite(tx, { table: 'workflow_task_routing_rules', action: 'updated', input, id: input.id }, async (t) => approveRoutedSetup(req, t, input.tenant_id, await updateRoutingRule(t, input)))));
  } catch (err) {
    const status = typeof (err as { status?: unknown })?.status === 'number' ? Number((err as { status?: number }).status) : 500;
    const message = err instanceof Error ? err.message : String(err);
    return res.status(status).json({ error: message });
  }
};
router.put(['/rules/:id', '/assignment-rules/:id'], updateAssignmentRuleHandler);

// DELETE /rules/:id — remove a workflow assignment rule
const deleteAssignmentRuleHandler = async (req: Request, res: Response) => {
  try {
    const input = await withRequestTenant(req, { ...mergeRoutingInputs(req.query, req.body), id: req.params.id });
    return res.json(await dryRunConfigWrite(getDb(), 'delete', 'workflow_task_routing_rules', input, async (tx) => await auditedRoutingWrite(tx, { table: 'workflow_task_routing_rules', action: 'deleted', input, id: input.id }, (t) => deleteRoutingRule(t, input))));
  } catch (err) {
    const status = typeof (err as { status?: unknown })?.status === 'number' ? Number((err as { status?: number }).status) : 500;
    const message = err instanceof Error ? err.message : String(err);
    return res.status(status).json({ error: message });
  }
};
router.delete(['/rules/:id', '/assignment-rules/:id'], deleteAssignmentRuleHandler);

// ═══════════════════════════════════════════════════════════════════════════════
// WORKFLOW EVENT MAPPINGS — configurable workflow-event-to-workflow resolution
// ═══════════════════════════════════════════════════════════════════════════════

router.get('/workflow-event-mappings', async (req: Request, res: Response) => {
  try {
    const db = getDb();
    const tenantId = await resolveTenantIdFromRequest(db, req);
    return res.json(await listWorkflowEventMappings(db, { ...normalizeRoutingInput(req.query), tenant_id: tenantId }));
  } catch (err) {
    return sendRoutingError(res, err);
  }
});

router.get('/workflow-event-mappings/:id', async (req: Request, res: Response) => {
  try {
    const db = getDb();
    const tenantId = await resolveTenantIdFromRequest(db, req);
    return res.json(await getWorkflowEventMapping(db, { id: req.params.id, tenant_id: tenantId }));
  } catch (err) {
    return sendRoutingError(res, err);
  }
});

router.post('/workflow-event-mappings', async (req: Request, res: Response) => {
  try {
    const db = getDb();
    const tenantId = await resolveTenantIdFromRequest(db, req);
    const input = { ...mergeRoutingInputs(req.query, req.body), tenant_id: tenantId };
    return res.status(isDryRunInput(input) ? 200 : 201).json(await dryRunConfigWrite(db, 'create', 'external_event_mappings', input, async (tx) => await createWorkflowEventMapping(tx, input)));
  } catch (err) {
    return sendRoutingError(res, err);
  }
});

router.put('/workflow-event-mappings/:id', async (req: Request, res: Response) => {
  try {
    const db = getDb();
    const tenantId = await resolveTenantIdFromRequest(db, req);
    const input = { ...mergeRoutingInputs(req.query, req.body), id: req.params.id, tenant_id: tenantId };
    return res.json(await dryRunConfigWrite(db, 'update', 'external_event_mappings', input, async (tx) => await updateWorkflowEventMapping(tx, input)));
  } catch (err) {
    return sendRoutingError(res, err);
  }
});

router.delete('/workflow-event-mappings/:id', async (req: Request, res: Response) => {
  try {
    const db = getDb();
    const tenantId = await resolveTenantIdFromRequest(db, req);
    const input = { ...req.query, ...(req.body ?? {}), id: req.params.id, tenant_id: tenantId };
    return res.json(await dryRunConfigWrite(db, 'delete', 'external_event_mappings', input, async (tx) => await deleteWorkflowEventMapping(tx, input)));
  } catch (err) {
    return sendRoutingError(res, err);
  }
});

// Compatibility aliases for integrations that still use the external-event routes.
router.get('/external-event-mappings', async (req: Request, res: Response) => {
  try {
    const db = getDb();
    const tenantId = await resolveTenantIdFromRequest(db, req);
    return res.json(await listExternalEventMappings(db, { ...normalizeRoutingInput(req.query), tenant_id: tenantId }));
  } catch (err) {
    return sendRoutingError(res, err);
  }
});

router.get('/external-event-mappings/:id', async (req: Request, res: Response) => {
  try {
    const db = getDb();
    const tenantId = await resolveTenantIdFromRequest(db, req);
    return res.json(await getExternalEventMapping(db, { id: req.params.id, tenant_id: tenantId }));
  } catch (err) {
    return sendRoutingError(res, err);
  }
});

router.post('/external-event-mappings', async (req: Request, res: Response) => {
  try {
    const db = getDb();
    const tenantId = await resolveTenantIdFromRequest(db, req);
    const input = { ...mergeRoutingInputs(req.query, req.body), tenant_id: tenantId };
    return res.status(isDryRunInput(input) ? 200 : 201).json(await dryRunConfigWrite(db, 'create', 'external_event_mappings', input, (tx) => createExternalEventMapping(tx, input)));
  } catch (err) {
    return sendRoutingError(res, err);
  }
});

router.put('/external-event-mappings/:id', async (req: Request, res: Response) => {
  try {
    const db = getDb();
    const tenantId = await resolveTenantIdFromRequest(db, req);
    const input = { ...mergeRoutingInputs(req.query, req.body), id: req.params.id, tenant_id: tenantId };
    return res.json(await dryRunConfigWrite(db, 'update', 'external_event_mappings', input, (tx) => updateExternalEventMapping(tx, input)));
  } catch (err) {
    return sendRoutingError(res, err);
  }
});

router.delete('/external-event-mappings/:id', async (req: Request, res: Response) => {
  try {
    const db = getDb();
    const tenantId = await resolveTenantIdFromRequest(db, req);
    const input = { ...req.query, ...(req.body ?? {}), id: req.params.id, tenant_id: tenantId };
    return res.json(await dryRunConfigWrite(db, 'delete', 'external_event_mappings', input, (tx) => deleteExternalEventMapping(tx, input)));
  } catch (err) {
    return sendRoutingError(res, err);
  }
});

// GET /task-types — return workflow-specific task types when scoped.
router.get('/task-types', async (req: Request, res: Response) => {
  const db = getDb();
  const workflowType = req.query.workflow_type != null
    ? String(req.query.workflow_type)
    : await resolveWorkflowTypeForWorkflowId(db, req.query.workflow_id ?? null);
  const taskTypes = await getAllowedTaskTypesForWorkflowType(db, workflowType);
  if (taskTypes.length > 0) {
    return res.json({ workflow_type: workflowType, task_types: taskTypes, source: 'workflow_definition_config' });
  }
  return res.json({
    workflow_type: workflowType,
    task_types: VALID_TASK_TYPES,
    source: 'legacy_default_seed_fallback',
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// TRANSITION REQUIREMENTS — data-driven evidence gate checks (task #612)
// ═══════════════════════════════════════════════════════════════════════════════

// GET /transition-requirement-fields — fields available for gate requirements.
// Field options come from the selected workflow type's task field schema.
router.get('/transition-requirement-fields', async (req: Request, res: Response) => {
  try {
    return res.json(await listTransitionRequirementFields(getDb(), await withRequestTenant(req, normalizeRoutingInput(req.query))));
  } catch (err) {
    const status = (err as Error & { status?: number }).status ?? 500;
    return res.status(status).json({ error: String((err as Error).message ?? err) });
  }
});

// GET /transition-requirements — all requirements, optionally filtered
router.get('/transition-requirements', async (req: Request, res: Response) => {
  try {
    return res.json(await listTransitionRequirements(getDb(), await withRequestTenant(req, normalizeRoutingInput(req.query))));
  } catch (err) {
    const status = (err as Error & { status?: number }).status ?? 500;
    const message = err instanceof Error ? err.message : String(err);
    return res.status(status).json({ error: message });
  }
});

// POST /transition-requirements — create a new requirement
router.post('/transition-requirements', async (req: Request, res: Response) => {
  try {
    const input = await withRequestTenant(req, mergeRoutingInputs(req.query, req.body));
    return res.status(isDryRunInput(input) ? 200 : 201).json(await dryRunConfigWrite(getDb(), 'create', 'workflow_task_transition_requirements', input, async (tx) => await auditedRoutingWrite(tx, { table: 'workflow_task_transition_requirements', action: 'created', input }, (t) => createTransitionRequirement(t, input))));
  } catch (err) {
    const status = (err as Error & { status?: number }).status ?? 500;
    return res.status(status).json({ error: String((err as Error).message ?? err) });
  }
});

// PUT /transition-requirements/:id — update a requirement
router.put('/transition-requirements/:id', async (req: Request, res: Response) => {
  try {
    const input = await withRequestTenant(req, { ...mergeRoutingInputs(req.query, req.body), id: req.params.id });
    return res.json(await dryRunConfigWrite(getDb(), 'update', 'workflow_task_transition_requirements', input, async (tx) => await auditedRoutingWrite(tx, { table: 'workflow_task_transition_requirements', action: 'updated', input, id: input.id }, (t) => updateTransitionRequirement(t, input))));
  } catch (err) {
    const status = (err as Error & { status?: number }).status ?? 500;
    return res.status(status).json({ error: String((err as Error).message ?? err) });
  }
});

// DELETE /transition-requirements/:id — remove a requirement
router.delete('/transition-requirements/:id', async (req: Request, res: Response) => {
  try {
    const input = await withRequestTenant(req, { ...mergeRoutingInputs(req.query, req.body), id: req.params.id });
    return res.json(await dryRunConfigWrite(getDb(), 'delete', 'workflow_task_transition_requirements', input, async (tx) => await auditedRoutingWrite(tx, { table: 'workflow_task_transition_requirements', action: 'deleted', input, id: input.id }, (t) => deleteTransitionRequirement(t, input))));
  } catch (err) {
    const status = (err as Error & { status?: number }).status ?? 500;
    const message = err instanceof Error ? err.message : String(err);
    return res.status(status).json({ error: message });
  }
});

// ═══════════════════════════════════════════════════════════════════════════════
// AGENT CONTRACTS — editable workflow-type dispatch SOP templates
// ═══════════════════════════════════════════════════════════════════════════════

// One agent dispatch contract per workflow type, stored on the type for the request's tenant.
// Named people without tenant operator access use /people/agent-contracts instead.
async function contractWorkflowType(req: Request, raw: unknown) {
  const db = getDb();
  const tenantId = await resolveTenantIdFromRequest(db, req);
  const type = await findWorkflowType(db, tenantId, raw);
  if (!type) throw Object.assign(new Error(`Unknown workflow type "${typeof raw === 'string' && raw.trim() ? raw.trim() : 'generic'}"`), { status: 404 });
  return { db, type };
}

function contractError(res: Response, err: unknown) {
  const message = err instanceof Error ? err.message : String(err);
  const status = typeof (err as { status?: unknown })?.status === 'number'
    ? Number((err as { status: number }).status)
    : message.startsWith('No contract template found') ? 404 : 500;
  res.status(status).json({ error: message });
}

// GET /agent-contract — the contract a workflow type's runs get
router.get('/agent-contract', async (req: Request, res: Response) => {
  try {
    const { db, type } = await contractWorkflowType(req, req.query.workflow_type ?? req.query.workflow_type_key);
    res.json(agentContractResponse(type, await resolveWorkflowTypeContract(db, type.tenant_id, type.key)));
  } catch (err) {
    contractError(res, err);
  }
});

// PUT /agent-contract — give a workflow type its own contract
router.put('/agent-contract', async (req: Request, res: Response) => {
  try {
    const { db, type } = await contractWorkflowType(req, req.body?.workflow_type ?? req.body?.workflow_type_key);
    const content = readContractContent(req.body?.content);
    await saveWorkflowTypeContract(db, type, content, requestAuditActor(req).actor);
    res.json({ ok: true, ...agentContractResponse(type, await resolveWorkflowTypeContract(db, type.tenant_id, type.key)) });
  } catch (err) {
    contractError(res, err);
  }
});

// DELETE /agent-contract — remove a workflow type's own contract; its runs go back to the default
router.delete('/agent-contract', async (req: Request, res: Response) => {
  try {
    const { db, type } = await contractWorkflowType(req, req.query.workflow_type ?? req.query.workflow_type_key);
    const deleted = await deleteWorkflowTypeContract(db, type);
    res.json({ ok: true, deleted, ...agentContractResponse(type, await resolveWorkflowTypeContract(db, type.tenant_id, type.key)) });
  } catch (err) {
    contractError(res, err);
  }
});

export default router;
