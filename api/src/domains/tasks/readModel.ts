import { filterAssignee } from './assignee';
import { getDb } from '../../db/client';
import { activeProjectPredicate, hideArchivedProjectsCondition } from '../../lib/projectArchive';
import { listTaskStatusOwners } from './statusOwners';
import { getTaskMcpRecovery } from '../../lib/mcpRecovery';
import { getTaskLaunchHold } from '../execution/launchHolds';
import { evaluateTaskIntegrity } from '../../lib/taskRelease';
import { listConfiguredTerminalStatuses } from './terminality';
import { parseCustomFields, resolveTaskFieldSchema } from './fields';
import { getCanonicalTaskCustomFields, getCanonicalTaskRecord, stripTaskLifecycleEvidenceFields } from './evidence';
import { getTaskRelationshipsForEnrichment, type TaskRelationshipRecord } from './relationships';
import { tableExists as sharedTableExists, columnExists as sharedColumnExists } from "../../db/introspection";
import { nowTimestamp, timestampFromEpochMs } from '../../lib/timestamps';
import { TASK_RECURRENCE_SELECT, taskRecurrenceMetadata, type TaskRecurrenceMetadata } from './recurrence';
import { taskActorDisplayNames, withNoteAuthorNames } from './actorDisplay';

export type TaskRecord = Record<string, unknown>;

const LIVE_TASK_INSTANCE_STATUSES = ['queued', 'dispatched', 'running'] as const;

export function stripRetiredTaskColumns(row: TaskRecord): TaskRecord {
  const retiredFailureColumn = ['failure', 'class'].join('_');
  const { [retiredFailureColumn]: _retiredFailureColumn, task_key: _taskKey, ...rest } = row;
  return rest;
}

async function tableHasTaskColumn(db: ReturnType<typeof getDb>, column: string): Promise<boolean> {
  return await sharedColumnExists(db, 'tasks', column);
}

function stripPublicTaskResponseColumns(row: TaskRecord): TaskRecord {
  return { ...stripTaskLifecycleEvidenceFields(stripRetiredTaskColumns(row)), ...taskRecurrenceMetadata(row) };
}

export async function enrichTask(task: TaskRecord): Promise<TaskRecord> {
  const db = getDb();
  const canonicalTask = getCanonicalTaskRecord(task);
  const publicTask = stripPublicTaskResponseColumns(task);
  const id = task.id as number;
  const tenantId = typeof task.tenant_id === 'number' ? task.tenant_id : null;
  const tenantFilter = tenantId == null ? '' : ' AND t.tenant_id = ?';
  const changedFiles = (() => {
    try {
      const raw = task.changed_files_json;
      return typeof raw === 'string' ? JSON.parse(raw) : [];
    } catch {
      return [];
    }
  })();
  const customFields = (() => {
    try {
      return getCanonicalTaskCustomFields(task);
    } catch {
      return {};
    }
  })();
  const resolvedFieldSchema = await resolveTaskFieldSchema(task.workflow_id, task.task_type);
  const assignedAgentId = typeof task.assigned_agent_id === 'number' ? task.assigned_agent_id : null;
  const activeAgentId = typeof task.agent_id === 'number' ? task.agent_id : null;
  const agentNames = (async () => {
    const ids = [...new Set([assignedAgentId, activeAgentId].filter((value): value is number => value != null))];
    if (ids.length === 0) return new Map<number, string>();
    const rows = await db.all(`
      SELECT id, name
      FROM agents
      WHERE id IN (${ids.map(() => '?').join(',')})
    `, ...ids) as Array<{ id: number; name: string }>;
    return new Map(rows.map((row) => [row.id, row.name]));
  })();
  const unifiedCustomFields = { ...customFields };
  for (const field of resolvedFieldSchema.schema.fields ?? []) {
    if (unifiedCustomFields[field.key] !== undefined && unifiedCustomFields[field.key] !== null && unifiedCustomFields[field.key] !== '') continue;
    const legacyValue = canonicalTask[field.key];
    if (legacyValue !== undefined && legacyValue !== null && legacyValue !== '') {
      unifiedCustomFields[field.key] = legacyValue;
    }
  }

  const hasRelationshipTable = await sharedTableExists(db, 'task_relationships');
  const blockers = hasRelationshipTable
    ? await db.all(`
      SELECT DISTINCT t.*, a.name as agent_name, s.name as workflow_name
      FROM tasks t
      LEFT JOIN agents a ON a.id = t.agent_id
      LEFT JOIN workflows s ON s.id = t.workflow_id
      WHERE (
        t.id IN (SELECT blocker_id FROM task_dependencies WHERE blocked_id = ?)
         OR t.id IN (
           SELECT target_task_id
           FROM task_relationships
           WHERE source_task_id = ? AND relationship_type_key = 'blocked_by'
         )
         OR t.id IN (
           SELECT source_task_id
           FROM task_relationships
           WHERE target_task_id = ? AND relationship_type_key = 'blocks'
         )
      )
      ${tenantFilter}
    `, ...(tenantId == null ? [id, id, id] : [id, id, id, tenantId])) as TaskRecord[]
    : await db.all(`
      SELECT t.*, a.name as agent_name, s.name as workflow_name
      FROM tasks t
      LEFT JOIN agents a ON a.id = t.agent_id
      LEFT JOIN workflows s ON s.id = t.workflow_id
      WHERE t.id IN (SELECT blocker_id FROM task_dependencies WHERE blocked_id = ?)
      ${tenantFilter}
    `, ...(tenantId == null ? [id] : [id, tenantId])) as TaskRecord[];

  const blocking = hasRelationshipTable
    ? await db.all(`
      SELECT DISTINCT t.*, a.name as agent_name, s.name as workflow_name
      FROM tasks t
      LEFT JOIN agents a ON a.id = t.agent_id
      LEFT JOIN workflows s ON s.id = t.workflow_id
      WHERE (
        t.id IN (SELECT blocked_id FROM task_dependencies WHERE blocker_id = ?)
         OR t.id IN (
           SELECT source_task_id
           FROM task_relationships
           WHERE target_task_id = ? AND relationship_type_key = 'blocked_by'
         )
         OR t.id IN (
           SELECT target_task_id
           FROM task_relationships
           WHERE source_task_id = ? AND relationship_type_key = 'blocks'
         )
      )
      ${tenantFilter}
    `, ...(tenantId == null ? [id, id, id] : [id, id, id, tenantId])) as TaskRecord[]
    : await db.all(`
      SELECT t.*, a.name as agent_name, s.name as workflow_name
      FROM tasks t
      LEFT JOIN agents a ON a.id = t.agent_id
      LEFT JOIN workflows s ON s.id = t.workflow_id
      WHERE t.id IN (SELECT blocked_id FROM task_dependencies WHERE blocker_id = ?)
      ${tenantFilter}
    `, ...(tenantId == null ? [id] : [id, tenantId])) as TaskRecord[];

  const latestTaskOutcome = typeof task.latest_task_outcome === 'string' && task.latest_task_outcome.trim()
    ? task.latest_task_outcome.trim()
    : (typeof task.active_instance_task_outcome === 'string' && task.active_instance_task_outcome.trim() ? task.active_instance_task_outcome.trim() : null);
  const relationships = await getTaskRelationshipsForEnrichment(id);
  const blockerState = hasRelationshipTable
    ? await resolveBlockerState(db, task, relationships)
    // Without the relationship model dispatch gates on legacy task_dependencies
    // rows whose blocker is not done; mirror that exactly.
    : { activeBlockerIds: new Set(blockers.filter(b => b.status !== 'done').map(b => Number(b.id))), taskIsTerminal: false };
  return {
    ...publicTask,
    runtime_recovery: await getTaskMcpRecovery(db, task),
    launch_hold: await getTaskLaunchHold(db, id),
    ...await evaluateTaskIntegrity({ ...canonicalTask, ...unifiedCustomFields } as { status?: string | null; task_type?: string | null }, db),
    latest_task_outcome: latestTaskOutcome,
    changed_files: changedFiles,
    custom_fields: unifiedCustomFields,
    resolved_workflow_type: resolvedFieldSchema.workflow_type,
    resolved_custom_field_schema: resolvedFieldSchema.schema,
    relationships,
    assigned_agent_name: assignedAgentId == null ? null : (await agentNames).get(assignedAgentId) ?? null,
    active_agent_name: activeAgentId == null ? null : (await agentNames).get(activeAgentId) ?? null,
    // True only while an unresolved blocker relationship holds this task back.
    // A run outcome of "blocked" does not set it; the UI's blocked badge reads this.
    is_blocked: !blockerState.taskIsTerminal && blockerState.activeBlockerIds.size > 0,
    blockers: blockers.map((blocker) => ({
      ...stripPublicTaskResponseColumns(blocker),
      blocks_dispatch: blockerState.activeBlockerIds.has(Number(blocker.id)),
    })),
    blocking: blocking.map(stripPublicTaskResponseColumns),
  };
}

