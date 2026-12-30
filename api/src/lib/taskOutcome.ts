import {enqueue} from './integrationEvents';
import { cleanupTaskExecutionLinkage, cleanupTerminalTaskWorkspaces } from './taskLifecycle';
import { canonicalOutcomeRoute, requireReleaseGate, resolveWorkflowModelOutcome } from './taskRelease';
import { notifyTaskStatusChange } from './taskNotifications';
import { isTerminalOutcome, closeInstance } from '../domains/runs/instanceClose';
import { writeTaskLifecycleOutcomeHistory, writeTaskStatusChange } from '../domains/tasks/history';
import { getCanonicalTaskRecord } from '../domains/tasks/evidence';
import { resolveWorkflowTaskRoutingAssignment } from '../domains/routing/policy/statuses';
import { resolveWorkflowOutcomeMap } from '../domains/workflow-definitions/outcomes';
import {
  isBlockerLikeOutcome,
  isFailureLikeOutcome,
  isRuntimeFailureOutcome,
  isBackendSystemOutcome,
} from './outcomeCatalog';
import { syncTaskActiveAgentFromInstance } from '../domains/tasks/ownership';
import { resolveRequiredStatusOwner } from '../services/dispatch/routing/keepSameAgent';
import { insertRuntimeLog, resolveRuntimeTenantId, tenantInsertColumns } from './runtimeTenantScope';
import { assertTaskStatusDefinedForWorkflow, WorkflowAllowedValuesError } from './taskStatusValidation';
import { nowTimestamp } from './timestamps';
import { afterCommit, type Db } from "../db/adapter/types";
import { randomUUID } from 'crypto';
import { withMetricsCausation } from '../domains/metrics/capture';
import { tableExists as sharedTableExists, columnExists as sharedColumnExists, tableColumns as sharedTableColumns, indexExists as sharedIndexExists } from "../db/introspection";

export interface ApplyTaskOutcomeInput {
  taskId: number;
  outcome: string;
  changedBy?: string;
  summary?: string | null;
  instanceId?: number | null;
  failureDetail?: string | null;
  dryRun?: boolean;
}

export interface ApplyTaskOutcomeResult {
  ok: true;
  applied: boolean;
  ignored: boolean;
  reason?: 'task_terminal' | 'instance_not_authoritative' | 'missing_authoritative_instance';
  priorStatus: string;
  nextStatus: string;
  outcome: string;
  /** True when the instance was automatically closed as part of a terminal outcome. */
  instanceClosed?: boolean;
}

export class RefusedTaskOutcomeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RefusedTaskOutcomeError';
  }
}

type TaskOutcomeTaskRow = {
  id: number;
  status: string;
  project_id: number | null;
  workflow_id: number | null;
  task_type: string | null;
  workflow_type: string | null;
  agent_id: number | null;
  assigned_agent_id: number | null;
  active_instance_id: number | null;
  review_branch: string | null;
  review_commit: string | null;
  review_url: string | null;
  qa_verified_commit: string | null;
  qa_tested_url: string | null;
  merged_commit: string | null;
  deployed_commit: string | null;
  deployed_at: string | null;
  live_verified_at: string | null;
  live_verified_by: string | null;
  deploy_target: string | null;
  evidence_json: string | null;
  custom_fields_json: string | null;
  recurring_series_id?: number | null;
  previous_status?: string | null;
};

type InstanceAuthorityRow = {
  id: number;
  agent_id: number;
  task_id: number | null;
  status: string;
};

type OutcomeAuthorityDecision =
  | { kind: 'allow'; mode: 'active_instance' | 'linked_instance' | 'latest_run' }
  | { kind: 'ignore'; reason: ApplyTaskOutcomeResult['reason']; auditMessage: string; auditNote: string };

