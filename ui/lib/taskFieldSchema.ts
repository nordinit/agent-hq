import type { CustomFieldDefinition, TaskFieldSchema } from './api/types';

export type FieldSchemaForm = { id?: number; task_type: string | null; fields: CustomFieldDefinition[] };
export const emptyField: CustomFieldDefinition = { key: '', type: 'text' };

export function schemaPayload(editor: FieldSchemaForm) {
  const task_type = editor.task_type?.trim() ?? null;
  if (task_type === '') throw new Error('Choose a task type for this schema.');
  const codes = new Set<string>();
  const fields = editor.fields.map((field, index) => {
    const key = field.key.trim().toLowerCase();
    if (!key) throw new Error(`Enter a field code in row ${index + 1} or remove the row.`);
    if (codes.has(key)) throw new Error(`Field code “${key}” occurs more than once.`);
    codes.add(key);
    const options = field.type === 'select' ? field.options?.map(option => option.trim()).filter(Boolean) : undefined;
    if (field.type === 'select' && !options?.length) throw new Error(`Add at least one option for “${key}”.`);
    return {
      key, label: field.label?.trim(), type: field.type ?? 'text', required: Boolean(field.required),
      system: Boolean(field.system), help_text: field.help_text?.trim(), options,
      minimum: field.type === 'number' ? field.minimum : undefined,
      integer: field.type === 'number' ? field.integer : undefined,
    };
  });
  return { task_type, schema: { fields } };
}

// A type-specific field replaces the default with the same code.
export function resolvedFieldRows(schemas: TaskFieldSchema[], taskType: string) {
  const rows = new Map<string, { scope: string; field: CustomFieldDefinition }>();
  for (const scope of [null, taskType]) {
    const schema = schemas.find(s => s.task_type === scope);
    for (const field of schema?.schema.fields ?? []) rows.set(field.key, { scope: scope ?? 'default', field });
  }
  return [...rows.values()];
}

// Inherited fields get a role in each task type, including types that have
// no override schema. Only the default schema owns their field definitions.
export function fieldGroups(schemas: TaskFieldSchema[], taskTypes: string[]) {
  const scopes = new Set([...schemas.map(s => s.task_type), ...taskTypes]);
  return [...scopes].flatMap(scope => {
    const schema = schemas.find(s => s.task_type === scope);
    const rows = scope === null
      ? (schema?.schema.fields ?? []).map(field => ({ field, inherited: false }))
      : resolvedFieldRows(schemas, scope).map(row => ({ field: row.field, inherited: row.scope !== scope }));
    return schema || rows.length ? [{ schema, scope, rows }] : [];
  });
}

export function fieldConstraints(field: CustomFieldDefinition) {
  if (field.type === 'select') return field.options?.join('\n') || '—';
  if (field.type !== 'number') return '—';
  return [field.minimum == null ? 'No minimum' : `Minimum ${field.minimum}`,
    field.integer ? 'Whole numbers only' : 'Decimals allowed'].join('\n');
}