/**
 * Which of a task's blockers still hold it back, decided the way dispatch
 * decides it (getRelationshipDispatchEligibility): only relationship types that
 * affect dispatch eligibility count, and a blocker stops counting once it
 * reaches one of the type's resolved statuses or any status its own workflow
 * configures as terminal, e.g. cancelled. Terminal statuses are only looked up
 * when the task has such a relationship, since most tasks on a board have none.
 */
async function resolveBlockerState(
  db: ReturnType<typeof getDb>,
  task: TaskRecord,
  relationships: TaskRelationshipRecord[],
): Promise<{ activeBlockerIds: Set<number>; taskIsTerminal: boolean }> {
  const taskId = Number(task.id);
  const tenantId = typeof task.tenant_id === 'number' ? task.tenant_id : null;
  const candidates: Array<{ blockerId: number; status: string; workflowId: number | null; resolved: string[] }> = [];
  for (const relationship of relationships) {
    const type = relationship.type;
    if (!type || Number(type.affects_dispatch_eligibility) !== 1) continue;
    const blockerSide = type.direction_semantics === 'target_blocks_source' && relationship.source_task_id === taskId
      ? relationship.target_task
      : type.direction_semantics === 'source_blocks_target' && relationship.target_task_id === taskId
        ? relationship.source_task
        : null;
    if (!blockerSide) continue;
    const workflowId = blockerSide.workflow_id == null ? null : Number(blockerSide.workflow_id);
    candidates.push({
      blockerId: Number(blockerSide.id),
      status: String(blockerSide.status ?? ''),
      workflowId: Number.isFinite(workflowId) ? workflowId : null,
      resolved: type.resolved_statuses ?? [],
    });
  }
  if (candidates.length === 0) return { activeBlockerIds: new Set(), taskIsTerminal: false };

  const terminalByWorkflow = new Map<number | null, Promise<string[]>>();
  const terminalStatusesFor = (workflowId: number | null) => {
    let statuses = terminalByWorkflow.get(workflowId);
    if (!statuses) {
      statuses = listConfiguredTerminalStatuses(db, { workflowId, tenantId });
      terminalByWorkflow.set(workflowId, statuses);
    }
    return statuses;
  };

  const activeBlockerIds = new Set<number>();
  for (const candidate of candidates) {
    if (candidate.resolved.includes(candidate.status)) continue;
    if ((await terminalStatusesFor(candidate.workflowId)).includes(candidate.status)) continue;
    activeBlockerIds.add(candidate.blockerId);
  }
  const taskWorkflowId = task.workflow_id == null ? null : Number(task.workflow_id);
  const taskIsTerminal = activeBlockerIds.size > 0
    && (await terminalStatusesFor(Number.isFinite(taskWorkflowId) ? taskWorkflowId : null)).includes(String(task.status));
  return { activeBlockerIds, taskIsTerminal };
}

