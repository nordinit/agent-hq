import { createHash } from 'node:crypto';
import { Request, Response } from 'express';
import { z } from 'zod';
import type { Db } from '../../db/adapter/types';
import { getDb } from '../../db/client';
import { resolveTenantIdFromRequest } from '../../lib/tenantContext';
import { resolveTaskFieldSchemaForWorkflow, type TaskFieldDefinition } from './config';

const name = z.string().regex(/^[a-z0-9][a-z0-9_-]*$/);
const input = z.object({
  key_fields: z.array(name).max(8),
  check_fields: z.array(name).max(8).default([]),
  preview_token: z.string().optional(),
}).strict();
type Scope = { tenantId: number; workflowType: string; taskType: string; projectId?: number };
type Rule = { key_fields: TaskFieldDefinition[]; check_fields: TaskFieldDefinition[] };
const error = (status: number, message: string) => Object.assign(new Error(message), { status });
const keys = (fields: TaskFieldDefinition[]) => fields.map(f => f.key);

async function configuration(db: Db, scope: Scope) {
  const { tenantId, workflowType, taskType } = scope;
  if (!await db.get('SELECT 1 FROM workflow_types WHERE key=? AND tenant_id=?', workflowType, tenantId)) {
    throw error(404, 'Workflow type not found');
  }
  const resolved = await resolveTaskFieldSchemaForWorkflow(db, { workflowType, tenantId, taskType });
  if (!resolved.allowed_task_types.includes(taskType)) throw error(400, 'Choose a configured task type');
  const fields = resolved.schema.fields.filter(f => ['text','select','number','checkbox'].includes(f.type ?? 'text'));
  const current = await db.get<Rule>(
    'SELECT key_fields, check_fields FROM task_type_uniqueness_rules WHERE workflow_type=? AND tenant_id=? AND task_type=?',
    workflowType, tenantId, taskType);
  return { workflow_type: workflowType, fields, key_fields: keys(current?.key_fields ?? []), check_fields: keys(current?.check_fields ?? []) };
}

function selectFields(fields: TaskFieldDefinition[], names: string[]) {
  return names.map(key => {
    const field = fields.find(f => f.key === key);
    if (!field) throw error(400, 'Choose only eligible fields from the resolved task schema');
    const { type, options, integer, minimum } = field;
    return { key, type, options, integer, minimum };
  });
}