async function logHistory(
  db: Db,
  taskId: number,
  changedBy: string,
  field: string,
  oldValue: unknown,
  newValue: unknown,
): Promise<void> {
  const tenantId = await resolveRuntimeTenantId(db, { taskId });
  const tenant = await tenantInsertColumns(db, 'task_history', tenantId);
  await db.run(`
    INSERT INTO task_history (${tenant.columnSql}task_id, changed_by, field, old_value, new_value)
    VALUES (${tenant.valueSql}?, ?, ?, ?, ?)
  `, ...tenant.values, taskId, changedBy, field, oldValue == null ? null : String(oldValue), newValue == null ? null : String(newValue));
}

async function insertAuditLog(db: Db, message: string, taskId?: number | null, instanceId?: number | null): Promise<void> {
  await insertRuntimeLog(db, {
        taskId: taskId ?? null,
        instanceId: instanceId ?? null,
        jobTitle: 'outcome-api',
        level: 'info',
        message,
      });
}

async function resolveAgentName(db: Db, agentId: number | null): Promise<string | null> {
  if (agentId == null) return null;
  const row = await db.get(`SELECT name, job_title FROM agents WHERE id = ?`, agentId) as { name: string; job_title: string | null } | undefined;
  return row?.job_title || row?.name || String(agentId);
}

async function addAuditNote(db: Db, taskId: number, author: string, content: string): Promise<void> {
  const tenantId = await resolveRuntimeTenantId(db, { taskId });
  const tenant = await tenantInsertColumns(db, 'task_notes', tenantId);
  await db.run(`
    INSERT INTO task_notes (${tenant.columnSql}task_id, author, content)
    VALUES (${tenant.valueSql}?, ?, ?)
  `, ...tenant.values, taskId, author, content);
}

function withCanonicalFieldValues(task: TaskOutcomeTaskRow): TaskOutcomeTaskRow {
  return getCanonicalTaskRecord(task as unknown as Record<string, unknown>) as TaskOutcomeTaskRow;
}

async function tableHasColumn(db: Db, table: string, column: string): Promise<boolean> {
    return await sharedColumnExists(db, table, column);
}

async function selectTaskEvidenceColumns(db: Db): Promise<string> {
  const lifecycleColumns = [
    'review_branch',
    'review_commit',
    'review_url',
    'qa_verified_commit',
    'qa_tested_url',
    'merged_commit',
    'deployed_commit',
    'deployed_at',
    'live_verified_at',
    'live_verified_by',
    'deploy_target',
  ];
  const compatibilityColumns = [
    'evidence_json',
    'previous_status',
  ];
  return [
    ...lifecycleColumns.map((column) => `NULL AS "${column}"`),
    ...await Promise.all(
      compatibilityColumns.map(async (column) => (await tableHasColumn(db, 'tasks', column) ? column : `NULL AS "${column}"`)),
    ),
  ]
    .join(',\n      ');
}

async function selectTaskColumnOrNull(db: Db, column: string): Promise<string> {
  return await tableHasColumn(db, 'tasks', column) ? column : `NULL AS "${column}"`;
}

export async function resolveRefusedTaskOutcome(
  db: Db,
  input: {
    taskId: number;
    outcome: string;
    changedBy: string;
    reason: string;
    summary?: string | null;
    instanceId?: number | null;
  },
): Promise<void> {
  const task = await db.get(`
    SELECT id
    FROM tasks
    WHERE id = ?
  `, input.taskId) as { id: number } | undefined;

  if (!task) return;

  await insertAuditLog(db, `Refused outcome for task #${input.taskId}: outcome="${input.outcome}", actor="${input.changedBy}", reason="${input.reason}"`, input.taskId, input.instanceId);
  await addAuditNote(db, input.taskId, input.changedBy, `Outcome refused: ${input.outcome} — ${input.reason}`);
}