export async function enrichTasks(tasks: TaskRecord[]): Promise<TaskRecord[]> {
  return Promise.all(tasks.map(enrichTask));
}

export const TASK_SELECT = `
  SELECT
    t.*,
    a.name as agent_name,
    assignee.name AS assigned_person_name,
    s.name as workflow_name,
    ji.id as active_instance_id,
    ji.status as active_instance_status,
    ji.session_key as active_instance_session_key,
    ji.created_at as active_instance_created_at,
    ji.dispatched_at as active_instance_dispatched_at,
    ji.started_at as active_instance_started_at,
    ji.completed_at as active_instance_completed_at,
    ji.runtime_ended_at as active_instance_runtime_ended_at,
    ji.runtime_completed_at as active_instance_runtime_completed_at,
    ji.runtime_end_success as active_instance_runtime_end_success,
    ji.runtime_end_error as active_instance_runtime_end_error,
    ji.runtime_end_source as active_instance_runtime_end_source,
    ji.lifecycle_handoff_status as active_instance_lifecycle_handoff_status,
    ji.semantic_outcome_missing as active_instance_semantic_outcome_missing,
    ji.lifecycle_outcome_posted_at as active_instance_lifecycle_outcome_posted_at,
    ia.current_stage as latest_run_stage,
    ia.last_agent_heartbeat_at,
    ia.last_meaningful_output_at,
    ia.latest_commit_hash,
    ia.branch_name,
    ia.changed_files_json,
    ia.changed_files_count,
    ia.summary as latest_artifact_summary,
    ia.blocker_reason,
    ia.outcome as latest_run_outcome,
    ia.stale as run_is_stale,
    ia.stale_at as run_stale_at,
    ia.updated_at as artifact_updated_at,
    ji.task_outcome as active_instance_task_outcome,
    (
      SELECT ji2.task_outcome
      FROM job_instances ji2
      WHERE ji2.task_id = t.id
        AND ji2.task_outcome IS NOT NULL
        AND ji2.task_outcome != ''
      ORDER BY COALESCE(ji2.lifecycle_outcome_posted_at, ji2.completed_at, ji2.runtime_completed_at, ji2.runtime_ended_at, ji2.created_at) DESC,
               ji2.id DESC
      LIMIT 1
    ) AS latest_task_outcome,
    origin_t.title as origin_task_title,
    COALESCE(tom.spawned_defects, 0) as spawned_defects
  FROM tasks t
  LEFT JOIN people assignee ON assignee.id=t.assigned_person_id AND assignee.tenant_id=t.tenant_id
  LEFT JOIN agents a ON a.id = t.agent_id
  LEFT JOIN workflows s ON s.id = t.workflow_id
  LEFT JOIN job_instances ji ON ji.id = t.active_instance_id
  LEFT JOIN instance_artifacts ia ON ia.instance_id = ji.id
  LEFT JOIN tasks origin_t ON origin_t.id = t.origin_task_id
  LEFT JOIN task_outcome_metrics tom ON tom.task_id = t.id
`;

export async function searchTasks(
  db: ReturnType<typeof getDb>,
  query: { q?: unknown; exclude_id?: unknown; limit?: unknown; project_id?: unknown; workflow_id?: unknown; tenant_id?: unknown },
): Promise<Array<{ id: number; title: string; status: string } & TaskRecurrenceMetadata>> {
  const q = String(query.q ?? '').trim();
  const excludeId = query.exclude_id ? Number(query.exclude_id) : null;
  const projectId = query.project_id ? Number(query.project_id) : null;
  const workflowId = query.workflow_id ? Number(query.workflow_id) : null;
  const tenantId = query.tenant_id ? Number(query.tenant_id) : null;
  const limit = Math.min(Math.max(1, Number(query.limit) || 20), 50);

  if (!q) return [];

  const params: unknown[] = [];
  const idQuery = q.replace(/^#/, '');
  let condition = '';

  if (/^\d+$/.test(idQuery)) {
    condition = 'CAST(t.id AS TEXT) LIKE ?';
    params.push(`${idQuery}%`);
  } else {
    condition = 'LOWER(t.title) LIKE ?';
    params.push(`%${q.toLowerCase()}%`);
  }

  let excludeCondition = '';
  if (excludeId !== null) {
    excludeCondition = ' AND t.id != ?';
    params.push(excludeId);
  }

  let contextCondition = '';
  if (projectId !== null && Number.isInteger(projectId) && projectId > 0) {
    contextCondition += ' AND t.project_id = ?';
    params.push(projectId);
  }
  if (workflowId !== null && Number.isInteger(workflowId) && workflowId > 0) {
    contextCondition += ' AND t.workflow_id = ?';
    params.push(workflowId);
  }
  const hideArchived = hideArchivedProjectsCondition({ project_id: projectId }, 't.project_id', [workflowId]);
  if (hideArchived) contextCondition += ` AND ${hideArchived}`;
  if (tenantId !== null && Number.isInteger(tenantId) && tenantId > 0) {
    contextCondition += ' AND t.tenant_id = ?';
    params.push(tenantId);
  }

  params.push(limit);

  return await db.all(`
    SELECT t.id, t.title, t.status, ${TASK_RECURRENCE_SELECT}
    FROM tasks t
    WHERE ${condition}${excludeCondition}${contextCondition}
    ORDER BY t.id DESC
    LIMIT ?
  `, ...params) as Array<{ id: number; title: string; status: string } & TaskRecurrenceMetadata>;
}

const PROJECT_TASK_SEARCH_MAX_LIMIT = 50;
const PROJECT_TASK_SEARCH_DEFAULT_LIMIT = 20;
const CUSTOM_FIELD_KEY_PATTERN = /^[A-Za-z0-9_.-]{1,64}$/;

export interface ProjectTaskSearchInput {
  tenant_id: number;
  project_id: number;
  workflow_id?: unknown;

  statuses?: unknown;
  status?: unknown;
  active_only?: unknown;
  nonterminal_only?: unknown;
  task_type?: unknown;
  custom_fields?: unknown;
  limit?: unknown;
  offset?: unknown;
}

export interface ProjectTaskSearchResult {
  tasks: Array<TaskRecurrenceMetadata & {
    id: number;
    title: string;
    status: string | null;
    task_type: string | null;
    project_id: number;
    workflow_id: number | null;
    workflow_name: string | null;
    agent_id: number | null;
    agent_name: string | null;
    active_instance_id: number | null;
    updated_at: string | null;
    matched_custom_fields: Record<string, unknown>;
  }>;
  total: number;
  hasMore: boolean;
  limit: number;
  offset: number;
  project_id: number;
}

function parseBoundedPositiveInt(value: unknown, fallback: number, max: number): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(Math.max(1, Math.trunc(parsed)), max);
}

