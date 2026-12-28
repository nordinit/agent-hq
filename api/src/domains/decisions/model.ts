import { createRequestedWork, requestOptions, requestPermissions, supportsQuestions, type RequestTask } from './delegation';
import { isDeepStrictEqual } from 'node:util';
import { contextOptionsSchema, type ContextOptions } from './contextOptions';
import { missingWorkspace, questionDirectory, requireQuestionProfile, type QuestionWorkspace } from './questionLaunch';
import { sharedContext } from './sharedContext';
import { z } from 'zod';
import type { Db } from '../../db/adapter/types';
import { fail } from '../people/accounts';
import { can, type Grant, type Scope } from '../people/policy';
import { withNoteAuthorNames } from '../tasks/actorDisplay';
import { requireEligiblePerson } from '../tasks/assignee';
import { createTaskNoteRecord } from '../tasks/writeModel';

const defaultContext = contextOptionsSchema.parse({});
const boundedText = (max: number) => z.string().trim().min(1).max(max).refine(s => !s.includes('\0'));
export const requestSchema = z.strictObject({
  kind: z.enum(['question', 'approval', 'handoff', 'work']),
  prompt: boundedText(2000),
  request_key: boundedText(120).optional(),
  recipient_id: z.int().positive().optional(),
  recipient_agent_id: z.int().positive().optional(),
  blocking: z.boolean().default(false),
  include_context: z.boolean().default(false),
  context_options: contextOptionsSchema.optional(),
  context_digest: z.string().regex(/^[a-f0-9]{64}$/).optional(),
});
export const replySchema = z.strictObject({
  action: z.enum(['answered', 'approved', 'changes_requested', 'declined', 'completed', 'cancelled']),
  response: boundedText(4000).optional(),
});
export const filtersSchema = z.strictObject({
  status: z.enum(['pending', 'resolved']).optional(),
  include_options: z.literal('1').optional(),
  recipient: z.literal('me').optional(),
  limit: z.coerce.number().int().min(0).max(100).default(30),
  offset: z.coerce.number().int().min(0).default(0),
});
type Input = z.infer<typeof requestSchema>;
type Reply = z.infer<typeof replySchema>;
type Decision = {
  id: number;
  task_id: number;
  kind: Input['kind'];
  prompt: string;
  recipient_id: number | null;
  recipient_agent_id: number | null;
  linked_task_id: number | null;
  responding_instance_id: number | null;
  blocking: boolean;
  include_context: boolean;
  context_options: ContextOptions | null;
  delivery_error: string | null;
  requested_by: string;
  action: Reply['action'] | null;
  response: string | null;
  resolved_by: string | null;
};
type Task = RequestTask;
export interface Viewer {
  tenantId: number;
  actor: string;
  owner: boolean;
  personId?: number;
  grants: Grant[];
  agent?: { projectId: number | null; trusted: boolean; delegate?: boolean; create?: boolean };
}

function mayResolve(viewer: Viewer, task: Scope, decision: Decision) {
  return !viewer.agent && !decision.recipient_agent_id && decision.kind !== 'work' && (viewer.owner || (
    (!decision.recipient_id || decision.recipient_id === viewer.personId)
    && can(false, viewer.grants, 'tasks.edit', task)
  ));
}

function mayCancel(viewer: Viewer, task: Scope, d: Decision) {
  return !viewer.agent && (d.kind === 'work' || d.kind === 'question') &&
    (viewer.owner || (d.requested_by === viewer.actor && can(false, viewer.grants, 'tasks.note', task)) ||
      ((!d.recipient_id || d.recipient_id === viewer.personId) && can(false, viewer.grants, 'tasks.edit', task)));
}

// The authorization middleware verifies task-specific MCP grants. Recheck the
// tenant and current project here, including under the write lock.
async function taskContext(db: Db, viewer: Viewer, taskId: number, write: boolean) {
  const task = await db.get<Task>(`SELECT t.id,t.project_id,t.workflow_id,t.title,t.description,t.status,t.task_type,w.workflow_type
    FROM tasks t LEFT JOIN workflows w ON w.id=t.workflow_id AND w.tenant_id=t.tenant_id LEFT JOIN projects p ON p.id=t.project_id AND p.tenant_id=t.tenant_id
    WHERE t.id=? AND t.tenant_id=? AND p.archived_at IS NULL
      AND (t.project_id IS NULL OR p.id IS NOT NULL) ${write ? 'FOR UPDATE OF t' : ''}`,
    taskId, viewer.tenantId);
  if (!task) fail(404, 'Task not found');
  if (viewer.agent) {
    if (!viewer.agent.trusted && (!viewer.agent.projectId || viewer.agent.projectId !== task.project_id))
      fail(403, 'Task outside the assigned project');
  } else if (!can(viewer.owner, viewer.grants, write ? 'tasks.note' : 'work.read', task)) {
    fail(403, 'Task outside your permissions');
  }
  return task;
}