function buildMissingRouteErrorMessage(priorStatus: string, outcome: string, taskType: string | null, workflowId: number | null): string {
  const scope: string[] = [];
  if (workflowId != null) scope.push(`workflow_id="${workflowId}"`);
  scope.push(`task_type="${taskType ?? 'default'}"`);
  return `Cannot apply outcome "${outcome}" from "${priorStatus}": no explicit workflow_task_transitions route is configured (${scope.join(', ')})`;
}

async function resolveTaskRoutingAssignment(
  db: Db,
  workflowId: number | null,
  _projectId: number | null,
  taskType: string | null,
  status: string,
): Promise<{ agent_id: number | null }> {
  if (!taskType) return { agent_id: null };

  try {
    return await resolveWorkflowTaskRoutingAssignment(db, workflowId, taskType, status);
  } catch {
    return { agent_id: null };
  }
}

async function loadInstanceAuthorityRow(db: Db, instanceId: number): Promise<InstanceAuthorityRow | null> {
  return await db.get(`
    SELECT id, agent_id, task_id, status
    FROM job_instances
    WHERE id = ?
  `, instanceId) as InstanceAuthorityRow | undefined ?? null;
}

function buildIgnoredOutcomeDecision(
  reason: ApplyTaskOutcomeResult['reason'],
  auditMessage: string,
  auditNote: string,
): OutcomeAuthorityDecision {
  return {
    kind: 'ignore',
    reason,
    auditMessage,
    auditNote,
  };
}

async function resolveOutcomeAuthority(
  db: Db,
  task: TaskOutcomeTaskRow,
  input: ApplyTaskOutcomeInput,
  changedBy: string,
): Promise<OutcomeAuthorityDecision> {
  if (task.active_instance_id != null && input.instanceId == null) {
    return buildIgnoredOutcomeDecision(
      'missing_authoritative_instance',
      `Ignored unauthoritative outcome for task #${input.taskId}: active_instance_id=${task.active_instance_id}, callback_instance_id=missing, outcome="${input.outcome}", actor="${changedBy}"${input.summary ? `, summary: ${input.summary}` : ''}`,
      `Ignored outcome without authoritative instance: ${input.outcome}${input.summary ? ` — ${input.summary}` : ''}`,
    );
  }

  if (input.instanceId == null) {
    return { kind: 'allow', mode: 'linked_instance' };
  }

  const callbackInstance = await loadInstanceAuthorityRow(db, input.instanceId);
  if (!callbackInstance) {
    return buildIgnoredOutcomeDecision(
      'instance_not_authoritative',
      `Ignored stale outcome for task #${input.taskId}: callback_instance_id=${input.instanceId} not found, outcome="${input.outcome}", actor="${changedBy}"${input.summary ? `, summary: ${input.summary}` : ''}`,
      `Ignored stale outcome from instance #${input.instanceId}: ${input.outcome}${input.summary ? ` — ${input.summary}` : ''}`,
    );
  }

  if (task.active_instance_id === callbackInstance.id) {
    return { kind: 'allow', mode: 'active_instance' };
  }

  if (task.active_instance_id != null && task.active_instance_id !== callbackInstance.id) {
    return buildIgnoredOutcomeDecision(
      'instance_not_authoritative',
      `Ignored stale outcome for task #${input.taskId}: active_instance_id=${task.active_instance_id}, callback_instance_id=${callbackInstance.id}, callback_agent_id=${callbackInstance.agent_id}, outcome="${input.outcome}", actor="${changedBy}"${input.summary ? `, summary: ${input.summary}` : ''}`,
      `Ignored stale outcome from instance #${callbackInstance.id}: task is now owned by active instance #${task.active_instance_id}${input.summary ? ` — ${input.summary}` : ''}`,
    );
  }

  if (
    task.agent_id != null
    && task.agent_id === callbackInstance.agent_id
    && callbackInstance.task_id === task.id
    && !(await db.value('SELECT 1 FROM job_instances WHERE task_id = ? AND id > ? LIMIT 1', task.id, callbackInstance.id))
  ) {
    return { kind: 'allow', mode: 'linked_instance' };
  }

  // Agent HQ posts runtime_failed after a run dies, often after that run was already unlinked from
  // the task. It still applies when the dead run was the task's latest and nothing has run since.
  if (
    isBackendSystemOutcome(input.outcome)
    && task.active_instance_id == null
    && Number(callbackInstance.task_id) === Number(task.id)
    && !(await db.value('SELECT 1 FROM job_instances WHERE task_id = ? AND id > ? LIMIT 1', task.id, callbackInstance.id))
  ) {
    return { kind: 'allow', mode: 'latest_run' };
  }

  if (task.agent_id != null && task.agent_id === callbackInstance.agent_id) {
    return buildIgnoredOutcomeDecision(
      'instance_not_authoritative',
      `Ignored stale outcome for task #${input.taskId}: task_agent_id=${task.agent_id}, callback_instance_id=${callbackInstance.id}, callback_agent_id=${callbackInstance.agent_id}, callback_task_id=${callbackInstance.task_id ?? 'none'}, outcome="${input.outcome}", actor="${changedBy}"${input.summary ? `, summary: ${input.summary}` : ''}`,
      `Ignored stale outcome from instance #${callbackInstance.id}: task is no longer linked to that run${input.summary ? ` — ${input.summary}` : ''}`,
    );
  }

  return buildIgnoredOutcomeDecision(
    'instance_not_authoritative',
    `Ignored stale outcome for task #${input.taskId}: task_agent_id=${task.agent_id ?? 'none'}, callback_instance_id=${callbackInstance.id}, callback_agent_id=${callbackInstance.agent_id}, outcome="${input.outcome}", actor="${changedBy}"${input.summary ? `, summary: ${input.summary}` : ''}`,
    `Ignored stale outcome from instance #${callbackInstance.id}: task is no longer assigned to that active instance${input.summary ? ` — ${input.summary}` : ''}`,
  );
}

