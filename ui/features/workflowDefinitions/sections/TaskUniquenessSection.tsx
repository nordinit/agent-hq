import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import { api, type CustomFieldDefinition, type Workflow, type WorkflowTypeConfig } from '@/lib/api';
import { resolvedFieldRows, type FieldSchemaForm } from '@/lib/taskFieldSchema';
import { apiFetch } from '@/lib/api/http';

type Selection = { key_fields: string[]; check_fields: string[] };
type Config = Selection & { fields: { key: string; label: string }[] };
type Preview = {
  task_count: number;
  invalid_count: number;
  duplicate_groups: number;
  inconsistent_groups: number;
  example_ids: number[];
  preview_token: string;
  can_apply: boolean;
};
const selectClass = 'min-w-0 max-w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-sm text-white';
const message = (err: unknown) => err instanceof Error ? err.message : 'Could not load task uniqueness.';

export type TableRule = {
  taskType: string;
  locked: boolean;
  includes: (scope: string | null, field: CustomFieldDefinition) => boolean;
  required: (scope: string | null, field: CustomFieldDefinition) => boolean;
  cell: (scope: string | null, field: CustomFieldDefinition) => ReactNode;
};
type Table = (rule: TableRule) => ReactNode;

export function TaskUniquenessSection({ definition, editor, header, children }: {
  definition: WorkflowTypeConfig; editor: FieldSchemaForm | null; header: Table; children: Table;
}) {
  const [workflows, setWorkflows] = useState<Workflow[]>([]);
  const [workflow, setWorkflow] = useState('');
  const [type, setType] = useState('');
  const [error, setError] = useState('');
  const workflowSelect = useRef<HTMLSelectElement>(null);
  const typeSelect = useRef<HTMLSelectElement>(null);
  const types = definition.task_types.flatMap(t => t.task_type ? [t.task_type] : []);
  const editingType = editor?.id ? definition.field_schemas.find(s => s.id === editor.id)?.task_type : null;
  const taskType = editingType || type;
  const endpoint = workflow && taskType && types.includes(taskType)
    ? `/api/v1/workflows/${workflow}/task-uniqueness/${encodeURIComponent(taskType)}` : '';
  useEffect(() => {
    let active = true;
    api.getWorkflows(undefined, true).then(rows => {
      if (!active) return;
      const matches = rows.filter(w => w.workflow_type === definition.key);
      setWorkflows(matches);
      if (matches.length === 1) setWorkflow(String(matches[0].id));
    }).catch(err => { if (active) setError(message(err)); });
    return () => { active = false; };
  }, [definition.key]);

  function selectScope(scope: string | null) {
    if (scope && types.includes(scope)) {
      setType(scope);
      if (workflow) return;
    }
    const select = !workflow ? workflowSelect.current : typeSelect.current;
    select?.focus();
    select?.scrollIntoView({ block: 'nearest' });
    // Some embedded browsers only allow focus on native selects.
    try { select?.showPicker?.(); } catch { /* The focused select stays keyboard accessible. */ }
  }

  return (
    <RuleEditor key={JSON.stringify([endpoint, definition.field_schemas])} endpoint={endpoint}
      definition={definition} taskType={taskType} workflow={workflow} selectScope={selectScope} editor={editor}>
      {rule => <>
        {header(rule)}
        <section className="space-y-3 rounded-xl border border-slate-700/60 bg-slate-900/50 p-4 text-sm text-slate-300">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="font-semibold text-white">Unique task fields</h3>
            <span className="text-xs text-slate-400">Rules apply to one workflow and task type, including closed tasks.</span>
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="grid min-w-0 gap-1">Workflow
              <select className={selectClass} ref={workflowSelect} disabled={rule.locked}
                value={workflow} onChange={e => setWorkflow(e.target.value)}>
                <option value="">Choose workflow</option>
                {workflows.map(w => <option key={w.id} value={w.id}>{w.project_name || 'Project #' + w.project_id} / {w.name} (#{w.id})</option>)}
              </select>
            </label>
            <label className="grid min-w-0 gap-1">Task type
              <select className={selectClass} ref={typeSelect} disabled={rule.locked || !!editingType}
                value={taskType} onChange={e => setType(e.target.value)}>
                <option value="">All task types</option>
                {types.map(t => <option key={t}>{t}</option>)}
              </select>
            </label>
          </div>
          <p>Choose a workflow and task type, then select <strong className="text-amber-300">Unique key</strong> or <strong className="text-sky-300">Check on reuse</strong> in the Uniqueness column.</p>
          <p className="text-xs text-slate-400">Default fields are shared. A task type can override a default with the same code. Select All task types to see every schema.</p>
          <details className="space-y-3">
            <summary className="cursor-pointer text-sm font-medium text-slate-200">How do unique keys and reuse checks work?</summary>
            <dl className="grid gap-4 sm:grid-cols-2">
              <div className="border-l-2 border-amber-400/70 pl-3">
                <dt className="font-semibold text-amber-300">Unique key</dt>
                <dd>Which task is this? All key fields together identify one task. If any key value differs, a new task can be created.</dd>
              </div>
              <div className="border-l-2 border-sky-400/70 pl-3">
                <dt className="font-semibold text-sky-300">Check on reuse</dt>
                <dd>Is it safe to reuse this task? When the key matches, every check must also match. A mismatch blocks the request and leaves the task unchanged.</dd>
              </div>
            </dl>
            <details className="rounded-lg bg-slate-950/50 px-3 py-2">
              <summary className="cursor-pointer font-medium text-slate-200">Example · One ticket, two accounts</summary>
              <p className="mt-3">Ticket 500 already belongs to account A. Ticket number is the unique key and account is checked on reuse.</p>
              <table className="my-2 w-full text-left text-xs [&_td]:py-1.5 [&_th]:py-1.5 [&_th]:pr-3">
                <thead className="text-slate-400"><tr><th>Ticket</th><th>Account</th><th>Result when reuse is requested</th></tr></thead>
                <tbody className="divide-y divide-slate-700">
                  <tr><td>500</td><td>A</td><td>Reuse the existing task, even if closed.</td></tr>
                  <tr><td>500</td><td>B</td><td>Reject the conflict. No task is created or changed.</td></tr>
                  <tr><td>501</td><td>A</td><td>Create a new task for the new ticket.</td></tr>
                </tbody>
              </table>
              <p>If you make both fields part of the key, ticket 500 can have a separate task for each account.</p>
            </details>
            <p className="text-xs text-slate-400">Both roles require a value at creation and lock it afterward. Choose up to eight fields per role.
              By default, duplicates are rejected. Callers can request reuse with <code>on_duplicate=&quot;reuse&quot;</code>.</p>
          </details>
          {error && <p role="alert" className="text-red-300">{error}</p>}
        </section>
        {children(rule)}
      </>}
    </RuleEditor>
  );
}

function RuleEditor({ endpoint, definition, taskType, workflow, selectScope, editor, children }: {
  endpoint: string; definition: WorkflowTypeConfig; taskType: string; workflow: string;
  selectScope: (scope: string | null) => void; editor: FieldSchemaForm | null; children: Table;
}) {
  const [config, setConfig] = useState<Config>();
  const [draft, setDraft] = useState<Selection>({ key_fields: [], check_fields: [] });
  const [preview, setPreview] = useState<Preview>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);
  useEffect(() => {
    let active = true;
    if (!endpoint) return;
    apiFetch<Config>(endpoint).then(data => {
      if (!active) return;
      setConfig(data);
      setDraft({ key_fields: data.key_fields, check_fields: data.check_fields });
    }).catch(err => { if (active) setError(message(err)); });
    return () => { active = false; };
  }, [endpoint]);

  function choose(key: string, role: string) {
    setSaved(false);
    setError('');
    setPreview(undefined);
    const update = (name: keyof Selection) => role === name ? [...draft[name], key] : draft[name].filter(k => k !== key);
    setDraft({ key_fields: update('key_fields'), check_fields: update('check_fields') });
  }
  async function submit(apply: boolean) {
    setBusy(true);
    setSaved(false);
    setError('');
    try {
      if (apply && preview) {
        await apiFetch(endpoint, { method: 'PUT', body: JSON.stringify({ ...draft, preview_token: preview.preview_token }) });
        setConfig(current => current && { ...current, ...draft });
        setPreview(undefined);
        setSaved(true);
      } else {
        setPreview(await apiFetch<Preview>(endpoint + '/preview', { method: 'POST', body: JSON.stringify(draft) }));
      }
    } catch (err) {
      setPreview(undefined);
      setError(message(err));
    } finally {
      setBusy(false);
    }
  }
  const resolved = new Map(resolvedFieldRows(definition.field_schemas, taskType).map(row => [row.field.key, row]));
  const eligible = new Set(config?.fields.map(field => field.key));
  const disable = draft.key_fields.length === 0;
  const invalid = disable && draft.check_fields.length > 0;
  const dirty = !!config && (config.key_fields.join() !== draft.key_fields.join() || config.check_fields.join() !== draft.check_fields.join());
  const includes = (scope: string | null, field: CustomFieldDefinition) =>
    !taskType || resolved.get(field.key)?.scope === (scope ?? 'default');
  function cell(scope: string | null, field: CustomFieldDefinition) {
    if (!['number', 'select', 'text', 'checkbox'].includes(field.type ?? 'text')) return 'Ineligible type';
    const original = definition.field_schemas.find(s => s.task_type === scope)?.schema.fields.find(f => f.key === field.key);
    if (!original || original.type !== field.type || (editor && !editor.id)) return 'Save field first';
    if (!includes(scope, field)) return 'Overridden';
    if (scope && !definition.task_types.some(t => t.task_type === scope)) return 'Configure task type first';
    if (!endpoint) return (
      <button type="button" className="whitespace-nowrap text-left text-amber-300 hover:underline"
        onClick={() => selectScope(scope)}>{workflow ? 'Choose task type' : 'Choose workflow'}</button>
    );
    if (!config) return error ? 'Unavailable' : 'Loading…';
    if (!eligible.has(field.key)) return 'Ineligible type';
    const key = draft.key_fields.includes(field.key);
    const check = draft.check_fields.includes(field.key);
    return (
      <select disabled={busy} aria-label={`Uniqueness for ${field.key}`}
        className={`w-36 rounded-md border bg-slate-950 px-2 py-1.5 text-xs ${key ? 'border-amber-500/50 text-amber-300' : check ? 'border-sky-500/50 text-sky-300' : 'border-slate-700 text-slate-300'}`}
        value={key ? 'key_fields' : check ? 'check_fields' : ''} onChange={e => choose(field.key, e.target.value)}>
        <option value="">Unused</option>
        <option value="key_fields" disabled={draft.key_fields.length >= 8 && !key}>Unique key</option>
        <option value="check_fields" disabled={draft.check_fields.length >= 8 && !check}>Check on reuse</option>
      </select>
    );
  }

  return (
    <div className="space-y-3 text-sm text-slate-300">
      {children({ taskType, locked: busy || dirty, includes, cell,
        required: (scope, field) => includes(scope, field) && (draft.key_fields.includes(field.key) || draft.check_fields.includes(field.key)),
      })}
      {config && <>
        <div className="flex flex-wrap items-center gap-x-6 gap-y-1">
          <p>Saved key · <code className="text-amber-300">{config.key_fields.join(' + ') || 'Disabled'}</code></p>
          <p>Saved checks · <code className="text-sky-300">{config.check_fields.join(', ') || 'None'}</code></p>
        </div>
        <p className="text-xs text-slate-400">“By rule” marks an optional field required by this rule. Only saved text, select, number and checkbox fields are eligible.</p>
      </>}
      {dirty && <p className="text-amber-300">Preview and apply the rule or discard your rule changes before saving a schema or switching scope.</p>}
      {invalid && <p role="alert" className="text-amber-300">Choose a unique key or clear all checks to disable the rule.</p>}
      {error && <p role="alert" className="text-red-300">{error}</p>}
      {saved && <p role="status" className="text-emerald-300">Rule saved.</p>}
      {preview && <div role="status" className="space-y-1">
        <p>{preview.task_count} tasks · {preview.invalid_count} invalid · {preview.duplicate_groups} duplicate groups · {preview.inconsistent_groups} inconsistent groups</p>
        {!preview.can_apply && <p className="text-amber-300">Resolve conflicts before applying. Check tasks {preview.example_ids.map(id => '#' + id).join(', ')}.</p>}
        {disable && <p>Disabling allows duplicate tasks and stops reuse. Existing tasks will be preserved.</p>}
      </div>}
      {config && <div className="flex flex-wrap gap-2">
        {dirty && <Button size="sm" variant="ghost" disabled={busy} onClick={() => {
          setDraft({ key_fields: config.key_fields, check_fields: config.check_fields });
          setPreview(undefined);
          setError('');
        }}>Discard rule changes</Button>}
        <Button size="sm" variant="secondary" disabled={busy || invalid || (disable && !config.key_fields.length)}
          onClick={() => submit(false)}>Preview changes</Button>
        {preview?.can_apply && <Button size="sm" variant={disable ? 'danger' : 'primary'} disabled={busy} onClick={() => submit(true)}>{disable ? 'Disable rule' : 'Apply rule'}</Button>}
      </div>}
    </div>
  );
}
