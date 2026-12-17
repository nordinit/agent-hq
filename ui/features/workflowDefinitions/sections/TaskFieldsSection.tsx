'use client';

import { Fragment, useRef, useState, type ReactNode } from 'react';
import { Pencil, Plus, Trash2 } from 'lucide-react';
import type { CustomFieldDefinition, TaskFieldSchema } from '@/lib/api';
import { emptyField, fieldConstraints, fieldGroups, type FieldSchemaForm } from '@/lib/taskFieldSchema';
import { TableColumnFilter, matchesColumnFilter } from '@/components/TableColumnFilter';
import { Button } from '@/components/ui/button';
import { ColumnHeaderLabel } from '@/components/ui/table-column-help';
import { TABLE_DELETE_ACTION_CLASS, TABLE_EDIT_ACTION_CLASS } from '@/components/workflowConfig';
import type { TableRule } from './TaskFieldRules';
import { FIELD_COLUMN_HELP } from '../workflowDefinitionShared';

const columns = {
  scope: 'Scope', code: 'Field code', label: 'Label', type: 'Type', required: 'Required', system: 'System',
  validation: 'Options / limits', help: 'Help text',
};
type Column = keyof typeof columns;
const columnKeys = Object.keys(columns) as Column[];
type Filters = Partial<Record<Column, string[]>>;
const input = 'w-full rounded-md border border-slate-700 bg-slate-950 px-2 py-1.5 text-xs text-white focus:border-amber-400';
const rowStyle = 'border-b border-slate-700/60 align-top last:border-0 hover:bg-slate-800/40';
const fieldTableStyle = 'w-full text-left text-xs text-slate-300 [&_td]:px-2.5 [&_td]:py-3 [&_th]:whitespace-nowrap [&_th]:px-2 [&_th]:py-2 [&_th]:text-xs [&_th]:font-semibold [&_th]:uppercase [&_th]:tracking-wide [&_th]:text-slate-400';
const fieldTableFrame = 'max-h-[65vh] overflow-auto rounded-xl border border-slate-700/60 bg-slate-800/40';
const fieldTableHeader = 'sticky top-0 z-10 bg-slate-900';

function fieldValues(scope: string, field: CustomFieldDefinition) {
  return {
    scope, code: field.key, label: field.label || field.key, type: field.type ?? 'text',
    required: field.required ? 'Yes' : 'No', system: field.system ? 'Yes' : 'No',
    validation: fieldConstraints(field), help: field.help_text || '—',
  };
}

function FieldHeaders({ values, filters = {}, onFilter }: {
  values?: ReturnType<typeof fieldValues>[];
  filters?: Filters;
  onFilter?: (key: Column, selected: string[]) => void;
}) {
  return columnKeys.map(key => {
    const center = key === 'required' || key === 'system';
    const props = { label: columns[key], description: FIELD_COLUMN_HELP[key], align: center ? 'center' as const : 'left' as const };
    return (
      <Fragment key={key}>
        <th scope="col" className={center ? 'text-center' : ''}>
          {values && onFilter
            ? <TableColumnFilter {...props} selected={filters[key] ?? []} onChange={selected => onFilter(key, selected)}
                options={values.map(row => ({ value: row[key], label: row[key].replaceAll('\n', ' · ') }))} />
            : <ColumnHeaderLabel {...props} />}
        </th>
        {key === 'code' && <th scope="col"><ColumnHeaderLabel label="Uniqueness"
          description="Any field can identify a task (Unique key) or confirm a match without overwriting it (Check on reuse). Text and URLs must match exactly. Both roles require a value and lock it after creation. Set inherited fields on the task type row." /></th>}
      </Fragment>
    );
  });
}

function FieldCells({ field, inherited, requiredByRule, role }: { field: CustomFieldDefinition; inherited: boolean; requiredByRule: boolean; role: ReactNode }) {
  const values = fieldValues('', field);
  return <>
    <td className="min-w-36 max-w-64 break-words"><code>{values.code}</code>{inherited && <span className="block text-[11px] text-slate-400">Inherited</span>}</td>
    <td>{role}</td>
    <td className="min-w-28 max-w-56 break-words text-slate-100">{values.label}</td>
    <td><span className="rounded bg-slate-700/60 px-1.5 py-0.5">{values.type}</span></td>
    <td className={`text-center ${field.required || requiredByRule ? 'text-amber-300' : 'text-slate-400'}`}>
      {requiredByRule && !field.required ? 'By rule' : values.required}
    </td>
    <td className="text-center text-slate-400">{values.system}</td>
    <td className="min-w-36 max-w-56 whitespace-pre-wrap break-words">{values.validation}</td>
    <td className="min-w-48 max-w-sm whitespace-pre-wrap break-words text-slate-400">{values.help}</td>
  </>;
}

