import type { Db } from '../../db/adapter/types';
import { getMatchingAssignmentRules } from '../../services/dispatch/routing/assignmentRules';
import { fail } from '../people/accounts';
import { can, type Scope } from '../people/policy';
import { listWorkflowTaskStatuses } from '../routing/policy/statuses';
import { assignTask } from '../tasks/assignee';
import { createTaskRecord, createTaskNoteRecord } from '../tasks/writeModel';
import { contextAccess } from './sharedContext';
import type { Viewer } from './model';

export type RequestTask = Scope & {
  id: number;
  title: string;
  description: string | null;
  status: string;
  workflow_type: string | null;
  task_type: string | null;
};

export function requestPermissions(viewer: Viewer, task: Scope) {
  const grant = (permission: 'tasks.note' | 'tasks.edit' | 'tasks.create' | 'tasks.assign') =>
    can(viewer.owner, viewer.grants, permission, task);
  if (viewer.agent) {
    const delegate = !!viewer.agent.delegate;
    return { ask_agent: delegate, work: delegate && !!viewer.agent.create, wait: delegate };
  }
  const assign = grant('tasks.note') && grant('tasks.assign');
  return { ask_agent: assign, work: assign && grant('tasks.create'), wait: grant('tasks.note') && grant('tasks.edit') };
}

export async function workEntry(db: Db, task: RequestTask, tenant: number) {
  const statuses = await listWorkflowTaskStatuses(db, task.workflow_id);
  const entry = statuses.find(s => s.is_default_entry && !s.terminal) ?? statuses.find(s => !s.terminal);
  if (!entry) return null;
  const rules = await getMatchingAssignmentRules(db, {
    tenant_id: tenant, project_id: task.project_id, workflow_id: task.workflow_id,
    workflow_type: task.workflow_type, status: entry.name, task_type: task.task_type,
  });
  return { status: entry.name, agent_ids: [...new Set(rules.map(rule => Number(rule.agent_id)))] };
}

export async function requestOptions(db: Db, viewer: Viewer, task: RequestTask) {
  const permissions = requestPermissions(viewer, task);
  const agents = permissions.ask_agent && task.project_id ? await db.all<{ id: number; name: string; runtime_type: string }>(
    `SELECT a.id,a.name,a.runtime_type FROM agents a JOIN agent_project_memberships m
      ON a.id=m.agent_id AND a.tenant_id=m.tenant_id
      WHERE a.tenant_id=? AND m.project_id=? AND a.enabled=1 AND a.deleted_at IS NULL AND a.agent_kind='managed'
      ORDER BY a.name,a.id`, viewer.tenantId, task.project_id) : [];
  const entry = permissions.work && task.project_id ? await workEntry(db, task, viewer.tenantId) : null;
  const origin = await db.get<{ task_id: number; id: number }>(`SELECT d.id,d.task_id FROM task_decisions d
    JOIN tasks source ON source.id=d.task_id AND source.tenant_id=d.tenant_id
    WHERE d.tenant_id=? AND d.linked_task_id=? AND source.project_id=? AND source.workflow_id=?`,
    viewer.tenantId, task.id, task.project_id, task.workflow_id);
  return { ...permissions, context_access: contextAccess(viewer, task), origin, entry_status: entry?.status ?? null,
    agents: agents.map(a => ({ id: a.id, name: a.name, question: supportsQuestions(a.runtime_type),
      work: entry?.agent_ids.includes(a.id) ?? false })) };
}

export function supportsQuestions(runtime: string) {
  return runtime === 'codex' || runtime === 'claude-code';
}

export function taskExcerpt(task: Pick<RequestTask, 'id'|'title'|'description'|'status'>) {
  return { task: task.id, title: task.title.slice(0, 500), status: task.status, description: task.description?.slice(0, 4000) };
}

export async function createRequestedWork(db: Db, viewer: Viewer, task: RequestTask, request: {
  id: number; prompt: string; recipient_id: number | null; recipient_agent_id: number | null;
}, snapshot?: string) {
  if (!task.project_id || !task.workflow_id) fail(400, 'Work requires a project and workflow');
  const entry = await workEntry(db, task, viewer.tenantId);
  if (!entry) fail(400, 'Configure an entry status for this workflow before requesting work');
  if (request.recipient_agent_id && !entry.agent_ids.includes(request.recipient_agent_id))
    fail(400, 'Choose an agent assigned to the first step of this workflow');
  const created = await createTaskRecord(db, {
    tenant_id: viewer.tenantId, workflow_id: task.workflow_id, project_id: task.project_id,
    status: entry.status, task_type: task.task_type, title: request.prompt.split('\n')[0].slice(0, 180),
    description: request.prompt + (snapshot ? '\n\nSource task context (reference only)\n' + snapshot : ''),
  }, viewer.actor);
  const id = Number(created.id);
  await assignTask(db, id, viewer.tenantId, task.project_id, task.workflow_id,
    request.recipient_id ? 'person:' + request.recipient_id : 'agent:' + request.recipient_agent_id, viewer.actor);
  await db.run('UPDATE task_decisions SET linked_task_id=?,entry_status=? WHERE id=? AND tenant_id=?',
    id, entry.status, request.id, viewer.tenantId);
  await createTaskNoteRecord(db, id, viewer.actor, `Requested from task #${task.id} · Request #${request.id}`);
  return id;
}