function parseBoundedOffset(value: unknown): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(parsed)) return 0;
  return Math.max(0, Math.trunc(parsed));
}

function parseStringList(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.map((entry) => String(entry).trim()).filter(Boolean);
  }
  if (typeof value === 'string') {
    return value.split(',').map((entry) => entry.trim()).filter(Boolean);
  }
  return [];
}

function parseBooleanFlag(value: unknown): boolean {
  return value === true || value === 1 || value === '1' || value === 'true';
}

function parseExactCustomFieldMatches(value: unknown): Record<string, unknown> {
  if (value == null || value === '') return {};
  const parsed = typeof value === 'string' ? JSON.parse(value) : value;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('custom_fields must be an object of exact field matches');
  }
  const matches = parsed as Record<string, unknown>;
  for (const [key, matchValue] of Object.entries(matches)) {
    if (!CUSTOM_FIELD_KEY_PATTERN.test(key)) {
      throw new Error(`Invalid custom field key "${key}"`);
    }
    if (
      matchValue !== null
      && typeof matchValue !== 'string'
      && typeof matchValue !== 'number'
      && typeof matchValue !== 'boolean'
    ) {
      throw new Error(`custom_fields.${key} must be a string, number, boolean, or null exact match`);
    }
  }
  return matches;
}

function customFieldMatchesSqlKey(key: string): string {
  return key;
}

function normalizeCustomFieldSqlValue(value: unknown): unknown {
  if (value === null || value === undefined) return value;
  return String(value);
}

export async function searchProjectTasks(
  db: ReturnType<typeof getDb>,
  input: ProjectTaskSearchInput,
): Promise<ProjectTaskSearchResult> {
  const tenantId = Number(input.tenant_id);
  const projectId = Number(input.project_id);
  if (!Number.isInteger(tenantId) || tenantId <= 0) throw new Error('tenant_id is required');
  if (!Number.isInteger(projectId) || projectId <= 0) throw new Error('project_id is required');

  const limit = parseBoundedPositiveInt(input.limit, PROJECT_TASK_SEARCH_DEFAULT_LIMIT, PROJECT_TASK_SEARCH_MAX_LIMIT);
  const offset = parseBoundedOffset(input.offset);
  const parsedWorkflowId = Number(input.workflow_id);
  const workflowId = Number.isInteger(parsedWorkflowId) && parsedWorkflowId > 0 ? parsedWorkflowId : null;
  const statuses = parseStringList(input.statuses ?? input.status);
  const taskType = typeof input.task_type === 'string' && input.task_type.trim() ? input.task_type.trim() : null;
  const customFieldMatches = parseExactCustomFieldMatches(input.custom_fields);

  const conditions = ['t.tenant_id = ?', 't.project_id = ?'];
  const params: unknown[] = [tenantId, projectId];

  if (workflowId !== null) {
    conditions.push('t.workflow_id = ?');
    params.push(workflowId);
  }
  if (statuses.length === 1) {
    conditions.push('t.status = ?');
    params.push(statuses[0]);
  } else if (statuses.length > 1) {
    conditions.push(`t.status IN (${statuses.map(() => '?').join(',')})`);
    params.push(...statuses);
  }
  if (parseBooleanFlag(input.active_only) || parseBooleanFlag(input.nonterminal_only)) {
    const terminalStatuses = await listConfiguredTerminalStatuses(db, { workflowId, tenantId });
    if (terminalStatuses.length > 0) {
      conditions.push(`(t.status IS NULL OR t.status NOT IN (${terminalStatuses.map(() => '?').join(',')}))`);
      params.push(...terminalStatuses);
    }
  }
  if (taskType) {
    conditions.push('t.task_type = ?');
    params.push(taskType);
  }
  for (const [key, value] of Object.entries(customFieldMatches)) {
    // PostgreSQL rejects a parameter after IS, and the SQL here is built per request,
    // so branch on nullness instead of binding a null-safe comparison.
    const sqlValue = normalizeCustomFieldSqlValue(value);
    if (sqlValue === null || sqlValue === undefined) {
      conditions.push('jsonb_extract_path_text(t.custom_fields_json::jsonb, ?) IS NULL');
      params.push(customFieldMatchesSqlKey(key));
    } else {
      conditions.push('jsonb_extract_path_text(t.custom_fields_json::jsonb, ?) = ?');
      params.push(customFieldMatchesSqlKey(key), sqlValue);
    }
  }

  const whereSql = conditions.join(' AND ');
  const total = (await db.get(`SELECT COUNT(*) AS total FROM tasks t WHERE ${whereSql}`, ...params) as { total: number }).total;
  const rows = await db.all(`
    SELECT
      t.id,
      t.title,
      t.status,
      t.task_type,
      t.project_id,
      t.workflow_id,
      s.name AS workflow_name,
      t.agent_id,
      a.name AS agent_name,
      t.active_instance_id,
      t.updated_at,
      ${TASK_RECURRENCE_SELECT},
      t.custom_fields_json
    FROM tasks t
    LEFT JOIN workflows s ON s.id = t.workflow_id AND s.tenant_id = t.tenant_id
    LEFT JOIN agents a ON a.id = t.agent_id AND a.tenant_id = t.tenant_id
    WHERE ${whereSql}
    ORDER BY t.updated_at DESC, t.id DESC
    LIMIT ? OFFSET ?
  `, ...params, limit, offset) as Array<Record<string, unknown>>;

  const customFieldKeys = Object.keys(customFieldMatches);
  return {
    tasks: rows.map((row) => {
      const customFields = parseCustomFields(row.custom_fields_json);
      const matchedCustomFields: Record<string, unknown> = {};
      for (const key of customFieldKeys) {
        matchedCustomFields[key] = customFields[key] ?? null;
      }
      return {
        ...taskRecurrenceMetadata(row),
        id: Number(row.id),
        title: String(row.title ?? ''),
        status: typeof row.status === 'string' ? row.status : null,
        task_type: typeof row.task_type === 'string' ? row.task_type : null,
        project_id: Number(row.project_id),
        workflow_id: typeof row.workflow_id === 'number' ? row.workflow_id : null,
        workflow_name: typeof row.workflow_name === 'string' ? row.workflow_name : null,
        agent_id: typeof row.agent_id === 'number' ? row.agent_id : null,
        agent_name: typeof row.agent_name === 'string' ? row.agent_name : null,
        active_instance_id: typeof row.active_instance_id === 'number' ? row.active_instance_id : null,
        updated_at: typeof row.updated_at === 'string' ? row.updated_at : null,
        matched_custom_fields: matchedCustomFields,
      };
    }),
    total,
    hasMore: offset + limit < total,
    limit,
    offset,
    project_id: projectId,
  };
}