export async function previewContext(db: Db, viewer: Viewer, taskId: number, input: unknown) {
  const options = contextOptionsSchema.parse(input);
  const task = await taskContext(db, viewer, taskId, false);
  if (viewer.agent || !requestPermissions(viewer, task).ask_agent) fail(403, 'You cannot delegate this task');
  const { context, bytes, digest } = await sharedContext(db, viewer, task, options);
  return { context, bytes, digest };
}

const columns = 'd.context_options,d.recipient_agent_id,d.linked_task_id,d.responding_instance_id,d.blocking,d.include_context,d.delivery_error,d.id,d.task_id,d.kind,d.prompt,d.recipient_id,d.requested_by,d.created_at,d.action,d.response,d.resolved_by,d.resolved_at';

export async function listDecisions(db: Db, viewer: Viewer, filter: z.infer<typeof filtersSchema>, taskId?: number) {
  const task = taskId ? await taskContext(db, viewer, taskId, false) : null;
  if (!task && viewer.agent) fail(403, 'Agents may only read one task at a time');
  const conditions = ['d.tenant_id=?', 'p.archived_at IS NULL', '(t.project_id IS NULL OR p.id IS NOT NULL)'];
  const params: unknown[] = [viewer.tenantId];
  if (taskId) {
    conditions.push('d.task_id=?');
    params.push(taskId);
  }
  if (filter.recipient === 'me') {
    if (!viewer.personId) fail(400, 'This filter requires a personal account');
    conditions.push('d.recipient_id=?');
    params.push(viewer.personId);
  }
  if (filter.status) conditions.push(filter.status === 'pending' ? 'd.action IS NULL' : 'd.action IS NOT NULL');
  if (viewer.agent && !viewer.agent.trusted) {
    conditions.push('t.project_id=?');
    params.push(viewer.agent.projectId);
  } else if (!viewer.owner && !viewer.agent) {
    conditions.push(`EXISTS (SELECT 1 FROM person_role_assignments g
      JOIN person_roles r ON r.id=g.role_id AND r.tenant_id=g.tenant_id
      WHERE g.person_id=? AND g.tenant_id=t.tenant_id AND 'work.read'=ANY(r.permissions)
        AND (g.project_id IS NULL OR g.project_id=t.project_id)
        AND (g.workflow_id IS NULL OR g.workflow_id=t.workflow_id))`);
    params.push(viewer.personId);
  }
  const from = ` FROM task_decisions d JOIN tasks t ON t.id=d.task_id AND t.tenant_id=d.tenant_id
    LEFT JOIN projects p ON p.id=t.project_id AND p.tenant_id=t.tenant_id`;
  const where = ' WHERE ' + conditions.join(' AND ');
  const total = await db.value<number>('SELECT count(*)' + from + where, ...params);
  const options = filter.include_options && task && !viewer.agent
    ? { request_options: await requestOptions(db, viewer, task) } : {};
  if (!filter.limit || !total) return { total: total ?? 0, decisions: [], ...options };
  const page = await db.all<Decision & Scope>(`SELECT ${columns}, t.title AS task_title, t.status AS task_status,
    t.project_id,t.workflow_id,p.name AS project_name,w.name AS workflow_name,coalesce(r.name,a.name) AS recipient_name,
    child.status AS linked_status, j.status AS run_status
    ${from}
    LEFT JOIN agents a ON a.id=d.recipient_agent_id AND a.tenant_id=d.tenant_id
    LEFT JOIN tasks child ON child.id=d.linked_task_id AND child.tenant_id=t.tenant_id AND child.workflow_id=t.workflow_id AND child.project_id=t.project_id
    LEFT JOIN job_instances j ON j.id=d.responding_instance_id AND j.tenant_id=d.tenant_id AND j.agent_id=d.recipient_agent_id
    LEFT JOIN workflows w ON w.id=t.workflow_id AND w.tenant_id=d.tenant_id
    LEFT JOIN people r ON r.id=d.recipient_id AND r.tenant_id=d.tenant_id
    ${where} ORDER BY ${filter.status === 'resolved' ? 'd.resolved_at DESC,' : ''} d.id DESC LIMIT ? OFFSET ?`,
    ...params, filter.limit, filter.offset);
  const actors = new Set(page.flatMap(d => [d.requested_by, ...(d.resolved_by ? [d.resolved_by] : [])]));
  const display = await withNoteAuthorNames(db, viewer.tenantId, [...actors].map(author => ({ author })));
  const names = new Map(display.map(d => [d.author, d.author_display_name]));
  return {
    total,
    ...options,
    decisions: page.map(d => ({
      ...d,
      requester_name: names.get(d.requested_by),
      resolver_name: d.resolved_by ? names.get(d.resolved_by) : null,
      can_cancel: !d.action && mayCancel(viewer, d, d),
      can_resolve: !d.action && mayResolve(viewer, d, d),
    })),
  };
}

