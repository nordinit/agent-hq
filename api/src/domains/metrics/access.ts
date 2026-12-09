import type { Request } from 'express';
import { z } from 'zod';
import type { Db } from '../../db/adapter/types';
import { resolveTenantIdFromRequest } from '../../lib/tenantContext';
declare global { namespace Express { interface Request { projectObservationAll?: boolean } } }

export class MetricsError extends Error {
  constructor(public code: string, message: string, public status = 400, public details?: unknown) { super(message); }
}
export const scopeSchema = z.object({
  project_id: z.number().int().positive().optional(),
  workflow_id: z.number().int().positive().optional(),
  workflow_type: z.string().trim().min(1).max(128).optional(),
  task_type: z.string().trim().min(1).max(128).optional(),
  include_archived: z.boolean().optional(),
}).strict();
export type MetricsScope = z.infer<typeof scopeSchema>;
export interface MetricsAccess { tenantId: number; projectId: number | null; actor: string }
export async function metricsAccess(db: Db, req: Request): Promise<MetricsAccess> {
  const tenantId = await resolveTenantIdFromRequest(db, req);
  if (req.person) return {tenantId, projectId:null, actor:'user:' + req.person.id};
  if(req.projectObservationAll && req.method==='GET') return {tenantId,projectId:null,actor:req.mcpIdentity!.auditActor};
  if (req.metricsProjectId != null) return {tenantId,projectId:req.metricsProjectId,actor:req.mcpIdentity?.auditActor??'local_operator'};
  if (!req.mcpIdentity) return { tenantId, projectId: null, actor: 'local_operator' };
  if (req.mcpIdentity.keyRole !== 'scoped') return { tenantId, projectId: null, actor: req.mcpIdentity.auditActor };
  const agent = await db.get<{ project_id: number | null }>('SELECT project_id FROM agents WHERE id = ? AND tenant_id = ?', req.mcpIdentity.agentId, tenantId);
  if (!agent?.project_id) throw new MetricsError('forbidden', 'Metrics require an assigned project for this credential.', 403);
  return { tenantId, projectId: Number(agent.project_id), actor: req.mcpIdentity.auditActor };
}
export function scopeKey(scope: MetricsScope): string {
  return JSON.stringify([scope.project_id ?? null, scope.workflow_id ?? null, scope.workflow_type ?? null, scope.task_type ?? null]);
}
export function queryScope(query: Record<string, unknown>): MetricsScope {
  const result: Record<string, unknown> = {};
  for (const key of ['project_id','workflow_id','workflow_type','task_type']) {
    if (query[key] !== undefined && query[key] !== '') result[key] = key.endsWith('_id') ? Number(query[key]) : query[key];
  }
  if(query.include_archived!==undefined) {
    if(!['true','false',true,false].includes(query.include_archived as any)) throw new MetricsError('invalid_definition','include_archived must be a boolean.');
    result.include_archived=query.include_archived===true||query.include_archived==='true';
  }
  return scopeSchema.parse(result);
}
export async function resolveScope(db: Db, access: MetricsAccess, raw: unknown = {}, write = false): Promise<MetricsScope> {
  const scope = scopeSchema.parse(raw);
  if(write) delete scope.include_archived;
  if (access.projectId != null) {
    if (scope.project_id != null && scope.project_id !== access.projectId) throw new MetricsError('forbidden', 'Project is outside your metrics scope.', 403);
    scope.project_id = access.projectId;
  }
  if (scope.project_id != null && !await db.get('SELECT id FROM projects WHERE id = ? AND tenant_id = ?', scope.project_id, access.tenantId)) throw new MetricsError('not_found', 'Project not found.', 404);
  if (scope.workflow_id != null) {
    const workflow = await db.get<{project_id:number;workflow_type:string}>('SELECT project_id, workflow_type FROM workflows WHERE id = ? AND tenant_id = ?', scope.workflow_id, access.tenantId);
    if (!workflow || (scope.project_id != null && Number(workflow.project_id) !== scope.project_id)) throw new MetricsError('not_found', 'Workflow not found in this scope.', 404);
    if (scope.workflow_type && scope.workflow_type !== workflow.workflow_type) throw new MetricsError('invalid_definition', 'Workflow and workflow type disagree.');
    scope.project_id = Number(workflow.project_id); scope.workflow_type = workflow.workflow_type;
  }
  if (scope.workflow_type) {
    const type = await db.get<{project_id:number|null}>('SELECT project_id FROM workflow_types WHERE tenant_id = ? AND key = ?', access.tenantId, scope.workflow_type);
    if (!type) throw new MetricsError('unknown_reference', 'Workflow type not found.', 404);
    if (type.project_id != null) {
      if (scope.project_id != null && Number(type.project_id) !== scope.project_id) throw new MetricsError('forbidden', 'Workflow type belongs to another project.', 403);
      scope.project_id = Number(type.project_id);
    }
  }
  if (write && scope.task_type && !scope.workflow_type && !scope.workflow_id) throw new MetricsError('invalid_definition', 'Task type bindings require a workflow type or workflow.');
  if (scope.task_type && scope.workflow_type && !await db.get('SELECT id FROM workflow_type_task_types WHERE tenant_id = ? AND workflow_type_key = ? AND task_type = ?', access.tenantId, scope.workflow_type, scope.task_type)) throw new MetricsError('unknown_reference', 'Task type not found in this workflow type.');
  return scope;
}
/** A definition may narrow its caller's population, never widen it. */
export function intersectScopes(base: MetricsScope, narrow: MetricsScope): MetricsScope {
  const merged = { ...base };
  for (const key of Object.keys(narrow) as (keyof MetricsScope)[]) {
    if(key==='include_archived') { merged.include_archived=base.include_archived===false||narrow.include_archived===false?false:narrow.include_archived??base.include_archived;continue; }
    if (base[key] !== undefined && base[key] !== narrow[key]) throw new MetricsError('incompatible_scope', `Conflicting ${key} filters.`);
    Object.assign(merged, { [key]: narrow[key] });
  }
  return merged;
}
export function scopeMatches(binding: MetricsScope, context: MetricsScope): boolean {
  return (Object.keys(binding) as (keyof MetricsScope)[]).filter(key=>key!=='include_archived').every(key => binding[key] === context[key]);
}
export function bindingRank(scope: MetricsScope): number {
  if (scope.workflow_id) return scope.task_type ? 8 : 7;
  if (scope.project_id && scope.workflow_type) return scope.task_type ? 6 : 5;
  if (scope.workflow_type) return scope.task_type ? 4 : 3;
  return scope.project_id ? 2 : 1;
}