export async function listRecentlyCompletedTasks(
  db: ReturnType<typeof getDb>,
  hoursRaw: unknown,
  projectIdRaw?: unknown,
  tenantIdRaw?: unknown,
): Promise<{ hours: number; count: number; tasks: Record<string, unknown>[] }> {
  const hours = Math.max(1, Math.min(168, Number(hoursRaw) || 24));
  const projectId = Number(projectIdRaw) || null;
  const tenantId = Number(tenantIdRaw) || null;
  const projectFilter = projectId ? 'AND t.project_id = ?' : `AND ${activeProjectPredicate('t.project_id')}`;
  const tenantFilter = tenantId ? 'AND t.tenant_id = ?' : '';
  // The cutoff is computed HERE and bound as one parameter rather than assembled in SQL: an
  // interval literal cannot be built by string concatenation. updated_at is canonical-format
  // text, so a direct comparison against a canonical timestamp is correct.
  const cutoff = timestampFromEpochMs(Date.now() - hours * 60 * 60 * 1000) ?? nowTimestamp();
  const params: unknown[] = [cutoff];
  if (projectId) params.push(projectId);
  if (tenantId) params.push(tenantId);
  const customFieldsSelect = await tableHasTaskColumn(db, 'custom_fields_json')
    ? 't.custom_fields_json'
    : 'NULL AS custom_fields_json';

  const rows = await db.all(`
    SELECT
      t.id,
      t.title,
      t.status,
      t.priority,
      t.project_id,
      ${TASK_RECURRENCE_SELECT},
      ${customFieldsSelect},
      t.updated_at,
      t.agent_id,
      a.name  AS agent_name,
      a.job_title AS job_title,
      p.name  AS project_name,
      s.name  AS workflow_name,
      (
        SELECT th.new_value
        FROM task_history th
        WHERE th.task_id = t.id
          AND th.field = 'status'
          AND th.new_value = 'done'
        ORDER BY th.created_at DESC
        LIMIT 1
      ) AS completion_status,
      (
        SELECT th.created_at
        FROM task_history th
        WHERE th.task_id = t.id
          AND th.field = 'status'
          AND th.new_value = 'done'
        ORDER BY th.created_at DESC
        LIMIT 1
      ) AS completed_at,
      (
        SELECT ji2.task_outcome
        FROM job_instances ji2
        WHERE ji2.task_id = t.id
          AND ji2.task_outcome IS NOT NULL
          AND ji2.task_outcome != ''
        ORDER BY ji2.completed_at DESC
        LIMIT 1
      ) AS outcome
    FROM tasks t
    LEFT JOIN agents a ON a.id = t.agent_id
    LEFT JOIN projects p ON p.id = t.project_id
    LEFT JOIN workflows s ON s.id = t.workflow_id
    WHERE t.status = 'done'
      AND t.updated_at >= ?
      ${projectFilter}
      ${tenantFilter}
    ORDER BY t.updated_at DESC
  `, ...params) as Record<string, unknown>[];

  return {
    hours,
    count: rows.length,
    tasks: rows.map((row) => ({
      ...stripPublicTaskResponseColumns(row),
      custom_fields: parseCustomFields(row.custom_fields_json),
    })),
  };
}