async function reloadTaskOutcomeTaskRow(db: Db, taskId: number): Promise<TaskOutcomeTaskRow> {
  const customFieldsSelect = await tableHasColumn(db, 'tasks', 'custom_fields_json') ? 'custom_fields_json' : 'NULL AS custom_fields_json';
  const assignedAgentSelect = await tableHasColumn(db, 'tasks', 'assigned_agent_id') ? 'assigned_agent_id' : 'agent_id AS assigned_agent_id';
  const evidenceSelect = await selectTaskEvidenceColumns(db);
  const reloaded = await db.get(`
    SELECT
      id,
      status,
      project_id,
      workflow_id,
      task_type,
      (SELECT workflow_type FROM workflows WHERE id = tasks.workflow_id) as workflow_type,
      agent_id,
      ${assignedAgentSelect},
      active_instance_id,
      ${await selectTaskColumnOrNull(db, 'recurring_series_id')},
      ${evidenceSelect},
      ${customFieldsSelect}
    FROM tasks
    WHERE id = ?
  `, taskId) as TaskOutcomeTaskRow | undefined;

  if (!reloaded) throw new Error('Task not found');
  return withCanonicalFieldValues(reloaded);
}

async function loadOutcomeMeta(
  db: Db,
  task: TaskOutcomeTaskRow,
  outcome: string,
) {
  return (await resolveWorkflowOutcomeMap(db, {
      workflowId: task.workflow_id,
      workflowType: task.workflow_type,
      taskType: task.task_type,
      fallbackOutcomes: [outcome],
    })).get(outcome) ?? null;
}

