import { type Db } from "../../db/adapter/types";
import { tableExists as sharedTableExists, columnExists as sharedColumnExists, tableColumns as sharedTableColumns, indexExists as sharedIndexExists } from "../../db/introspection";

export interface TaskFieldDefinition {
  key: string;
  label?: string;
  type?: string;
  required?: boolean;
  options?: string[];
  help_text?: string;
  system?: boolean;
  minimum?: number;
  integer?: boolean;
}

export interface ResolvedTaskFieldSchema {
  workflow_type: string;
  schema: { fields: TaskFieldDefinition[] };
  allowed_task_types: string[];
}

const ALLOWED_TASK_FIELD_TYPES = new Set(['text', 'textarea', 'url', 'select', 'number', 'checkbox']);

function normalizeWorkflowType(value: unknown): string {
  return typeof value === 'string' && value.trim().length > 0
    ? value.trim().toLowerCase()
    : 'generic';
}

function normalizeTaskType(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0
    ? value.trim()
    : null;
}

export function normalizeOptionalText(raw: unknown): string {
  return typeof raw === 'string' ? raw.trim() : '';
}

export function normalizeBooleanInt(raw: unknown): number {
  return raw === true || raw === 1 || raw === '1' ? 1 : 0;
}

export function normalizeConfigKey(raw: unknown, fieldName: string): string {
  const value = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (!value) throw new Error(`${fieldName} is required`);
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(value)) {
    throw new Error(`${fieldName} must use lowercase letters, numbers, underscores, or hyphens`);
  }
  return value;
}

export function parseMetadataObject(raw: unknown, fieldName: string): Record<string, unknown> {
  if (raw === null || raw === undefined || raw === '') return {};
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error(fieldName);
      return parsed as Record<string, unknown>;
    } catch {
      throw new Error(`${fieldName} must be a JSON object`);
    }
  }
  if (typeof raw === 'object' && !Array.isArray(raw)) return raw as Record<string, unknown>;
  throw new Error(`${fieldName} must be an object`);
}

export function parseStringArray(raw: unknown, fieldName: string): string[] {
  if (raw === undefined || raw === null || raw === '') return [];
  if (Array.isArray(raw)) {
    return raw.map((item, index) => {
      if (typeof item !== 'string' || !item.trim()) {
        throw new Error(`${fieldName}[${index}] must be a non-empty string`);
      }
      return item.trim();
    });
  }
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return parseStringArray(parsed, fieldName);
    } catch {
      throw new Error(`${fieldName} must be an array of strings`);
    }
  }
  throw new Error(`${fieldName} must be an array of strings`);
}

export function parseFieldSchema(raw: unknown): { fields: TaskFieldDefinition[] } {
  const source = raw === undefined ? {} : raw;
  const parsed = parseMetadataObject(source, 'schema');
  const fields = Array.isArray(parsed.fields) ? parsed.fields : [];
  const normalizedFields = fields.map((field, index) => {
    if (!field || typeof field !== 'object' || Array.isArray(field)) {
      throw new Error(`schema.fields[${index}] must be an object`);
    }

    const fieldRecord = field as Record<string, unknown>;
    const key = normalizeConfigKey(fieldRecord.key, `schema.fields[${index}].key`);

    const label = normalizeOptionalText(fieldRecord.label) || key;
    const type = normalizeOptionalText(fieldRecord.type) || 'text';
    if (!ALLOWED_TASK_FIELD_TYPES.has(type)) {
      throw new Error(`schema.fields[${index}].type is invalid`);
    }

    const optionsRaw = fieldRecord.options;
    const options = Array.isArray(optionsRaw)
      ? optionsRaw.map((option, optionIndex) => {
          const value = normalizeOptionalText(option);
          if (!value) throw new Error(`schema.fields[${index}].options[${optionIndex}] cannot be empty`);
          return value;
        })
      : undefined;

    if (type === 'select' && (!options || options.length === 0)) {
      throw new Error(`schema.fields[${index}].options is required for select fields`);
    }

    if (fieldRecord.minimum !== undefined && (type !== 'number' || typeof fieldRecord.minimum !== 'number' || !Number.isFinite(fieldRecord.minimum))) {
      throw new Error(`schema.fields[${index}].minimum must be a finite number on a number field`);
    }
    if (fieldRecord.integer !== undefined && (type !== 'number' || typeof fieldRecord.integer !== 'boolean')) {
      throw new Error(`schema.fields[${index}].integer must be a boolean on a number field`);
    }

    return {
      key,
      label,
      type,
      required: normalizeBooleanInt(fieldRecord.required) === 1,
      options,
      help_text: normalizeOptionalText(fieldRecord.help_text),
      system: normalizeBooleanInt(fieldRecord.system) === 1,
      ...(fieldRecord.minimum !== undefined ? { minimum: fieldRecord.minimum as number } : {}),
      ...(fieldRecord.integer !== undefined ? { integer: fieldRecord.integer as boolean } : {}),
    } satisfies TaskFieldDefinition;
  });

  const uniqueKeys = new Set<string>();
  for (const field of normalizedFields) {
    if (uniqueKeys.has(field.key)) throw new Error(`Duplicate field key "${field.key}" in schema`);
    uniqueKeys.add(field.key);
  }

  return { fields: normalizedFields };
}

