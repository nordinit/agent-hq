import { useEffect, useState, type ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import type { CustomFieldDefinition, WorkflowTypeConfig } from '@/lib/api';
import { apiFetch } from '@/lib/api/http';
import type { FieldSchemaForm } from '@/lib/taskFieldSchema';

type Selection = { task_type: string; key_fields: string[]; check_fields: string[] };
type Preview = {
  workflow_count: number;
  task_count: number;
  invalid_count: number;
  duplicate_groups: number;
  inconsistent_groups: number;
  example_ids: number[];
  preview_token: string;
  can_apply: boolean;
};

export type TableRule = {
  locked: boolean;
  required: (scope: string | null, field: CustomFieldDefinition) => boolean;
  cell: (scope: string | null, field: CustomFieldDefinition) => ReactNode;
};

const message = (err: unknown) => err instanceof Error ? err.message : 'Could not load uniqueness rules.';

export function TaskFieldRules({ definition, editor, children }: {
  definition: WorkflowTypeConfig; editor: FieldSchemaForm | null; children: (rule: TableRule) => ReactNode;
}) {
  const base = `/api/v1/workflows/types/${encodeURIComponent(definition.key)}/task-uniqueness`;
  const [rules, setRules] = useState<Selection[]>();
  const [draft, setDraft] = useState<Selection>();
  const [preview, setPreview] = useState<Preview>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);
  useEffect(() => {
    let active = true;
    apiFetch<Selection[]>(base).then(data => {
      if (active) setRules(data);
    }).catch(err => { if (active) setError(message(err)); });
    return () => { active = false; };
  }, [base]);

  function selection(type: string) {
    return draft?.task_type === type ? draft : rules?.find(rule => rule.task_type === type);
  }

  function choose(type: string, key: string, role: string) {
    const current = selection(type);
    const update = (name: 'key_fields' | 'check_fields') => {
      const fields = (current?.[name] ?? []).filter(k => k !== key);
      return role === name ? [...fields, key] : fields;
    };
    const next = { task_type: type, key_fields: update('key_fields'), check_fields: update('check_fields') };
    const original = rules?.find(rule => rule.task_type === type);
    const unchanged = next.key_fields.join() === (original?.key_fields ?? []).join()
      && next.check_fields.join() === (original?.check_fields ?? []).join();
    setDraft(unchanged ? undefined : next);
    setPreview(undefined);
    setSaved(false);
    setError('');
  }

  async function submit(apply: boolean) {
    if (!draft || !rules) return;
    const { task_type, key_fields, check_fields } = draft;
    const endpoint = base + '/' + encodeURIComponent(task_type);
    setBusy(true);
    setError('');
    try {
      if (apply && preview?.can_apply) {
        await apiFetch(endpoint, { method: 'PUT', body: JSON.stringify({ key_fields, check_fields, preview_token: preview.preview_token }) });
        setRules([...rules.filter(r => r.task_type !== task_type), draft]);
        setPreview(undefined);
        setDraft(undefined);
        setSaved(true);
      } else {
        setPreview(await apiFetch<Preview>(endpoint + '/preview', { method: 'POST', body: JSON.stringify({ key_fields, check_fields }) }));
      }
    } catch (err) {
      setPreview(undefined);
      setError(message(err));
    } finally {
      setBusy(false);
    }
  }

  function cell(scope: string | null, field: CustomFieldDefinition) {
    if (!scope) return <span className="text-slate-400">Per task type</span>;
    if (!['number', 'select', 'text', 'checkbox'].includes(field.type ?? 'text')) return 'Ineligible type';
    if (editor) {
      const original = definition.field_schemas.find(s => s.id === editor.id);
      if (original?.task_type !== scope || !original.schema.fields.some(f => f.key === field.key && f.type === field.type)) return 'Save field first';
    }
    if (!definition.task_types.some(t => t.task_type === scope)) return 'Configure task type first';
    if (!rules) return error ? 'Unavailable' : 'Loading…';
    const rule = selection(scope);
    const key = rule?.key_fields.includes(field.key);
    const check = rule?.check_fields.includes(field.key);
    return (
      <select disabled={busy || (!!draft && draft.task_type !== scope)} aria-label={`Uniqueness for ${scope} / ${field.key}`}
        className={`w-36 rounded-md border bg-slate-950 px-2 py-1.5 text-xs disabled:opacity-50 ${key ? 'border-amber-500/50 text-amber-300' : check ? 'border-sky-500/50 text-sky-300' : 'border-slate-700 text-slate-300'}`}
        value={key ? 'key_fields' : check ? 'check_fields' : ''} onChange={e => choose(scope, field.key, e.target.value)}>
        <option value="">Unused</option>
        <option value="key_fields" disabled={!!rule && rule.key_fields.length >= 8 && !key}>Unique key</option>
        <option value="check_fields" disabled={!!rule && rule.check_fields.length >= 8 && !check}>Check on reuse</option>
      </select>
    );
  }

  const disable = draft?.key_fields.length === 0;
  const invalid = disable && !!draft?.check_fields.length;
  return (
    <div className="space-y-3 text-sm text-slate-300">
      {children({ locked: busy || !!draft, cell, required: (scope, field) => {
        const rule = scope ? selection(scope) : undefined;
        return !!rule && (rule.key_fields.includes(field.key) || rule.check_fields.includes(field.key));
      } })}
      {error && <p role="alert" className="text-red-300">{error}</p>}
      {saved && <p role="status" className="text-emerald-300">Rule saved.</p>}
      {draft && <>
        <p>Changes for <strong>{definition.name} / {draft.task_type}</strong> apply to every workflow of this type. Each workflow checks its own tasks, including closed tasks.</p>
        {invalid && <p role="alert" className="text-amber-300">Choose a unique key or clear all checks to disable the rule.</p>}
        {preview && <div role="status" className="space-y-1">
          <p>{preview.workflow_count} workflows · {preview.task_count} tasks · {preview.invalid_count} invalid · {preview.duplicate_groups} duplicate groups · {preview.inconsistent_groups} inconsistent groups</p>
          {!preview.can_apply && <p className="text-amber-300">Resolve conflicts before applying. Check tasks {preview.example_ids.map(id => '#' + id).join(', ')}.</p>}
          {disable && <p>Disabling allows duplicate tasks and stops reuse. Existing tasks will be preserved.</p>}
        </div>}
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => {
            setDraft(undefined);
            setPreview(undefined);
            setError('');
          }}>Discard rule changes</Button>
          <Button size="sm" disabled={busy || invalid} onClick={() => submit(false)}>Preview changes</Button>
          {preview?.can_apply && <Button size="sm" variant={disable ? 'danger' : 'primary'} disabled={busy} onClick={() => submit(true)}>{disable ? 'Disable rule' : 'Apply rule'}</Button>}
        </div>
      </>}
    </div>
  );
}
