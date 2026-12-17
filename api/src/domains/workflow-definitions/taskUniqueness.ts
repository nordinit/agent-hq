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
type Scope = { tenantId: number; workflowId: number; taskType: string };
type Rule = { key_fields: TaskFieldDefinition[]; check_fields: TaskFieldDefinition[] };
type Workflow = { project_id: number; workflow_type: string };
const error = (status: number, message: string) => Object.assign(new Error(message), { status });
const keys = (fields: TaskFieldDefinition[]) => fields.map(f => f.key);

async function configuration(db: Db, scope: Scope) {
  const { tenantId, workflowId, taskType } = scope;
  const workflow = await db.get<Workflow>('SELECT project_id, workflow_type FROM workflows WHERE id=? AND tenant_id=?', workflowId, tenantId);
  if (!workflow) throw error(404, 'Workflow not found');
  const resolved = await resolveTaskFieldSchemaForWorkflow(db, { workflowId, taskType });
  if (!resolved.allowed_task_types.includes(taskType)) throw error(400, 'Choose a configured task type');
  const fields = resolved.schema.fields.filter(f => ['text','select','number','checkbox'].includes(f.type ?? 'text'));
  const current = await db.get<Rule>(
    'SELECT key_fields, check_fields FROM task_uniqueness_rules WHERE workflow_id=? AND tenant_id=? AND task_type=?',
    workflowId, tenantId, taskType);
  return { workflow, fields, key_fields: keys(current?.key_fields ?? []), check_fields: keys(current?.check_fields ?? []) };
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
      await tx.exec('LOCK TABLE workflow.workflows, workflow.workflow_type_task_types, workflow.task_field_schemas, tasks.recurring_task_series IN SHARE MODE');
      await tx.exec('LOCK TABLE tasks.tasks IN SHARE ROW EXCLUSIVE MODE');
    }
    const { tenantId, workflowId, taskType } = scope;
    const current = await configuration(tx, scope);
    const { project_id, workflow_type } = current.workflow;
    const enabled = key_fields.length > 0;
    if (enabled && await tx.get(
      'SELECT 1 FROM recurring_task_series WHERE workflow_id=? AND task_type=? AND enabled=1', workflowId, taskType)) {
      throw error(409, 'Enabled recurring series cannot supply a unique value for each occurrence. Use a separate task type.');
    }
    const spec = JSON.stringify(selectFields(current.fields, key_fields));
    const checks = JSON.stringify(selectFields(current.fields, check_fields));
    const summary = await tx.get<{
      task_count: number; invalid_count: number; duplicate_groups: number; inconsistent_groups: number;
      example_ids: number[]; fingerprint: string;
    }>(`WITH candidate AS (
      SELECT id, tasks.identity_parts(?::jsonb, custom_fields_json) AS k,
             tasks.identity_parts(?::jsonb, custom_fields_json) AS c,
             tenant_id IS DISTINCT FROM ? OR project_id IS DISTINCT FROM ? AS wrong_scope
        FROM tasks WHERE workflow_id=? AND task_type=?
    ), groups AS (
      SELECT k, count(*) AS n, count(DISTINCT c) AS variants FROM candidate
        WHERE k IS NOT NULL GROUP BY k HAVING count(*) > 1 AND ?::boolean
    )
    SELECT count(*)::int AS task_count,
      count(*) FILTER (WHERE k IS NULL OR c IS NULL OR wrong_scope)::int AS invalid_count,
      (SELECT count(*)::int FROM groups) AS duplicate_groups,
      (SELECT count(*)::int FROM groups WHERE variants>1) AS inconsistent_groups,
      (SELECT coalesce(json_agg(ids.id), '[]'::json) FROM (
        SELECT id FROM candidate WHERE NOT wrong_scope AND (k IS NULL OR c IS NULL OR k IN (SELECT k FROM groups))
        ORDER BY id LIMIT 12
      ) ids) AS example_ids,
      encode(sha256(convert_to(coalesce(string_agg(jsonb_build_array(id,k,c,wrong_scope)::text, ',' ORDER BY id),''),'UTF8')),'hex') AS fingerprint
    FROM candidate`, spec, checks, tenantId, project_id, workflowId, taskType, enabled);
    if (!summary) throw error(500, 'Unable to evaluate task uniqueness');
    const { fingerprint, ...counts } = summary;
    const token = createHash('sha256').update(JSON.stringify([scope, current, spec, checks, fingerprint])).digest('hex');
    const can_apply = !enabled || (!counts.invalid_count && !counts.duplicate_groups);
    if (apply) {
      if (token !== preview_token) throw error(409, 'Preview this rule again. The selection or existing tasks changed.');
      if (!can_apply) throw error(409, 'Resolve missing, invalid or duplicate identities before activation');
      await tx.run('DELETE FROM task_uniqueness_rules WHERE workflow_id=? AND task_type=? AND tenant_id=?', workflowId, taskType, tenantId);
      await tx.run('UPDATE tasks SET task_key=NULL WHERE workflow_id=? AND task_type=? AND task_key IS NOT NULL', workflowId, taskType);
      if (enabled) {
        await tx.run(`INSERT INTO task_uniqueness_rules
          (tenant_id,project_id,workflow_id,workflow_type,task_type,key_fields,check_fields)
          VALUES (?,?,?,?,?,?::jsonb,?::jsonb)`, tenantId, project_id, workflowId, workflow_type, taskType, spec, checks);
        // The trigger derives the value. Set no business fields or timestamps.
        await tx.run('UPDATE tasks SET task_key=NULL WHERE workflow_id=? AND task_type=?', workflowId, taskType);
      }
    }
    return { ...counts, key_fields, check_fields, can_apply, applied: apply, preview_token: token };
  });
}

export async function taskUniqueness(req: Request, res: Response) {
  try {
    const db = getDb();
    const workflowId = Number(req.params.id);
    if (!Number.isSafeInteger(workflowId) || workflowId <= 0 || !name.safeParse(req.params.taskType).success) {
      throw error(400, 'Invalid workflow or task type');
    }
    const scope = { tenantId: await resolveTenantIdFromRequest(db, req), workflowId, taskType: req.params.taskType };
    return res.json(req.method === 'GET' ? await configuration(db, scope)
      : await configureUniqueness(db, scope, req.body, req.method === 'PUT'));
  } catch (err) {
    const e = err as Error & {status?: number; code?: string};
    if (!e.status && e.code !== '55P03') console.error('Task uniqueness error', e.code ?? e.message);
    if (e.code === '55P03') return res.status(409).json({error:'Tasks are busy. Preview and try again.'});
    return res.status(e.status ?? 500).json({ error: e.status ? e.message : 'Could not process task uniqueness' });
  }
}