function parseFieldSchemaJson(raw: string | null | undefined): { fields: TaskFieldDefinition[] } {
  try {
    return parseFieldSchema(JSON.parse(raw || '{}'));
  } catch {
    return { fields: [] };
  }
}

function mergeFieldSchemas(
  defaultSchema: { fields: TaskFieldDefinition[] },
  taskTypeSchema: { fields: TaskFieldDefinition[] },
): { fields: TaskFieldDefinition[] } {
  const fields: TaskFieldDefinition[] = [...defaultSchema.fields];
  const indexes = new Map(fields.map((field, index) => [field.key, index]));

  for (const field of taskTypeSchema.fields) {
    const existingIndex = indexes.get(field.key);
    if (existingIndex === undefined) {
      indexes.set(field.key, fields.length);
      fields.push(field);
      continue;
    }
    fields[existingIndex] = field;
  }

  return { fields };
}

async function tableExists(db: Db, tableName: string): Promise<boolean> {
    return await sharedTableExists(db, tableName);
}

export async function resolveWorkflowTypeForWorkflowId(db: Db, workflowId: unknown): Promise<string> {
  if (workflowId == null || workflowId === '') return 'generic';

  try {
    const row = await db.get(`SELECT workflow_type FROM workflows WHERE id = ? LIMIT 1`, Number(workflowId)) as { workflow_type?: string | null } | undefined;
    return normalizeWorkflowType(row?.workflow_type);
  } catch {
    return 'generic';
  }
}

export async function getAllowedTaskTypesForWorkflowType(db: Db, workflowType: string, tenantId?: number | null): Promise<string[]> {
  try {
    const rows = await db.all(`
      SELECT task_type
      FROM workflow_type_task_types
      WHERE workflow_type_key = ?
        AND (?::bigint IS NULL OR tenant_id = ?)
      ORDER BY task_type ASC
    `, normalizeWorkflowType(workflowType), tenantId ?? null, tenantId ?? null) as Array<{ task_type: string | null }>;

    return rows
      .map(row => normalizeTaskType(row.task_type))
      .filter((taskType): taskType is string => Boolean(taskType));
  } catch {
    return [];
  }
}

export async function isTaskTypeAllowedForWorkflowType(
  db: Db,
  workflowType: string,
  taskType: unknown,
  tenantId?: number | null,
): Promise<boolean> {
  const normalizedTaskType = normalizeTaskType(taskType);
  if (!normalizedTaskType) return true;

  const allowedTaskTypes = await getAllowedTaskTypesForWorkflowType(db, workflowType, tenantId);
  if (allowedTaskTypes.length === 0) return true;

  return allowedTaskTypes.includes(normalizedTaskType);
}