// Serialize creation per task. A caller-supplied key guarantees a repeatable
// result even after resolution. Unkeyed retries coalesce only while pending.
export async function requestDecision(db: Db, viewer: Viewer, taskId: number, input: Input) {
  const task = await taskContext(db, viewer, taskId, true);
  const permissions = requestPermissions(viewer, task);
  if (input.recipient_agent_id && input.recipient_id) fail(400, 'Choose one recipient');
  if (input.kind === 'work' && !input.recipient_agent_id && !input.recipient_id) fail(400, 'Work requires a recipient');
  if (input.kind === 'approval' || input.kind === 'handoff') {
    if (input.recipient_agent_id || input.blocking || input.include_context)
      fail(400, 'Approvals and legacy handoffs are human requests only');
  }
  if (input.include_context && !input.recipient_agent_id && input.kind !== 'work') fail(400, 'Context requires an agent or linked task');
  if ((input.kind === 'work' && !permissions.work) || (input.recipient_agent_id && !permissions.ask_agent)
      || (input.blocking && !permissions.wait)) fail(403, 'You cannot delegate or hold this task');
  if (!input.include_context && (input.context_options || input.context_digest)) fail(400, 'Enable task context to choose what to share');
  const options = input.include_context ? input.context_options ?? defaultContext : null;
  const selection = options && JSON.stringify(options);
  // A NULL selection on an older request means the original title, description and status.
  const sameOptions = '(d.context_options IS NOT DISTINCT FROM ?::jsonb OR (d.context_options IS NULL AND ?))';
  const legacySelection = isDeepStrictEqual(options, defaultContext);
  const who = [viewer.tenantId, taskId, viewer.actor];
  const lookup = `SELECT ${columns} FROM task_decisions d WHERE d.tenant_id=? AND d.task_id=? AND d.requested_by=? AND `;
  const existing = input.request_key
    ? await db.get<Decision>(lookup + 'd.request_key=?', ...who, input.request_key)
    : await db.get<Decision>(lookup + `d.request_key IS NULL AND d.action IS NULL AND d.kind=? AND d.prompt=?
        AND d.recipient_id IS NOT DISTINCT FROM ?::bigint AND d.recipient_agent_id IS NOT DISTINCT FROM ?::bigint
        AND d.blocking=? AND d.include_context=? AND ${sameOptions}`, ...who, input.kind, input.prompt, input.recipient_id ?? null,
        input.recipient_agent_id ?? null, input.blocking, input.include_context, selection, legacySelection);
  if (existing) {
    const prior = existing.include_context ? existing.context_options ?? defaultContext : null;
    if (existing.kind !== input.kind || existing.prompt !== input.prompt || existing.recipient_id !== (input.recipient_id ?? null)
        || existing.recipient_agent_id !== (input.recipient_agent_id ?? null) || existing.blocking !== input.blocking
        || !isDeepStrictEqual(prior, options))
      fail(409, 'This request key was already used for a different decision');
    return { created: false, decision: existing };
  }
  if (input.recipient_agent_id) {
    const agent = await db.get<QuestionWorkspace & { runtime_type: string }>(`SELECT a.runtime_type,a.workspace_path,a.runtime_config
      FROM agents a JOIN agent_project_memberships m
      ON a.id=m.agent_id AND m.tenant_id=a.tenant_id WHERE a.id=? AND a.tenant_id=? AND m.project_id=?
      AND a.enabled=1 AND a.deleted_at IS NULL AND a.agent_kind='managed'`, input.recipient_agent_id, viewer.tenantId, task.project_id);
    if (!agent) fail(400, 'Choose an eligible project agent');
    if (input.kind === 'question') {
      if (!supportsQuestions(agent.runtime_type)) fail(400, 'Direct questions require an agent with a supported final answer runtime');
      if (!task.workflow_id) fail(400, 'Agent questions require a workflow');
      // Reject known setup failures before writing a request, a hold or a run.
      // Delivery rechecks both profiles because grants may change while queued.
      await requireQuestionProfile(db, input.recipient_agent_id, 'workflow_setup', task.workflow_id);
      await requireQuestionProfile(db, input.recipient_agent_id, 'agent_runtime', input.recipient_agent_id);
      if (!questionDirectory(agent)) fail(422, missingWorkspace);
    }
  }
  if (input.recipient_id) await requireEligiblePerson(db, input.recipient_id, viewer.tenantId, task.project_id, task.workflow_id);
  const shared = options ? await sharedContext(db, viewer, task, options) : null;
  if (input.context_digest && input.context_digest !== shared?.digest)
    fail(409, 'The task context changed. Review the updated preview before sending.');
  const decision = await db.get<Decision>(`INSERT INTO task_decisions AS d
    (tenant_id,task_id,requested_by,kind,prompt,request_key,recipient_id,recipient_agent_id,blocking,include_context,context_options,context_snapshot)
    VALUES (?,?,?,?,?,?,?,?,?,?,?::jsonb,?) RETURNING ${columns}`, ...who, input.kind, input.prompt, input.request_key ?? null, input.recipient_id ?? null,
    input.recipient_agent_id ?? null, input.blocking, input.include_context, selection,
    input.kind === 'question' ? shared?.snapshot ?? null : null);
  if (!decision) fail(500, 'Could not create decision');
  if (decision.kind === 'work') decision.linked_task_id = await createRequestedWork(db, viewer, task, decision, shared?.snapshot);
  const label = { work: 'Work requested · Task #' + decision.linked_task_id, approval: 'Approval requested', question: 'Question', handoff: 'Handoff requested' }[input.kind];
  await createTaskNoteRecord(db, taskId, viewer.actor, `${label} · Request #${decision.id}\n${decision.prompt}`);
  return { created: true, decision };
}