// Both paths calculate exactly the same identity using PostgreSQL. Fingerprint
// the selected values and current rule, so unrelated status changes are harmless.
export async function configureUniqueness(db: Db, scope: Scope, body: unknown, apply: boolean) {
  const parsed = input.safeParse(body);
  if (!parsed.success) throw error(400, 'Provide arrays of up to eight field keys');
  const { key_fields, check_fields, preview_token } = parsed.data;
  const all = [...key_fields, ...check_fields];
  if (new Set(all).size !== all.length || (!key_fields.length && check_fields.length)) {
    throw error(400, 'Choose distinct fields and at least one key before adding consistency checks');
  }
  return db.withTransaction(async tx => {
    if (apply) {
      // Rule changes are rare. Briefly stop writers, including direct event
      // updates, before recomputing the preview and backfilling in one commit.
      await tx.exec("SET LOCAL lock_timeout = '3s'");
      await tx.exec('LOCK TABLE workflow.workflow_types, workflow.workflows, workflow.workflow_type_task_types, workflow.task_field_schemas, tasks.recurring_task_series IN SHARE MODE');
      await tx.exec('LOCK TABLE tasks.tasks IN SHARE ROW EXCLUSIVE MODE');
    }
    const { tenantId, workflowType, taskType, projectId } = scope;
    const current = await configuration(tx, scope);
    const enabled = key_fields.length > 0;
    if (projectId != null && await tx.get(
      'SELECT 1 FROM workflows WHERE tenant_id=? AND workflow_type=? AND project_id IS DISTINCT FROM ?',
      tenantId, workflowType, projectId)) {
      throw error(403, 'Only an operator can preview or change a rule shared across projects');
    }
    if (enabled && await tx.get(`SELECT 1 FROM recurring_task_series s JOIN workflows w ON w.id=s.workflow_id
      WHERE w.tenant_id=? AND w.workflow_type=? AND s.task_type=? AND s.enabled=1`, tenantId, workflowType, taskType)) {
      throw error(409, 'Enabled recurring series cannot supply a unique value for each occurrence. Use a separate task type.');
    }
    const spec = JSON.stringify(selectFields(current.fields, key_fields));
    const checks = JSON.stringify(selectFields(current.fields, check_fields));
    const summary = await tx.get<{
      workflow_count: number; task_count: number; invalid_count: number; duplicate_groups: number; inconsistent_groups: number;
      example_ids: number[]; fingerprint: string;
    }>(`WITH instances AS (
      SELECT id, project_id FROM workflows WHERE tenant_id=? AND workflow_type=?
    ), candidate AS (
      SELECT t.id, t.workflow_id, tasks.identity_parts(?::jsonb, t.custom_fields_json) AS k,
             tasks.identity_parts(?::jsonb, t.custom_fields_json) AS c,
             t.tenant_id IS DISTINCT FROM ? OR t.project_id IS DISTINCT FROM w.project_id AS wrong_scope
        FROM tasks t JOIN instances w ON w.id=t.workflow_id WHERE t.task_type=?
    ), collisions AS (
      SELECT workflow_id, k, count(DISTINCT c) AS variants FROM candidate
        WHERE k IS NOT NULL AND ?::boolean GROUP BY workflow_id,k HAVING count(*) > 1
    )
    SELECT (SELECT count(*)::int FROM instances) AS workflow_count,
      count(*)::int AS task_count,
      count(*) FILTER (WHERE k IS NULL OR c IS NULL OR wrong_scope)::int AS invalid_count,
      (SELECT count(*)::int FROM collisions) AS duplicate_groups,
      (SELECT count(*)::int FROM collisions WHERE variants>1) AS inconsistent_groups,
      (SELECT coalesce(json_agg(ids.id), '[]'::json) FROM (
        SELECT id FROM candidate WHERE NOT wrong_scope AND
          (k IS NULL OR c IS NULL OR (workflow_id,k) IN (SELECT workflow_id,k FROM collisions))
        ORDER BY id LIMIT 12
      ) ids) AS example_ids,
      encode(sha256(convert_to(jsonb_build_array(
        (SELECT jsonb_agg(jsonb_build_array(id,project_id) ORDER BY id) FROM instances),
        jsonb_agg(jsonb_build_array(workflow_id,id,k,c,wrong_scope) ORDER BY id)
      )::text,'UTF8')),'hex') AS fingerprint
    FROM candidate`, tenantId, workflowType, spec, checks, tenantId, taskType, enabled);
    if (!summary) throw error(500, 'Unable to evaluate task uniqueness');
    const { fingerprint, ...counts } = summary;
    const token = createHash('sha256').update(JSON.stringify([scope, current, spec, checks, fingerprint])).digest('hex');
    const can_apply = !enabled || (!counts.invalid_count && !counts.duplicate_groups);
    if (apply) {
      if (token !== preview_token) throw error(409, 'Preview this rule again. The selection or existing tasks changed.');
      if (!can_apply) throw error(409, 'Resolve missing, invalid or duplicate identities before activation');
      const params = [tenantId, workflowType, taskType];
      await tx.run('DELETE FROM task_type_uniqueness_rules WHERE tenant_id=? AND workflow_type=? AND task_type=?', ...params);
      const resetKeys = `UPDATE tasks t SET task_key=NULL FROM workflows w
        WHERE w.id=t.workflow_id AND w.tenant_id=? AND w.workflow_type=? AND t.task_type=?`;
      await tx.run(resetKeys + ' AND t.task_key IS NOT NULL', ...params);
      if (enabled) {
        await tx.run(`INSERT INTO task_type_uniqueness_rules
          (tenant_id,workflow_type,task_type,key_fields,check_fields)
          VALUES (?,?,?,?::jsonb,?::jsonb)`, ...params, spec, checks);
        await tx.run(resetKeys, ...params);
      }
    }
    return { ...counts, key_fields, check_fields, can_apply, applied: apply, preview_token: token };
  });
}

export async function taskUniqueness(req: Request, res: Response) {
  try {
    const db = getDb();
    const tenantId = await resolveTenantIdFromRequest(db, req);
    const { key: workflowType, taskType } = req.params;
    if (!name.safeParse(workflowType).success) throw error(400, 'Invalid workflow type');
    if (req.method === 'GET' && taskType === undefined) {
      const rules = await db.all<Rule & { task_type: string }>(`SELECT task_type,key_fields,check_fields
        FROM task_type_uniqueness_rules WHERE tenant_id=? AND workflow_type=? ORDER BY task_type`, tenantId, workflowType);
      return res.json(rules.map(r => ({ task_type: r.task_type, key_fields: keys(r.key_fields), check_fields: keys(r.check_fields) })));
    }
    if (!name.safeParse(taskType).success) throw error(400, 'Invalid task type');
    const scope = { tenantId, workflowType, taskType, projectId: res.locals.uniquenessProjectId };
    return res.json(req.method === 'GET' ? await configuration(db, scope)
      : await configureUniqueness(db, scope, req.body, req.method === 'PUT'));
  } catch (err) {
    const e = err as Error & {status?: number; code?: string};
    if (!e.status && e.code !== '55P03') console.error('Task uniqueness error', e.code ?? e.message);
    if (e.code === '55P03') return res.status(409).json({error:'Tasks are busy. Preview and try again.'});
    return res.status(e.status ?? 500).json({ error: e.status ? e.message : 'Could not process task uniqueness' });
  }
}
