import { apiFetch } from '@/lib/api/http';
export const call = <T>(path: string, method = 'GET', body?: unknown, signal?: AbortSignal) =>
  apiFetch<T>('/api/v1/people/' + path, {
    method, signal,
    cache: 'no-store',
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
export interface Scope {
  project_id: number | null;
  workflow_id: number | null;
}
export interface User {
  id: number;
  name: string;
  email: string | null;
  disabled: boolean;
  owner: boolean;
  tenant_operator: boolean;
  pending: boolean;
}
export interface Role {
  id: number;
  name: string;
  description: string;
  permissions: string[];
  revision: number;
}
export interface Grant extends Scope {
  id: number;
  person_id: number;
  role_id: number;
  role_name: string;
  permissions: string[];
  delegable: boolean;
}
export interface Directory {
  owner: boolean;
  manageOperators: boolean;
  manageRoles: boolean;
  managePeople: boolean;
  protectedAccounts: number[];
  invite: boolean;
  catalog: Record<string, string>;
  users: User[];
  roles: Role[];
  grants: Grant[];
  delegation: Grant[];
  projects: { id: number; name: string }[];
  workflows: { id: number; name: string; project_id: number }[];
}
export const input = 'rounded-md border border-slate-600 bg-slate-900 px-3 py-2 text-sm text-slate-100';
export const panel = 'rounded-xl border border-slate-700 bg-slate-800/50 p-4 space-y-3';
export const button =
  'rounded-md border border-slate-600 px-3 py-2 text-sm text-slate-100 hover:border-amber-400 disabled:opacity-40';
export function scopeName(d: Directory, s: Scope) {
  const w = d.workflows.find((w) => w.id === s.workflow_id);
  const p = d.projects.find((p) => p.id === (w?.project_id ?? s.project_id));
  return w ? (p?.name ?? 'Project') + ' / ' + w.name : (p?.name ?? 'Workspace');
}
export function includesScope(d: Directory, grant: Scope, s: Scope) {
  if (grant.workflow_id != null) return grant.workflow_id === s.workflow_id;
  return (
    grant.project_id == null ||
    grant.project_id === (s.project_id ?? d.workflows.find((w) => w.id === s.workflow_id)?.project_id)
  );
}
export function scopeValue(s: Scope) {
  return s.workflow_id ? 'w' + s.workflow_id : s.project_id ? 'p' + s.project_id : 'all';
}
export function parseScope(value: string): Scope {
  return {
    workflow_id: value[0] === 'w' ? Number(value.slice(1)) : null,
    project_id: value[0] === 'p' ? Number(value.slice(1)) : null,
  };
}
