import { z } from 'zod';
import type { Db } from '../../db/adapter/types';
import { fail } from '../people/accounts';
import { can, type Grant, type Scope } from '../people/policy';
import { withNoteAuthorNames } from '../tasks/actorDisplay';
import { requireEligiblePerson } from '../tasks/assignee';
import { createTaskNoteRecord } from '../tasks/writeModel';

const boundedText = (max: number) => z.string().trim().min(1).max(max).refine(s => !s.includes('\0'));
export const requestSchema = z.strictObject({
  kind: z.enum(['question', 'approval', 'handoff']),
  prompt: boundedText(2000),
  request_key: boundedText(120).optional(),
  recipient_id: z.int().positive().optional(),
});
export const replySchema = z.strictObject({
  action: z.enum(['answered', 'approved', 'changes_requested', 'declined', 'completed']),
  response: boundedText(4000).optional(),
});
export const filtersSchema = z.strictObject({
  status: z.enum(['pending', 'resolved']).optional(),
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
  requested_by: string;
  action: Reply['action'] | null;
  response: string | null;
  resolved_by: string | null;
};
type Task = Scope & { id: number };
export interface Viewer {
  tenantId: number;
  actor: string;
  owner: boolean;
  personId?: number;
  grants: Grant[];
  agent?: { projectId: number | null; trusted: boolean };
}

function mayResolve(viewer: Viewer, task: Scope, decision: Decision) {
  return !viewer.agent && (viewer.owner || (
    (!decision.recipient_id || decision.recipient_id === viewer.personId)
    && can(false, viewer.grants, 'tasks.edit', task)
  ));
}

// The authorization middleware verifies task-specific MCP grants. Recheck the
// tenant and current project here, including under the write lock.
async function taskContext(db: Db, viewer: Viewer, taskId: number, write: boolean) {
  const task = await db.get<Task>(`SELECT t.id,t.project_id,t.workflow_id
    FROM tasks t LEFT JOIN projects p ON p.id=t.project_id AND p.tenant_id=t.tenant_id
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

const columns = 'd.id,d.task_id,d.kind,d.prompt,d.recipient_id,d.requested_by,d.created_at,d.action,d.response,d.resolved_by,d.resolved_at';

export async function listDecisions(db: Db, viewer: Viewer, filter: z.infer<typeof filtersSchema>, taskId?: number) {
  if (taskId) await taskContext(db, viewer, taskId, false);
  else if (viewer.agent) fail(403, 'Agents may only read one task at a time');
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
  if (!filter.limit || !total) return { total: total ?? 0, decisions: [] };
  const page = await db.all<Decision & Scope>(`SELECT ${columns}, t.title AS task_title, t.status AS task_status,
    t.project_id,t.workflow_id,p.name AS project_name,w.name AS workflow_name,r.name AS recipient_name
    ${from} LEFT JOIN workflows w ON w.id=t.workflow_id AND w.tenant_id=d.tenant_id
    LEFT JOIN people r ON r.id=d.recipient_id AND r.tenant_id=d.tenant_id
    ${where} ORDER BY ${filter.status === 'resolved' ? 'd.resolved_at DESC,' : ''} d.id DESC LIMIT ? OFFSET ?`,
    ...params, filter.limit, filter.offset);
  const actors = new Set(page.flatMap(d => [d.requested_by, ...(d.resolved_by ? [d.resolved_by] : [])]));
  const display = await withNoteAuthorNames(db, viewer.tenantId, [...actors].map(author => ({ author })));
  const names = new Map(display.map(d => [d.author, d.author_display_name]));
  return {
    total,
    decisions: page.map(d => ({
      ...d,
      requester_name: names.get(d.requested_by),
      resolver_name: d.resolved_by ? names.get(d.resolved_by) : null,
      can_resolve: !d.action && mayResolve(viewer, d, d),
    })),
  };
}

// Serialize creation per task. A caller-supplied key guarantees a repeatable
// result even after resolution. Unkeyed retries coalesce only while pending.
export async function requestDecision(db: Db, viewer: Viewer, taskId: number, input: Input) {
  const task = await taskContext(db, viewer, taskId, true);
  const who = [viewer.tenantId, taskId, viewer.actor];
  const lookup = `SELECT ${columns} FROM task_decisions d WHERE d.tenant_id=? AND d.task_id=? AND d.requested_by=? AND `;
  const existing = input.request_key
    ? await db.get<Decision>(lookup + 'd.request_key=?', ...who, input.request_key)
    : await db.get<Decision>(lookup + `d.request_key IS NULL AND d.action IS NULL AND d.kind=? AND d.prompt=?
        AND d.recipient_id IS NOT DISTINCT FROM ?::bigint`, ...who, input.kind, input.prompt, input.recipient_id ?? null);
  if (existing) {
    if (existing.kind !== input.kind || existing.prompt !== input.prompt || existing.recipient_id !== (input.recipient_id ?? null))
      fail(409, 'This request key was already used for a different decision');
    return { created: false, decision: existing };
  }
  if (input.recipient_id) await requireEligiblePerson(db, input.recipient_id, viewer.tenantId, task.project_id, task.workflow_id);
  const decision = await db.get<Decision>(`INSERT INTO task_decisions AS d
    (tenant_id,task_id,requested_by,kind,prompt,request_key,recipient_id)
    VALUES (?,?,?,?,?,?,?) RETURNING ${columns}`, ...who, input.kind, input.prompt, input.request_key ?? null, input.recipient_id ?? null);
  if (!decision) fail(500, 'Could not create decision');
  const label = { approval: 'Approval requested', question: 'Question', handoff: 'Handoff requested' }[input.kind];
  await createTaskNoteRecord(db, taskId, viewer.actor, `${label} · Decision #${decision.id}\n${decision.prompt}`);
  return { created: true, decision };
}

const allowed: Record<Input['kind'], Reply['action'][]> = {
  approval: ['approved', 'changes_requested', 'declined'],
  question: ['answered'],
  handoff: ['completed', 'declined'],
};

// Decisions record human intent. They never satisfy workflow evidence gates,
// reassign tasks, release holds or trigger execution by themselves.
export async function resolveDecision(db: Db, viewer: Viewer, id: number, reply: Reply) {
  const current = await db.get<Decision & Scope>(`SELECT ${columns}, t.project_id,t.workflow_id
    FROM task_decisions d JOIN tasks t ON t.id=d.task_id AND t.tenant_id=d.tenant_id
    LEFT JOIN projects p ON p.id=t.project_id AND p.tenant_id=t.tenant_id
    WHERE d.id=? AND d.tenant_id=? AND p.archived_at IS NULL
      AND (t.project_id IS NULL OR p.id IS NOT NULL) FOR UPDATE OF t,d`, id, viewer.tenantId);
  if (!current) fail(404, 'Decision not found');
  if (!mayResolve(viewer, current, current)) fail(403, 'You cannot respond to this request');
  if (!allowed[current.kind].includes(reply.action)) fail(400, 'Invalid response for this request');
  if ((reply.action === 'answered' || reply.action === 'changes_requested') && !reply.response)
    fail(400, 'Please provide a response');
  if (current.action) {
    if (current.action === reply.action && current.response === (reply.response ?? null) && current.resolved_by === viewer.actor)
      return current;
    fail(409, 'This request has already been resolved');
  }
  const resolved = await db.get<Decision>(`UPDATE task_decisions AS d
    SET action=?,response=?,resolved_by=?,resolved_at=now()
    WHERE id=? AND tenant_id=? AND action IS NULL RETURNING ${columns}`,
    reply.action, reply.response ?? null, viewer.actor, id, viewer.tenantId);
  if (!resolved) fail(409, 'This request has already been resolved');
  const label = { answered: 'Answered', changes_requested: 'Changes requested', approved: 'Approved', completed: 'Handoff completed', declined: 'Declined' }[reply.action];
  await createTaskNoteRecord(db, current.task_id, viewer.actor, `${label} · Decision #${id}${reply.response ? '\n' + reply.response : ''}`);
  return resolved;
}
