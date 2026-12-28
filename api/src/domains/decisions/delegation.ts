import type { Db } from '../../db/adapter/types';
import { can, type Scope } from '../people/policy';
import { contextAccess } from './sharedContext';
import type { Viewer } from './model';

export type RequestTask = Scope & {
  id: number;
  title: string;
  description: string | null;
  status: string;
};

export function requestPermissions(viewer: Viewer, task: Scope) {
  const grant = (permission: 'tasks.note' | 'tasks.edit' | 'tasks.assign') =>
    can(viewer.owner, viewer.grants, permission, task);
  if (viewer.agent) {
    const delegate = !!viewer.agent.delegate;
    return { ask_agent: delegate, wait: delegate };
  }
  const assign = grant('tasks.note') && grant('tasks.assign');
  return { ask_agent: assign, wait: grant('tasks.note') && grant('tasks.edit') };
}

export async function requestOptions(db: Db, viewer: Viewer, task: RequestTask) {
  const permissions = requestPermissions(viewer, task);
  const agents = permissions.ask_agent && task.project_id ? await db.all<{ id: number; name: string; runtime_type: string }>(
    `SELECT a.id,a.name,a.runtime_type FROM agents a JOIN agent_project_memberships m
      ON a.id=m.agent_id AND a.tenant_id=m.tenant_id
      WHERE a.tenant_id=? AND m.project_id=? AND a.enabled=1 AND a.deleted_at IS NULL AND a.agent_kind='managed'
      ORDER BY a.name,a.id`, viewer.tenantId, task.project_id) : [];
  // Tasks created by the retired Work option still link back to their source.
  const origin = await db.get<{ task_id: number; id: number }>(`SELECT d.id,d.task_id FROM task_decisions d
    JOIN tasks source ON source.id=d.task_id AND source.tenant_id=d.tenant_id
    WHERE d.tenant_id=? AND d.linked_task_id=? AND source.project_id=? AND source.workflow_id=?`,
    viewer.tenantId, task.id, task.project_id, task.workflow_id);
  return { ...permissions, context_access: contextAccess(viewer, task), origin,
    agents: agents.filter(a => supportsQuestions(a.runtime_type)).map(a => ({ id: a.id, name: a.name, question: true })) };
}

export function supportsQuestions(runtime: string) {
  return runtime === 'codex' || runtime === 'claude-code';
}

export function taskExcerpt(task: Pick<RequestTask, 'id'|'title'|'description'|'status'>) {
  return { task: task.id, title: task.title.slice(0, 500), status: task.status, description: task.description?.slice(0, 4000) };
}