export async function listTasks(
  db: ReturnType<typeof getDb>,
  query: {
    project_id?: unknown;
    workflow_id?: unknown;
    job_id?: unknown;
    assignee?: unknown;
    limit?: unknown;
    offset?: unknown;
    exclude_done?: unknown;
    include_closed?: unknown;
    origin_task_id?: unknown;
    defect_type?: unknown;
    status?: unknown;
    task_type?: unknown;
    activeInstancesOnly?: unknown;
    active_instances_only?: unknown;
    live_instances_only?: unknown;
    tenant_id?: unknown;
    include_archived?: unknown;
  },
): Promise<Record<string, unknown>[] | Record<string, unknown>> {
  const {
    project_id,
    workflow_id,
    job_id,
    limit,
    offset,
    exclude_done,
    include_closed,
    origin_task_id,
    defect_type,
    status,
    task_type,
    activeInstancesOnly,
    active_instances_only,
    live_instances_only,
    tenant_id,
  } = query;

  let sql = TASK_SELECT;
  const params: unknown[] = [];
  const conditions: string[] = [];
  filterAssignee(query.assignee,conditions,params);
  const hasAssignedAgentColumn = await sharedColumnExists(db, 'tasks', 'assigned_agent_id');

  if (project_id) {
    conditions.push('t.project_id = ?');
    params.push(Number(project_id));
  }
  const hideArchived = hideArchivedProjectsCondition(query, 't.project_id', [workflow_id, origin_task_id]);
  if (hideArchived) conditions.push(hideArchived);
  if (tenant_id) {
    conditions.push('t.tenant_id = ?');
    params.push(Number(tenant_id));
  }
  if (workflow_id) {
    conditions.push('t.workflow_id = ?');
    params.push(Number(workflow_id));
  }
  if (job_id) {
    conditions.push(hasAssignedAgentColumn
      ? '(COALESCE(t.assigned_agent_id, t.agent_id) = ? OR (t.assigned_agent_id IS NULL AND t.agent_id IS NULL))'
      : '(t.agent_id = ? OR t.agent_id IS NULL)');
    params.push(Number(job_id));
  }
  if (origin_task_id) {
    conditions.push('t.origin_task_id = ?');
    params.push(Number(origin_task_id));
  }
  if (defect_type) {
    conditions.push('t.defect_type = ?');
    params.push(String(defect_type));
  }
  if (status) {
    const statuses = String(status).split(',').map((entry) => entry.trim()).filter(Boolean);
    if (statuses.length === 1) {
      conditions.push('t.status = ?');
      params.push(statuses[0]);
    } else if (statuses.length > 1) {
      conditions.push(`t.status IN (${statuses.map(() => '?').join(',')})`);
      params.push(...statuses);
    }
  }
  if (task_type) {
    const taskTypes = String(task_type).split(',').map((entry) => entry.trim()).filter(Boolean);
    if (taskTypes.length > 0) {
      conditions.push(`t.task_type IN (${taskTypes.map(() => '?').join(',')})`);
      params.push(...taskTypes);
    }
  }
  if (
    activeInstancesOnly === 'true' ||
    activeInstancesOnly === '1' ||
    active_instances_only === 'true' ||
    active_instances_only === '1'
  ) {
    conditions.push('t.active_instance_id IS NOT NULL');
  }
  if (live_instances_only === 'true' || live_instances_only === '1') {
    conditions.push(`t.active_instance_id IS NOT NULL AND EXISTS (
      SELECT 1
      FROM job_instances live_ji
      WHERE live_ji.id = t.active_instance_id
        AND live_ji.status IN (${LIVE_TASK_INSTANCE_STATUSES.map(() => '?').join(',')})
    )`);
    params.push(...LIVE_TASK_INSTANCE_STATUSES);
  }
  if (exclude_done === 'true' || exclude_done === '1') {
    conditions.push("t.status != 'done'");
  }
  if (!include_closed || include_closed === 'false') {
    conditions.push(`(t.workflow_id IS NULL OR EXISTS (
      SELECT 1 FROM workflows sp WHERE sp.id = t.workflow_id AND sp.status != 'closed'
    ))`);
  }
  if (conditions.length > 0) {
    sql += ` WHERE ${conditions.join(' AND ')}`;
  }

  sql += ' ORDER BY t.created_at DESC, t.id DESC';

  if (limit !== undefined) {
    const lim = Math.min(Math.max(1, Number(limit) || 50), 500);
    const off = Math.max(0, Number(offset) || 0);

    let countQuery = 'SELECT COUNT(*) as total FROM tasks t';
    if (conditions.length > 0) {
      countQuery += ` WHERE ${conditions.join(' AND ')}`;
    }
    const countResult = await db.get(countQuery, ...params) as { total: number };
    const total = countResult.total;

    sql += ' LIMIT ? OFFSET ?';
    const tasks = await db.all(sql, ...params, lim, off) as Record<string, unknown>[];

    return {
      // MUST be awaited. enrichTasks became async, and an unawaited promise assigned to an
      // object property is not a type error — the property is simply typed Promise<T[]>. The
      // object is then JSON-serialised, and JSON.stringify(promise) is `{}`, so the endpoint
      // returned `"tasks": {}` with no rows at all and no error anywhere.
      tasks: await enrichTasks(tasks),
      total,
      hasMore: off + lim < total,
      limit: lim,
      offset: off,
    };
  }

  const tasks = await db.all(sql, ...params) as Record<string, unknown>[];
  return enrichTasks(tasks);
}

export async function getTaskById(db: ReturnType<typeof getDb>, taskId: number): Promise<TaskRecord | null> {
  const task = await db.get(`${TASK_SELECT} WHERE t.id = ?`, taskId) as TaskRecord | undefined;
  if (!task) return null;
  return { ...await enrichTask(task), status_owners: await listTaskStatusOwners(db, taskId) };
}

/**
 * Paging for a task's notes, history and runs. A request without `limit` keeps the original
 * response, the full list as an array, for existing callers such as the MCP tools. With `limit`,
 * the newest `limit` rows before `before_id` come back as a page, so a task with a thousand rows
 * costs the same to open as one with ten.
 */
export interface TaskLogPageQuery {
  limit?: unknown;
  before_id?: unknown;
}

export interface TaskLogPage<T> {
  items: T[];
  total: number;
  has_more: boolean;
  /** Pass as before_id to fetch the next older page; null when there is none. */
  next_before_id: number | null;
}

export const TASK_LOG_PAGE_MAX_LIMIT = 200;