export async function applyTaskOutcome(db: Db, input: ApplyTaskOutcomeInput): Promise<ApplyTaskOutcomeResult> {
  const changedBy = input.changedBy ?? 'system';
  const customFieldsSelect = await tableHasColumn(db, 'tasks', 'custom_fields_json') ? 'custom_fields_json' : 'NULL AS custom_fields_json';
  const hasAssignedAgentColumn = await tableHasColumn(db, 'tasks', 'assigned_agent_id');
  const assignedAgentSelect = hasAssignedAgentColumn ? 'assigned_agent_id' : 'agent_id AS assigned_agent_id';
  const evidenceSelect = await selectTaskEvidenceColumns(db);
  const existing = await db.get(`
    SELECT
      id,
      status,
      project_id,
      workflow_id,
      task_type,
      (SELECT workflow_type FROM workflows WHERE id = tasks.workflow_id) as workflow_type,
      agent_id,
      ${assignedAgentSelect},
      active_instance_id,
      ${await selectTaskColumnOrNull(db, 'recurring_series_id')},
      ${evidenceSelect},
      ${customFieldsSelect}
    FROM tasks
    WHERE id = ? ${db.inTransaction ? 'FOR UPDATE' : ''}
  `, input.taskId) as TaskOutcomeTaskRow | undefined;

  if (!existing) {
    throw new Error('Task not found');
  }

  const priorStatus = existing.status;
  const routingBaseStatus = priorStatus === 'needs_attention' && existing.previous_status
    ? existing.previous_status
    : priorStatus;

  if (priorStatus === 'cancelled' || priorStatus === 'done') {
    const message = `Ignored stale outcome for task #${input.taskId}: task is ${priorStatus}, outcome="${input.outcome}", actor="${changedBy}"${input.instanceId != null ? `, instance_id=${input.instanceId}` : ''}${input.summary ? `, summary: ${input.summary}` : ''}`;
    await insertAuditLog(db, message, input.taskId, input.instanceId);
    if (input.summary) {
      await addAuditNote(db, input.taskId, changedBy, `Ignored stale outcome: ${input.outcome} — ${input.summary}`);
    }

    return {
      ok: true,
      applied: false,
      ignored: true,
      reason: 'task_terminal',
      priorStatus,
      nextStatus: priorStatus,
      outcome: input.outcome,
    };
  }

  const authorityDecision = await resolveOutcomeAuthority(db, existing, input, changedBy);
  if (authorityDecision.kind === 'ignore') {
    await insertAuditLog(db, authorityDecision.auditMessage, input.taskId, input.instanceId);
    if (input.summary) {
      await addAuditNote(db, input.taskId, changedBy, authorityDecision.auditNote);
    }

    return {
      ok: true,
      applied: false,
      ignored: true,
      reason: authorityDecision.reason,
      priorStatus,
      nextStatus: priorStatus,
      outcome: input.outcome,
    };
  }

  const reloadedExisting = await reloadTaskOutcomeTaskRow(db, input.taskId);
  const projectId = reloadedExisting.project_id;

  // ── Outcome semantics ─────────────────────────────────────────────────────
  // Failure/blocker behavior is owned by the configured outcome vocabulary, and every outcome is
  // routed only by its own configured transition. No outcome borrows another outcome's route.
  const effectiveOutcome = input.outcome;
  const outcomeMeta = await loadOutcomeMeta(db, reloadedExisting, effectiveOutcome);
  const outcomeSemantics = {
    failureLike: isFailureLikeOutcome(effectiveOutcome, outcomeMeta),
    blockedLike: isBlockerLikeOutcome(effectiveOutcome, outcomeMeta),
  };
  const isUnsuccessfulOutcome = outcomeSemantics.failureLike || outcomeSemantics.blockedLike;

  const workflowModelRoute = await resolveWorkflowModelOutcome(db, {
        status: routingBaseStatus,
        task_type: reloadedExisting.task_type,
        workflow_id: reloadedExisting.workflow_id,
        workflow_type: reloadedExisting.workflow_type,
      }, effectiveOutcome);

  const gateResult = await requireReleaseGate(db, { ...reloadedExisting, status: routingBaseStatus }, effectiveOutcome, reloadedExisting.task_type);
  if (gateResult.errors.length > 0) {
    const refusal = gateResult.errors[0];
    await resolveRefusedTaskOutcome(db, {
            taskId: input.taskId,
            outcome: input.outcome,
            changedBy,
            reason: refusal,
            summary: input.summary ?? null,
            instanceId: input.instanceId ?? reloadedExisting.active_instance_id,
          });
    throw new RefusedTaskOutcomeError(refusal);
  }

  const canonicalNextStatus = workflowModelRoute?.nextStatus
    ?? (await canonicalOutcomeRoute(db, routingBaseStatus, effectiveOutcome, reloadedExisting.task_type, reloadedExisting.workflow_id, reloadedExisting.workflow_type));

  let route: { to_status: string } | undefined;
  if (!canonicalNextStatus) {
    route = await db.get(`
      SELECT to_status
      FROM routing_config
      WHERE from_status = ? AND outcome = ? AND enabled = 1
        AND project_id = ?
      LIMIT 1
    `, routingBaseStatus, effectiveOutcome, projectId) as { to_status: string } | undefined;
  }

  if (!canonicalNextStatus && !route) {
    const refusal = buildMissingRouteErrorMessage(routingBaseStatus, effectiveOutcome, reloadedExisting.task_type, reloadedExisting.workflow_id);
    await resolveRefusedTaskOutcome(db, {
            taskId: input.taskId,
            outcome: input.outcome,
            changedBy,
            reason: refusal,
            summary: input.summary ?? null,
            instanceId: input.instanceId ?? reloadedExisting.active_instance_id,
          });
    throw new WorkflowAllowedValuesError({
      message: refusal,
      code: 'task_outcome_not_allowed_for_workflow',
      field: 'outcome',
      attemptedValue: effectiveOutcome,
      allowedValues: [],
      scope: {
        workflowId: reloadedExisting.workflow_id,
        workflowType: reloadedExisting.workflow_type,
        taskType: reloadedExisting.task_type,
        fromStatus: routingBaseStatus,
      },
    });
  }

  const nextStatus = canonicalNextStatus ?? route!.to_status;
  await assertTaskStatusDefinedForWorkflow(db, nextStatus, {
        workflowId: reloadedExisting.workflow_id,
        workflowType: reloadedExisting.workflow_type,
      });
  const routedAssignment = await resolveTaskRoutingAssignment(db, reloadedExisting.workflow_id, reloadedExisting.project_id, reloadedExisting.task_type, nextStatus);
  const routedAssignedAgentId = routedAssignment.agent_id ?? reloadedExisting.assigned_agent_id;

  // Accepted semantic evidence, its transition and run bookkeeping share a
  // transaction/cause. Gate refusals above retain their existing audit behavior.
  const metricsInstanceId=input.instanceId??reloadedExisting.active_instance_id;
  const metricsOutcomeAgent=metricsInstanceId==null?undefined:await db.value<number>(
    'SELECT agent_id FROM job_instances WHERE id=? AND task_id=?',metricsInstanceId,input.taskId);
  return withMetricsCausation(db, `outcome:${input.taskId}:${randomUUID()}`, async (db) => {
    // With Keep same agent on, the board shows the agent the next status will wait for.
    const nextAssignedAgentId = (await resolveRequiredStatusOwner(db, input.taskId, nextStatus))?.agent_id ?? routedAssignedAgentId;
    // Store failure or blocker detail on the task when failing.
    // Also capture previous_status so retry or reopen can restore workflow
    // position instead of always resetting to 'ready'.
    const preserveFailureMetadata = isUnsuccessfulOutcome;
    const assignmentColumn = hasAssignedAgentColumn ? 'assigned_agent_id' : 'agent_id';
    if (isUnsuccessfulOutcome) {
      await db.run(`
        UPDATE tasks
        SET status = ?,
            ${assignmentColumn} = ?,
            failure_detail = ?,
            previous_status = ?,
            updated_at = to_char(now() AT TIME ZONE 'utc', 'YYYY-MM-DD HH24:MI:SS')
        WHERE id = ?
      `, nextStatus, nextAssignedAgentId, input.failureDetail ?? input.summary ?? null, preserveFailureMetadata ? priorStatus : null, input.taskId);
    } else {
      await db.run(`
        UPDATE tasks
        SET status = ?,
            ${assignmentColumn} = ?,
            failure_detail = NULL,
            previous_status = NULL,
            updated_at = to_char(now() AT TIME ZONE 'utc', 'YYYY-MM-DD HH24:MI:SS')
        WHERE id = ?
      `, nextStatus, nextAssignedAgentId, input.taskId);
    }
    // Only an accepted agent outcome ends a same-stage failure streak.
    if (!isRuntimeFailureOutcome(effectiveOutcome)) {
      await db.run('UPDATE tasks SET retry_count = 0, dispatch_retry = NULL WHERE id = ?', input.taskId);
    }
    await syncTaskActiveAgentFromInstance(db, input.taskId);

    // Record the task outcome on the authoritative instance so the Jobs UI can
    // distinguish execution status (done/failed) from task workflow outcome.
    const lifecyclePostedAt = nowTimestamp();
    let runtimeEndedBeforeOutcome = false;
    if (input.instanceId != null) {
      const runtimeState = await db.get(`SELECT runtime_ended_at FROM job_instances WHERE id = ?`, input.instanceId) as { runtime_ended_at: string | null } | undefined;
      runtimeEndedBeforeOutcome = Boolean(runtimeState?.runtime_ended_at);
      await db.run(`
        UPDATE job_instances
        SET task_outcome = ?,
            lifecycle_outcome_posted_at = COALESCE(lifecycle_outcome_posted_at, to_char(now() AT TIME ZONE 'utc', 'YYYY-MM-DD HH24:MI:SS')),
            lifecycle_handoff_status = CASE
              WHEN runtime_ended_at IS NOT NULL THEN 'reconciled'
              ELSE 'posted'
            END,
            semantic_outcome_missing = 0,
            runtime_completed_at = COALESCE(runtime_completed_at, runtime_ended_at)
        WHERE id = ?
      `, effectiveOutcome, input.instanceId);
    } else if (reloadedExisting.active_instance_id != null) {
      const runtimeState = await db.get(`SELECT runtime_ended_at FROM job_instances WHERE id = ?`, reloadedExisting.active_instance_id) as { runtime_ended_at: string | null } | undefined;
      runtimeEndedBeforeOutcome = Boolean(runtimeState?.runtime_ended_at);
      await db.run(`
        UPDATE job_instances
        SET task_outcome = ?,
            lifecycle_outcome_posted_at = COALESCE(lifecycle_outcome_posted_at, to_char(now() AT TIME ZONE 'utc', 'YYYY-MM-DD HH24:MI:SS')),
            lifecycle_handoff_status = CASE
              WHEN runtime_ended_at IS NOT NULL THEN 'reconciled'
              ELSE 'posted'
            END,
            semantic_outcome_missing = 0,
            runtime_completed_at = COALESCE(runtime_completed_at, runtime_ended_at)
        WHERE id = ?
      `, effectiveOutcome, reloadedExisting.active_instance_id);
    }

    // An accepted outcome ends its authoritative run independently of the destination task status.
    // Close first, then release ownership after the final-callback grace period.
    let instanceClosed = false;
    const authoritativeInstanceId = input.instanceId ?? reloadedExisting.active_instance_id;
    if (!input.dryRun && authoritativeInstanceId != null && isTerminalOutcome(effectiveOutcome)) {
      // An outcome an agent posts describes the task; its run finished. Only the built-in
      // runtime_failed, posted when the run itself died, marks the run failed.
      const instanceStatus = isRuntimeFailureOutcome(effectiveOutcome) ? 'failed' : 'done';
      try {
        const closeResult = await closeInstance({
          db,
          instanceId: authoritativeInstanceId,
          status: instanceStatus,
          summary: input.summary ?? null,
          outcome: effectiveOutcome,
          skipIfAlreadyDone: true,
          recordCompletionNote: false,
        });
        instanceClosed = closeResult.closed;
      } catch (closeErr) {
        // Non-fatal: log and continue. Task status was already updated.
        console.warn(`[taskOutcome] Auto-close failed for instance ${authoritativeInstanceId} (non-fatal):`, closeErr instanceof Error ? closeErr.message : closeErr);
      }
    }

    await cleanupTaskExecutionLinkage(db, input.taskId, {
          changedBy: 'task_outcome',
        });
    await cleanupTerminalTaskWorkspaces(db, input.taskId);
    await writeTaskLifecycleOutcomeHistory(db, input.taskId, changedBy, {
          outcome: effectiveOutcome,
          postedAt: lifecyclePostedAt,
          postedAfterRuntimeEnd: runtimeEndedBeforeOutcome,
        });
    if (nextAssignedAgentId !== reloadedExisting.assigned_agent_id) {
      await logHistory(
              db,
              input.taskId,
              changedBy,
              'assigned_agent_id',
              await resolveAgentName(db, reloadedExisting.assigned_agent_id),
              await resolveAgentName(db, nextAssignedAgentId),
            );
    }

    // ── Emit task_event for this outcome-driven status transition (#586) ─────
    await writeTaskStatusChange(db, input.taskId, changedBy, priorStatus, nextStatus, {
          instanceId: input.instanceId ?? reloadedExisting.active_instance_id,
          reason: input.summary ?? null,
          projectId: reloadedExisting.project_id,
          agentId: reloadedExisting.agent_id,
        });

    // ── Record failure_stage on instance (#586) ──────────────────────────────
    if (isUnsuccessfulOutcome) {
      const failInstanceId = input.instanceId ?? reloadedExisting.active_instance_id;
      if (failInstanceId != null) {
        try {
          await db.run(`UPDATE job_instances SET failure_stage = ? WHERE id = ?`, priorStatus, failInstanceId);
        } catch { /* non-fatal */ }
      }
    }

    const finalTaskState = await reloadTaskOutcomeTaskRow(db, input.taskId);

    const message = `Outcome transition: task #${input.taskId} (${priorStatus} → ${nextStatus}), outcome="${effectiveOutcome}", actor="${changedBy}"${finalTaskState.agent_id ? `, agent_id=${finalTaskState.agent_id}` : ''}${input.instanceId != null ? `, instance_id=${input.instanceId}` : ''}${input.summary ? `, summary: ${input.summary}` : ''}`;
    await insertAuditLog(db, message, input.taskId, input.instanceId);

    if (input.summary) {
      await addAuditNote(db, input.taskId, changedBy, `Outcome: ${effectiveOutcome} — ${input.summary}`);
    }

    if (!input.dryRun) {
      await enqueue(db,input.taskId,priorStatus,nextStatus,effectiveOutcome,authoritativeInstanceId??null,changedBy);
      const event = { taskId: input.taskId, fromStatus: priorStatus, toStatus: nextStatus, source: changedBy };
      if (isRuntimeFailureOutcome(effectiveOutcome)) {
        afterCommit(db, pool => { void notifyTaskStatusChange(pool, event).catch(error =>
          console.error('[taskOutcome] Runtime failure notification failed', error)); });
      } else {
        await notifyTaskStatusChange(db, event);
      }
    }

    return {
      ok: true,
      applied: true,
      ignored: false,
      priorStatus,
      nextStatus,
      outcome: effectiveOutcome,
      instanceClosed,
    };
  }, {outcomeAgentId:metricsOutcomeAgent});
}