export async function resolveTaskFieldSchemaForWorkflow(
  db: Db,
  input: { workflowId?: unknown; workflowType?: unknown; taskType?: unknown; tenantId?: number },
): Promise<ResolvedTaskFieldSchema> {
  const workflowType = input.workflowType != null
    ? normalizeWorkflowType(input.workflowType)
    : await resolveWorkflowTypeForWorkflowId(db, input.workflowId ?? null);
  const taskType = normalizeTaskType(input.taskType);
  const tenantId = input.workflowId == null ? input.tenantId ?? null
    : await db.value<number>('SELECT tenant_id FROM workflows WHERE id = ?', input.workflowId);
  const allowedTaskTypes = await getAllowedTaskTypesForWorkflowType(db, workflowType, tenantId);

  if (!await tableExists(db, 'task_field_schemas')) {
    return { workflow_type: workflowType, schema: { fields: [] }, allowed_task_types: allowedTaskTypes };
  }

  try {
    const getSchemaForTaskType = async (candidateTaskType: string | null): Promise<{ fields: TaskFieldDefinition[] }> => {
      const row = await db.get(`
        SELECT schema_json
        FROM task_field_schemas
        WHERE workflow_type_key = ?
          AND (?::bigint IS NULL OR tenant_id = ?)
          AND (task_type = ? OR (task_type IS NULL AND ?::text IS NULL))
        ORDER BY COALESCE(updated_at, created_at, to_char(now() AT TIME ZONE 'utc', 'YYYY-MM-DD HH24:MI:SS')) DESC, id DESC
        LIMIT 1
      `, workflowType, tenantId ?? null, tenantId ?? null, candidateTaskType, candidateTaskType) as { schema_json: string } | undefined;
      return row ? parseFieldSchemaJson(row.schema_json) : { fields: [] };
    };

    const defaultSchema = await getSchemaForTaskType(null);
    const taskTypeSchema = taskType ? await getSchemaForTaskType(taskType) : { fields: [] };
    return {
      workflow_type: workflowType,
      schema: mergeFieldSchemas(defaultSchema, taskTypeSchema),
      allowed_task_types: allowedTaskTypes,
    };
  } catch {
    return { workflow_type: workflowType, schema: { fields: [] }, allowed_task_types: allowedTaskTypes };
  }
}

export function getCustomFieldDefinitions(fields: TaskFieldDefinition[]): TaskFieldDefinition[] {
  return fields;
}

export function getGateRequirementFieldDefinitions(fields: TaskFieldDefinition[]): TaskFieldDefinition[] {
  return fields;
}

export function parseRequirementFieldExpression(fieldName: string): string[] {
  return fieldName
    .split('|')
    .map(field => field.trim())
    .filter(Boolean);
}

export async function validateRequirementFieldExpression(
  db: Db,
  input: { workflowId?: unknown; workflowType?: unknown; taskType?: unknown; fieldName?: unknown; fieldRole?: string },
): Promise<void> {
  const fieldName = typeof input.fieldName === 'string' ? input.fieldName.trim() : '';
  if (!fieldName) return;

  const resolved = await resolveTaskFieldSchemaForWorkflow(db, input);
  const allowedFields = new Set(getGateRequirementFieldDefinitions(resolved.schema.fields).map(field => field.key));
  if (allowedFields.size === 0) return;

  const unknownFields = parseRequirementFieldExpression(fieldName).filter(field => !allowedFields.has(field));
  if (unknownFields.length > 0) {
    const err = new Error(`${input.fieldRole ?? 'field_name'} contains field(s) not defined for workflow type "${resolved.workflow_type}": ${unknownFields.join(', ')}`);
    (err as Error & { status?: number }).status = 400;
    throw err;
  }
}

export async function resolveTaskWorkflowContext(
  db: Db,
  input: { workflowId?: unknown; workflowType?: unknown; taskType?: unknown },
): Promise<{ workflowType: string; taskType: string | null; allowedTaskTypes: string[] }> {
  const workflowType = input.workflowType != null
    ? normalizeWorkflowType(input.workflowType)
    : await resolveWorkflowTypeForWorkflowId(db, input.workflowId ?? null);
  const taskType = normalizeTaskType(input.taskType);
  const allowedTaskTypes = await getAllowedTaskTypesForWorkflowType(db, workflowType);

  return {
    workflowType,
    taskType,
    allowedTaskTypes,
  };
}