const allowed: Record<Input['kind'], Reply['action'][]> = {
  approval: ['approved', 'changes_requested', 'declined'],
  question: ['answered'],
  handoff: ['completed', 'declined'],
  work: [],
};

// Approval never grants authority or satisfies workflow evidence. Work and
// agent replies can only be completed by the linked task/run reconciler.
export async function resolveDecision(db: Db, viewer: Viewer, id: number, reply: Reply) {
  const current = await db.get<Decision & Scope>(`SELECT ${columns}, t.project_id,t.workflow_id
    FROM task_decisions d JOIN tasks t ON t.id=d.task_id AND t.tenant_id=d.tenant_id
    LEFT JOIN projects p ON p.id=t.project_id AND p.tenant_id=t.tenant_id
    WHERE d.id=? AND d.tenant_id=? AND p.archived_at IS NULL
      AND (t.project_id IS NULL OR p.id IS NOT NULL) FOR UPDATE OF t,d`, id, viewer.tenantId);
  if (!current) fail(404, 'Decision not found');
  const cancel = reply.action === 'cancelled';
  if (!(cancel ? mayCancel(viewer, current, current) : mayResolve(viewer, current, current))) fail(403, 'You cannot respond to this request');
  if (!cancel && !allowed[current.kind].includes(reply.action)) fail(400, 'Invalid response for this request');
  if ((reply.action === 'answered' || reply.action === 'changes_requested') && !reply.response)
    fail(400, 'Please provide a response');
  if (current.action) {
    if (current.action === reply.action && current.response === (reply.response ?? null) && current.resolved_by === viewer.actor)
      return current;
    fail(409, 'This request has already been resolved');
  }
  const resolved = await db.get<Decision>(`UPDATE task_decisions AS d
    SET action=?,response=?,resolved_by=?,resolved_at=now(),answer_draft=NULL,context_snapshot=NULL
    WHERE id=? AND tenant_id=? AND action IS NULL RETURNING ${columns}`,
    reply.action, reply.response ?? null, viewer.actor, id, viewer.tenantId);
  if (!resolved) fail(409, 'This request has already been resolved');
  const label = { cancelled: 'Request cancelled', answered: 'Answered', changes_requested: 'Changes requested', approved: 'Approved', completed: 'Handoff completed', declined: 'Declined' }[reply.action];
  await createTaskNoteRecord(db, current.task_id, viewer.actor, `${label} · Request #${id}${reply.response ? '\n' + reply.response : ''}`);
  return resolved;
}
