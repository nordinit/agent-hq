import { writeTaskHistory } from './history';
import type { Db } from '../../db/adapter/types';
import { fail } from '../people/accounts';

/** Scope identifiers here come from resolved task/workflow rows. */
export async function eligiblePeople(
  db: Db,
  tenant: number,
  project: number | null,
  workflow: number | null,
) {
  return db.all<{ id: number; name: string }>(
    `SELECT p.id,p.name FROM people p
    WHERE p.tenant_id=? AND access.person_can_work_task(p.id,p.tenant_id,?,?)
    ORDER BY p.name,p.id`,
    tenant,
    project,
    workflow,
  );
}
export async function releaseIneligibleAssignments(db: Db, projectId?: number) {
  await db.withTransaction(async (tx) => {
    const held = await tx.all<{ id: number; assigned_person_id: number }>(
      `SELECT id,assigned_person_id FROM tasks
      WHERE assigned_person_id IS NOT NULL AND (?::bigint IS NULL OR project_id=?)
        AND NOT access.person_can_work_task(assigned_person_id, tenant_id, project_id, workflow_id)
      ORDER BY id FOR UPDATE SKIP LOCKED`,
      projectId ?? null,
      projectId ?? null,
    );
    for (const row of held) {
      await tx.run('UPDATE tasks SET assigned_person_id=NULL,updated_at=now() WHERE id=?', row.id);
      await writeTaskHistory(
        tx,
        row.id,
        'dispatcher',
        'assigned_person_id',
        String(row.assigned_person_id),
        null,
      );
    }
  });
}
export async function canReceiveTask(
  db: Db,
  id: number,
  tenant: number | null,
  project: number | null,
  workflow: number | null,
) {
  return await db.value<boolean>(
    'SELECT access.person_can_work_task(?, ?, ?, ?)',
    id,
    tenant,
    project,
    workflow,
  );
}

export async function requireEligiblePerson(
  db: Db,
  id: unknown,
  tenant: number | null,
  project: number | null,
  workflow: number | null,
) {
  if (
    !tenant ||
    !Number.isSafeInteger(Number(id)) ||
    Number(id) <= 0 ||
    !(await canReceiveTask(db, Number(id), tenant, project, workflow))
  )
    fail(400, 'Choose a person with permission to edit tasks in this scope');
  return Number(id);
}
export function filterAssignee(value: unknown, conditions: string[], params: unknown[], person?: number) {
  if (!value || value === 'all') return;
  if (value === 'me') {
    conditions.push(person ? 't.assigned_person_id=?' : 'FALSE');
    if (person) params.push(person);
    return;
  }
  if (value === 'unassigned') {
    conditions.push('t.assigned_person_id IS NULL AND t.assigned_agent_id IS NULL');
    return;
  }
  const match = /^(person|agent):([1-9]\d*)$/.exec(String(value));
  if (!match || !Number.isSafeInteger(Number(match[2]))) fail(400, 'Invalid assignee filter');
  conditions.push(match[1] === 'person' ? 't.assigned_person_id=?' : 't.assigned_agent_id=?');
  params.push(Number(match[2]));
}

/** Call in the same transaction as the actor's scoped permission check. */
export async function assignTask(
  db: Db,
  taskId: number,
  tenant: number,
  project: number | null,
  workflow: number | null,
  assignee: unknown,
  actor: string,
) {
  const task = await db.get<{
    assigned_person_id: number | null;
    assigned_agent_id: number | null;
    active_instance_id: number | null;
  }>(
    `SELECT assigned_person_id,assigned_agent_id,active_instance_id FROM tasks
    WHERE id=? AND tenant_id=? AND project_id IS NOT DISTINCT FROM ?::bigint AND workflow_id IS NOT DISTINCT FROM ?::bigint FOR UPDATE`,
    taskId,
    tenant,
    project,
    workflow,
  );
  if (!task) fail(404, 'Task not found');
  if (
    task.active_instance_id != null ||
    (await db.get(
      "SELECT 1 FROM job_instances WHERE task_id=? AND status IN ('running','queued','dispatched') LIMIT 1",
      taskId,
    ))
  )
    fail(409, 'Finish the active run before changing the assignee');
  let person: number | null = null,
    agent: number | null = null;
  if (assignee !== 'unassigned') {
    const match = /^(person|agent):([1-9]\d*)$/.exec(String(assignee));
    if (!match || !Number.isSafeInteger(Number(match[2]))) fail(400, 'Choose one assignee');
    if (match[1] === 'person') person = await requireEligiblePerson(db, match[2], tenant, project, workflow);
    else {
      agent = Number(match[2]);
      if (
        !(await db.get(
          `SELECT 1 FROM agents a JOIN agent_project_memberships m ON m.agent_id=a.id AND m.tenant_id=a.tenant_id
        WHERE a.id=? AND a.tenant_id=? AND m.project_id=? AND a.enabled=1 AND a.deleted_at IS NULL AND a.agent_kind='managed'`,
          agent,
          tenant,
          project,
        ))
      )
        fail(400, 'Choose an eligible project agent');
    }
  }
  await db.run(
    'UPDATE tasks SET assigned_person_id=?,assigned_agent_id=?,updated_at=now() WHERE id=?',
    person,
    agent,
    taskId,
  );
  await writeTaskHistory(
    db,
    taskId,
    actor,
    'assignee',
    task.assigned_person_id
      ? 'person:' + task.assigned_person_id
      : task.assigned_agent_id
        ? 'agent:' + task.assigned_agent_id
        : null,
    String(assignee),
  );
}
