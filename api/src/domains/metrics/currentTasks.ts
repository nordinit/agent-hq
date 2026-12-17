import type { Db } from '../../db/adapter/types';
import type { MetricsField } from './catalog';

export interface TaskSnapshotRow {
  id: number;
  workflow_status: string;
  snapshot: Record<string, any>;
}

// Keep the status check in sync with telemetry_task_snapshot. The canonical
// capture function also builds full descriptors and dependency history. A
// current read resolves dependencies separately and never needs that history.
const snapshot = `jsonb_build_object(
  'id',t.id,'title',left(t.title,8192),'status',t.status,'priority',t.priority,
  'story_points',t.story_points,'retry_count',t.retry_count,'total_dispatch_count',t.total_dispatch_count,
  'manual_intervention_count',t.manual_intervention_count,'created_at',t.created_at,'updated_at',t.updated_at,
  'project_id',t.project_id,'workflow_id',t.workflow_id,'workflow_type',s.workflow_type,
  'task_type',t.task_type,'agent_id',t.agent_id,'assigned_agent_id',t.assigned_agent_id,
  'active_instance_id',t.active_instance_id,'origin_task_id',t.origin_task_id,'paused_at',t.paused_at,
  'status_identity',CASE WHEN EXISTS(SELECT 1 FROM pg_trigger WHERE tgname='telemetry_task_status_identity' AND tgenabled IN ('O','A'))
      AND (t.telemetry_status_identity='unregistered:status:'||t.status OR EXISTS(
        SELECT 1 FROM telemetry_signal_generations g WHERE g.generation::text=t.telemetry_status_identity
        AND g.kind='status' AND g.signal_key=t.status)) THEN t.telemetry_status_identity END)`;

interface Descriptor {
  workflow_type: string;
  task_type: string | null;
  schema_id: number;
  key: string;
  type: string;
  generation: string | null;
}

/** Read each schema once, in capture order. A task-specific declaration
 * overrides the default even if it has no generation or a retired field pin. */
async function currentDescriptors(db: Db, tenant: number, keys: string[]) {
  const rows = await db.all<Descriptor>(`SELECT fs.workflow_type_key AS workflow_type, fs.task_type, fs.id AS schema_id,
      d.field->>'key' AS key, COALESCE(d.field->>'type','text') AS type, g.generation::text AS generation
    FROM task_field_schemas fs
    CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(telemetry_json(fs.schema_json)->'fields')='array'
      THEN telemetry_json(fs.schema_json)->'fields' ELSE '[]'::jsonb END) WITH ORDINALITY d(field,position)
    LEFT JOIN telemetry_field_generations g ON g.tenant_id=fs.tenant_id AND g.schema_id=fs.id AND g.active
      AND g.field_key=d.field->>'key' AND g.field_type=COALESCE(d.field->>'type','text')
    WHERE fs.tenant_id=? AND d.field->>'key'=ANY(?::text[])
      AND COALESCE(d.field->>'type','text') IN ('text','textarea','url','select','number','checkbox')
    ORDER BY fs.task_type NULLS FIRST, fs.id, d.position`, tenant, keys);
  const byType = new Map<string, Descriptor[]>();
  return (workflow: string, taskType: string | null) => {
    const key = JSON.stringify([workflow, taskType]);
    let descriptors = byType.get(key);
    if (!descriptors) {
      const effective = new Map<string, Descriptor>();
      for (const row of rows) {
        if (row.workflow_type === workflow && (row.task_type == null || row.task_type === taskType)) effective.set(row.key, row);
      }
      descriptors = [...effective.values()];
      byType.set(key, descriptors);
    }
    return descriptors;
  };
}

export async function currentTaskRows(db: Db, tenant: number, where: {sql: string; params: unknown[]}, limit: number, fields: MetricsField[]) {
  const keys = [...new Set(fields.map(field => field.key))].sort();
  // Preserve numeric JSON as text before the driver can round it. Only bounded
  // scalar values of declared fields can enter the calculation.
  const custom = keys.length ? `, (SELECT jsonb_object_agg(key, CASE WHEN jsonb_typeof(value)='number'
      THEN jsonb_build_object('decimal',value::text) ELSE value END)
    FROM jsonb_each(CASE WHEN jsonb_typeof(telemetry_json(t.custom_fields_json))='object'
      THEN telemetry_json(t.custom_fields_json) ELSE '{}'::jsonb END)
    WHERE key=ANY(?::text[]) AND jsonb_typeof(value) IN ('string','number','boolean','null')
      AND octet_length(value::text)<=8192) AS custom` : '';
  const rows = await db.all<TaskSnapshotRow & {custom?: Record<string,unknown>}>(`SELECT t.id, ${snapshot} AS snapshot,s.status AS workflow_status ${custom}
    FROM tasks t JOIN workflows s ON s.id=t.workflow_id AND s.tenant_id=t.tenant_id
    WHERE ${where.sql} ORDER BY t.id LIMIT ?`, ...(keys.length ? [keys] : []), ...where.params, limit);
  if (!keys.length || !rows.length) return rows;
  const descriptors = await currentDescriptors(db, tenant, keys);
  return rows.map(row => {
    const fields = descriptors(row.snapshot.workflow_type, row.snapshot.task_type);
    const custom = { ...row.custom };
    for (const field of fields) {
      const value = custom[field.key];
      if (field.type !== 'number' && value && typeof value === 'object' && 'decimal' in value) custom[field.key] = Number(value.decimal);
    }
    return { ...row, snapshot: { ...row.snapshot, custom_fields: custom, field_descriptors: fields } };
  });
}