/**
 * History rows Agent HQ writes as run bookkeeping rather than as a change anyone made. A task that
 * has been dispatched many times has hundreds of them; exclude_internal hides them.
 */
export const INTERNAL_TASK_HISTORY_FIELDS = [
  'active_instance_id',
  'runtime_failed_instance_id',
  'runtime_failed_end_source',
  'runtime_failed_retry_backoff_seconds',
  'lifecycle_outcome_posted_at',
  'runtime_lifecycle_handoff',
];
export const INTERNAL_TASK_HISTORY_FIELD_PREFIXES = ['workflow_event_'];

function pageLimit(value: unknown): number | null {
  if (value === undefined || value === null || value === '') return null;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return null;
  return Math.min(Math.max(1, Math.trunc(parsed)), TASK_LOG_PAGE_MAX_LIMIT);
}

function pageCursor(value: unknown): number | null {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

function notFoundTask(): Error & { status?: number } {
  const error = new Error('Task not found') as Error & { status?: number };
  error.status = 404;
  return error;
}

/**
 * The newest `limit` rows of one task's log table before the cursor, newest first. Rows are paged
 * by id, which only grows, so a page boundary never skips or repeats a row.
 */
async function pageTaskLog(
  db: ReturnType<typeof getDb>,
  table: 'task_history' | 'task_notes',
  taskId: number,
  limit: number,
  beforeId: number | null,
  extraSql = '',
  extraParams: unknown[] = [],
): Promise<{ rows: Record<string, unknown>[]; total: number; hasMore: boolean }> {
  const total = Number(await db.value(
    `SELECT COUNT(*)::int FROM ${table} WHERE task_id = ?${extraSql}`, taskId, ...extraParams,
  ) ?? 0);
  const rows = await db.all(`
    SELECT * FROM ${table}
    WHERE task_id = ?${extraSql}${beforeId === null ? '' : ' AND id < ?'}
    ORDER BY id DESC
    LIMIT ?
  `, taskId, ...extraParams, ...(beforeId === null ? [] : [beforeId]), limit + 1);
  const hasMore = rows.length > limit;
  return { rows: hasMore ? rows.slice(0, limit) : rows, total, hasMore };
}

function nextCursor(rows: Record<string, unknown>[], hasMore: boolean): number | null {
  return hasMore && rows.length > 0 ? Number(rows[rows.length - 1].id) : null;
}

export async function listTaskHistory(db: ReturnType<typeof getDb>, taskId: number): Promise<Record<string, unknown>[]>;
export async function listTaskHistory(
  db: ReturnType<typeof getDb>,
  taskId: number,
  query: TaskLogPageQuery & { exclude_internal?: unknown; field?: unknown },
): Promise<Record<string, unknown>[] | TaskLogPage<Record<string, unknown>>>;
export async function listTaskHistory(
  db: ReturnType<typeof getDb>,
  taskId: number,
  query: TaskLogPageQuery & { exclude_internal?: unknown; field?: unknown } = {},
): Promise<Record<string, unknown>[] | TaskLogPage<Record<string, unknown>>> {
  const task = await db.get('SELECT id FROM tasks WHERE id = ?', taskId);
  if (!task) throw notFoundTask();
  const displayName = await taskActorDisplayNames(db, taskId);
  const shape = (row: Record<string, unknown>) => ({ ...row, changed_by_display_name: displayName(row.changed_by as string) });

  const limit = pageLimit(query.limit);
  if (limit === null) {
    const rows = await db.all(`
      SELECT * FROM task_history WHERE task_id = ? ORDER BY created_at DESC
    `, taskId);
    return rows.map(shape);
  }

  const filters: string[] = [];
  const params: unknown[] = [];
  const fields = String(query.field ?? '').split(',').map(field => field.trim()).filter(Boolean);
  if (fields.length > 0) {
    filters.push('field = ANY(?::text[])');
    params.push(fields);
  }
  if (query.exclude_internal === '1' || query.exclude_internal === 'true' || query.exclude_internal === true) {
    filters.push('NOT (field = ANY(?::text[]))');
    params.push(INTERNAL_TASK_HISTORY_FIELDS);
    for (const prefix of INTERNAL_TASK_HISTORY_FIELD_PREFIXES) {
      filters.push(`field NOT LIKE ?`);
      params.push(`${prefix.replace(/[\\%_]/g, char => `\\${char}`)}%`);
    }
  }
  const extraSql = filters.map(filter => ` AND ${filter}`).join('');
  const page = await pageTaskLog(db, 'task_history', taskId, limit, pageCursor(query.before_id), extraSql, params);
  return { items: page.rows.map(shape), total: page.total, has_more: page.hasMore, next_before_id: nextCursor(page.rows, page.hasMore) };
}

export async function listTaskNotes(db: ReturnType<typeof getDb>, taskId: number): Promise<Record<string, unknown>[]>;
export async function listTaskNotes(
  db: ReturnType<typeof getDb>,
  taskId: number,
  query: TaskLogPageQuery,
  showNames?: boolean,
): Promise<Record<string, unknown>[] | TaskLogPage<Record<string, unknown>>>;
export async function listTaskNotes(
  db: ReturnType<typeof getDb>,
  taskId: number,
  query: TaskLogPageQuery = {},
  showNames = true,
): Promise<Record<string, unknown>[] | TaskLogPage<Record<string, unknown>>> {
  const task = await db.get<{ tenant_id: number }>('SELECT tenant_id FROM tasks WHERE id = ?', taskId);
  if (!task) throw notFoundTask();
  const shape = (rows: Record<string, unknown>[]) => showNames ? withNoteAuthorNames(db, task.tenant_id, rows) : rows;

  const limit = pageLimit(query.limit);
  if (limit === null) {
    const rows = await db.all(`
      SELECT * FROM task_notes WHERE task_id = ? ORDER BY created_at ASC
    `, taskId);
    return shape(rows);
  }
  // A page is fetched newest first but returned oldest first, the order notes are read in, so
  // an older page goes in front of the one already shown.
  const page = await pageTaskLog(db, 'task_notes', taskId, limit, pageCursor(query.before_id));
  return {
    items: await shape(page.rows.slice().reverse()),
    total: page.total,
    has_more: page.hasMore,
    next_before_id: nextCursor(page.rows, page.hasMore),
  };
}

export async function listTaskAttachments(db: ReturnType<typeof getDb>, taskId: number) {
  const rows = await db.all('SELECT * FROM task_attachments WHERE task_id = ? ORDER BY created_at ASC', taskId);
  const displayName = await taskActorDisplayNames(db, taskId);
  return rows.map(row => ({ ...row, uploaded_by_display_name: displayName(row.uploaded_by) }));
}

/**
 * Run columns a task page shows. The lean listing leaves out the large per-run blobs (the
 * payload sent, the runtime response, the abort target and the changed-file list), which are
 * most of a run row's size and are read from the run itself, not from the task's run list.
 */
const LEAN_TASK_INSTANCE_COLUMNS = `
  ji.id, ji.agent_id, ji.task_id, ji.status, ji.session_key, ji.created_at, ji.dispatched_at,
  ji.started_at, ji.completed_at, ji.error, ji.run_stage, ji.last_heartbeat_at, ji.task_outcome,
  ji.token_input, ji.token_output, ji.token_total, ji.token_usage_status, ji.token_usage_reason, ji.token_cached_input,
  ji.effective_model, ji.effective_thinking_level,
  ji.effective_fast_mode, ji.run_id, ji.durable_run_id, ji.failure_stage, ji.worktree_path,
  ji.runtime_ended_at, ji.runtime_completed_at, ji.runtime_end_success, ji.runtime_end_error,
  ji.runtime_end_source, ji.lifecycle_handoff_status, ji.semantic_outcome_missing,
  ji.lifecycle_outcome_posted_at, ji.stop_requested_at, ji.abort_status,
  a.job_title as job_title, a.name as agent_name,
  ia.current_stage, ia.last_agent_heartbeat_at, ia.last_meaningful_output_at,
  ia.latest_commit_hash, ia.branch_name, ia.changed_files_count,
  ia.summary as artifact_summary, ia.blocker_reason, ia.outcome as artifact_outcome,
  ia.stale as run_is_stale, ia.stale_at
`;

export async function listTaskInstances(db: ReturnType<typeof getDb>, taskId: number): Promise<Record<string, unknown>[]>;
export async function listTaskInstances(
  db: ReturnType<typeof getDb>,
  taskId: number,
  query: TaskLogPageQuery & { lean?: unknown },
): Promise<Record<string, unknown>[] | TaskLogPage<Record<string, unknown>>>;
export async function listTaskInstances(
  db: ReturnType<typeof getDb>,
  taskId: number,
  query: TaskLogPageQuery & { lean?: unknown } = {},
): Promise<Record<string, unknown>[] | TaskLogPage<Record<string, unknown>>> {
  if (!Number.isFinite(taskId)) {
    const error = new Error('Invalid task id') as Error & { status?: number };
    error.status = 400;
    throw error;
  }

  const limit = pageLimit(query.limit);
  if (limit !== null) {
    const beforeId = pageCursor(query.before_id);
    const lean = query.lean === '1' || query.lean === 'true' || query.lean === true;
    const total = Number(await db.value('SELECT COUNT(*)::int FROM job_instances WHERE task_id = ?', taskId) ?? 0);
    const rows = await db.all(`
      SELECT ${lean ? LEAN_TASK_INSTANCE_COLUMNS : `ji.*, a.job_title as job_title, a.name as agent_name,
             ia.current_stage, ia.last_agent_heartbeat_at, ia.last_meaningful_output_at,
             ia.latest_commit_hash, ia.branch_name, ia.changed_files_json, ia.changed_files_count,
             ia.summary as artifact_summary, ia.blocker_reason, ia.outcome as artifact_outcome,
             ia.stale as run_is_stale, ia.stale_at`}
      FROM job_instances ji
      LEFT JOIN agents a ON a.id = ji.agent_id
      LEFT JOIN instance_artifacts ia ON ia.instance_id = ji.id
      WHERE ji.task_id = ?${beforeId === null ? '' : ' AND ji.id < ?'}
      ORDER BY ji.id DESC
      LIMIT ?
    `, taskId, ...(beforeId === null ? [] : [beforeId]), limit + 1);
    const hasMore = rows.length > limit;
    const items = hasMore ? rows.slice(0, limit) : rows;
    return { items, total, has_more: hasMore, next_before_id: nextCursor(items, hasMore) };
  }

  return await db.all(`
    SELECT ji.*, a.job_title as job_title, a.name as agent_name,
           ia.current_stage, ia.last_agent_heartbeat_at, ia.last_meaningful_output_at,
           ia.latest_commit_hash, ia.branch_name, ia.changed_files_json, ia.changed_files_count,
           ia.summary as artifact_summary, ia.blocker_reason, ia.outcome as artifact_outcome,
           ia.stale as run_is_stale, ia.stale_at,
           ji.task_outcome,
           ji.runtime_ended_at,
           ji.runtime_completed_at,
           ji.runtime_end_success,
           ji.runtime_end_error,
           ji.runtime_end_source,
           ji.lifecycle_handoff_status,
           ji.semantic_outcome_missing,
           ji.lifecycle_outcome_posted_at
    FROM job_instances ji
    LEFT JOIN agents a ON a.id = ji.agent_id
    LEFT JOIN instance_artifacts ia ON ia.instance_id = ji.id
    WHERE ji.task_id = ?
    ORDER BY ji.created_at DESC
    LIMIT 50
  `, taskId);
}
