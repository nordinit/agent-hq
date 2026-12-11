import type { Db } from '../../db/adapter/types';
import { fail, type Person } from './accounts';

export const permissions = {
  'work.read': 'View workflows and tasks',
  'tasks.create': 'Create tasks',
  'tasks.edit': 'Edit task details',
  'tasks.note': 'Add task notes',
  'tasks.assign': 'Assign tasks to people or agents',
  'workflow.status': 'Pause and resume workflows',
  'files.read': 'List and download files',
  'files.upload': 'Upload files',
  'files.delete': 'Delete files',
  'runs.read': 'View run history',
  'contracts.read': 'View agent contracts',
  'contracts.edit': 'Create, edit and delete agent contracts',
  'people.manage': 'Rename, enable, disable and delete ordinary accounts',
  'people.invite': 'Invite workspace members',
  'roles.manage': 'Manage workspace role definitions',
} as const;
export type Permission = keyof typeof permissions;
export const adminPermissions: Permission[] = ['people.invite', 'people.manage', 'roles.manage'];
export function checkedPermissions(input: unknown): Permission[] {
  if (!Array.isArray(input) || input.some((k) => typeof k !== 'string' || !Object.hasOwn(permissions, k)))
    fail(400, 'Unknown permission');
  const keys = new Set<Permission>(input);
  if ([...keys].some((k) => !adminPermissions.includes(k))) keys.add('work.read');
  if (keys.has('files.upload') || keys.has('files.delete')) keys.add('files.read');
  if (keys.has('contracts.edit')) keys.add('contracts.read');
  return [...keys].sort();
}
export interface Scope {
  project_id: number | null;
  workflow_id: number | null;
}
export interface Grant extends Scope {
  id: number;
  person_id: number;
  role_id: number;
  delegable: boolean;
  permissions: Permission[];
  role_name: string;
}
export const grantsQuery = `SELECT g.*,r.name AS role_name,r.permissions FROM person_role_assignments g
  JOIN person_roles r ON r.id=g.role_id AND r.tenant_id=g.tenant_id`;
export function covers(grant: Scope, target: Scope) {
  if (grant.workflow_id !== null) return grant.workflow_id === target.workflow_id;
  return grant.project_id === null || grant.project_id === target.project_id;
}
export function can(owner: boolean, grants: Grant[], action: Permission, scope: Scope) {
  return owner || grants.some((g) => covers(g, scope) && g.permissions.includes(action));
}
export const workspace: Scope = { project_id: null, workflow_id: null };
export async function actorGrants(db: Db, person?: Person) {
  return person
    ? db.all<Grant>(grantsQuery + ' WHERE g.person_id=? AND g.tenant_id=?', person.id, person.tenant_id)
    : [];
}
export async function audit(
  db: Db,
  tenant: number,
  person: Person | undefined,
  action: string,
  detail: unknown,
  agentActor?: string,
) {
  await db.run(
    'INSERT INTO people_audit(tenant_id,actor,action,detail) VALUES(?,?,?,?::jsonb)',
    tenant,
    person ? 'user:' + person.id : (agentActor ?? 'operator'),
    action,
    JSON.stringify(detail),
  );
}