function EditableField({ field, index, change, remove, role }: {
  role: ReactNode;
  field: CustomFieldDefinition; index: number;
  change: (patch: Partial<CustomFieldDefinition>) => void; remove: () => void;
}) {
  const name = (label: string) => `${label}, row ${index + 1}`;
  return <>
    <td className="min-w-44">
      <input aria-label={name('Field code')} className={input + ' font-mono'} placeholder="field_code"
        required pattern="[a-zA-Z0-9][a-zA-Z0-9_\-]*" value={field.key} onChange={e => change({ key: e.target.value })} />
    </td>
    <td>{role}</td>
    <td className="min-w-36">
      <input aria-label={name('Label')} className={input} placeholder="Label" value={field.label ?? ''}
        onChange={e => change({ label: e.target.value })} />
    </td>
    <td><select aria-label={name('Type')} className={input + ' min-w-24'} value={field.type ?? 'text'}
      onChange={e => change({ type: e.target.value })}>
      {['text', 'textarea', 'url', 'select', 'number', 'checkbox'].map(type => <option key={type}>{type}</option>)}
    </select></td>
    {(['required', 'system'] as const).map(flag => (
      <td key={flag} className="text-center">
        <input aria-label={name(columns[flag])} type="checkbox" className="mt-2 accent-amber-400"
          checked={!!field[flag]} onChange={e => change({ [flag]: e.target.checked })} />
      </td>
    ))}
    <td className="min-w-44">
      {field.type === 'select' ? (
        <label className="grid gap-1 text-slate-400">One option per line
          <textarea aria-label={name('Options')} className={input} required rows={Math.max(3, Math.min(7, field.options?.length ?? 0))}
            value={field.options?.join('\n') ?? ''} onChange={e => change({ options: e.target.value.split('\n') })} />
        </label>
      ) : field.type === 'number' ? (
        <div className="grid gap-2">
          <label className="flex items-center gap-2">Minimum
            <input type="number" step="any" aria-label={name('Minimum')} className={input + ' min-w-16'}
              placeholder="None" value={field.minimum ?? ''}
              onChange={e => change({ minimum: e.target.value === '' ? undefined : Number(e.target.value) })} />
          </label>
          <label className="flex items-center gap-2">
            <input aria-label={name('Whole numbers only')} className="accent-amber-400" type="checkbox" checked={!!field.integer}
              onChange={e => change({ integer: e.target.checked })} />Whole numbers only
          </label>
        </div>
      ) : '—'}
    </td>
    <td className="min-w-52">
      <textarea aria-label={name('Help text')} rows={2} className={input} value={field.help_text ?? ''}
        placeholder="Optional guidance" onChange={e => change({ help_text: e.target.value })} />
    </td>
    <td className="text-right"><button type="button" className={TABLE_DELETE_ACTION_CLASS} onClick={remove}
      aria-label={name('Remove field')} title="Remove field"><Trash2 className="h-3.5 w-3.5" /></button></td>
  </>;
}

export function TaskFieldSchemasTable({ schemas, taskTypes, editor, onChange, onSave, onDelete, saving, rule }: {
  rule: TableRule;
  schemas: TaskFieldSchema[];
  taskTypes: string[];
  editor: FieldSchemaForm | null;
  onChange: (draft: FieldSchemaForm | null) => void;
  onSave: () => void;
  onDelete: (schema: TaskFieldSchema) => void;
  saving: string | null;
}) {
  const [filters, setFilters] = useState<Filters>({});
  const table = useRef<HTMLTableElement>(null);
  const filtered = Object.values(filters).some(v => v.length);
  const groups = fieldGroups(schemas, taskTypes);
  const values = groups.flatMap(group => group.rows.map(({ field }) => fieldValues(group.scope ?? 'default', field)));
  const visible = groups.flatMap(group => {
    const scope = group.scope ?? 'default';
    if (!matchesColumnFilter(filters.scope ?? [], scope)) return [];
    const fields = group.rows.filter(({ field }) => {
      const row = fieldValues(scope, field);
      return columnKeys.every(key => matchesColumnFilter(filters[key] ?? [], row[key]));
    });
    const hideEmpty = group.rows.length > 0 || columnKeys.some(key => key !== 'scope' && filters[key]?.length);
    return fields.length || !hideEmpty ? [{ ...group, fields }] : [];
  });

  function addField() {
    if (!editor) return;
    onChange({ ...editor, fields: [...editor.fields, emptyField] });
    requestAnimationFrame(() => table.current?.querySelector<HTMLInputElement>('tbody tr:last-child input')?.focus());
  }

  return (
    <form onSubmit={e => { e.preventDefault(); if (editor && !rule.locked) onSave(); }}>
      <fieldset disabled={saving === 'schema'} className="min-w-0 space-y-3">
        {editor ? (
          <div className="flex flex-wrap items-center gap-2">
            <div className="mr-auto flex flex-wrap items-center gap-3 text-sm">
              <strong className="text-amber-300">{editor.id ? 'Edit' : 'New'} {editor.task_type === null ? 'default' : 'task-type'} schema</strong>
              {editor.task_type !== null && (
                <input disabled={rule.locked} aria-label="Schema task type" list="schema-task-types" className={input + ' max-w-48'} placeholder="Task type"
                  value={editor.task_type} required onChange={e => onChange({ ...editor, task_type: e.target.value })} />
              )}
              <datalist id="schema-task-types">{taskTypes.map(type => <option key={type} value={type} />)}</datalist>
              <span className="text-xs text-slate-400">{editor.fields.length} {editor.fields.length === 1 ? 'field' : 'fields'}{filtered && ' · Filters paused'}</span>
            </div>
            <Button size="sm" type="button" onClick={addField}><Plus className="h-3.5 w-3.5" />Add field</Button>
            <Button size="sm" type="button" variant="ghost" disabled={rule.locked} onClick={() => onChange(null)}>Cancel</Button>
            <Button size="sm" type="submit" disabled={rule.locked} variant="primary" loading={saving === 'schema'}>Save schema</Button>
          </div>
        ) : filtered && <Button type="button" size="sm" onClick={() => setFilters({})}>Clear filters</Button>}
        <div className={fieldTableFrame} key={editor ? 'edit' : 'view'}>
          <table className={fieldTableStyle} ref={table} aria-label="Task field schemas">
            <thead className={fieldTableHeader}><tr>
              <FieldHeaders values={editor ? undefined : values} filters={filters}
                onFilter={(key, selected) => setFilters({ ...filters, [key]: selected })} />
              <th scope="col" className="text-right"><ColumnHeaderLabel label="Actions" description={FIELD_COLUMN_HELP.actions} align="right" /></th>
            </tr></thead>
            <tbody>
              {editor ? editor.fields.map((field, index) => (
                <tr className={rowStyle} key={index}>
                  {index === 0 && <td rowSpan={editor.fields.length} className="font-mono text-amber-300">{editor.task_type ?? 'default'}</td>}
                  <EditableField field={field} index={index} role={rule.cell(editor.task_type, field)}
                    change={patch => onChange({ ...editor, fields: editor.fields.map((f, i) => i === index ? { ...f, ...patch } : f) })}
                    remove={() => onChange({ ...editor, fields: editor.fields.filter((_, i) => i !== index) })} />
                </tr>
              )) : visible.map(({ schema, fields, scope: taskType, rows: allRows }) => {
                const scope = taskType ?? 'default';
                const rows = fields.length ? fields : [null];
                return rows.map((row, index) => (
                  <tr key={`${taskType ?? "base"}-${index}`} className={rowStyle}>
                    {index === 0 && <td rowSpan={rows.length}>
                      <span className="font-mono text-amber-300">{scope}</span>
                      <div className="mt-1 text-slate-400">{fields.length}{fields.length < allRows.length && ' of ' + allRows.length} {allRows.length === 1 ? 'field' : 'fields'}</div>
                    </td>}
                    {row ? <FieldCells field={row.field} inherited={row.inherited} role={rule.cell(taskType, row.field)} requiredByRule={rule.required(taskType, row.field)} /> : <td colSpan={8}>No fields configured.</td>}
                    {index === 0 && <td rowSpan={rows.length}>
                      {schema && <div className="flex justify-end gap-1">
                        <button type="button" disabled={rule.locked} aria-label={`Edit ${scope} schema`} title="Edit task field schema" className={TABLE_EDIT_ACTION_CLASS}
                          onClick={() => onChange({ id: schema.id, task_type: schema.task_type, fields: schema.schema.fields })}>
                          <Pencil className="h-3.5 w-3.5" />
                        </button>
                        <button type="button" disabled={!!saving || rule.locked} aria-label={`Delete ${scope} schema`} title="Delete task field schema"
                          onClick={() => onDelete(schema)} className={TABLE_DELETE_ACTION_CLASS}><Trash2 className="h-3.5 w-3.5" /></button>
                      </div>}
                    </td>}
                  </tr>
                ));
              })}
              {(editor ? !editor.fields.length : !visible.length) && <tr><td colSpan={10} className="text-sm text-slate-400">
                {editor ? 'No fields. Add a field or save an empty schema.' : filtered ? 'No task fields match the current filters.' : 'No task field schemas configured yet.'}
              </td></tr>}
            </tbody>
          </table>
        </div>
      </fieldset>
    </form>
  );
}
