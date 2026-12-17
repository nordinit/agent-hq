import { useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { api, type Workflow, type WorkflowTypeConfig } from '@/lib/api';
import { resolvedFieldRows } from '@/lib/taskFieldSchema';
import { FieldCells, FieldHeaders, fieldTableFrame, fieldTableHeader, fieldTableStyle } from './TaskFieldsSection';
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

export function TaskUniquenessSection({ definition }: { definition: WorkflowTypeConfig }) {
  const [workflows, setWorkflows] = useState<Workflow[]>([]);
  const [workflow, setWorkflow] = useState('');
  const [type, setType] = useState('');
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    api.getWorkflows(undefined, true).then(rows => {
      if (active) setWorkflows(rows.filter(w => w.workflow_type === definition.key));
    }).catch(err => { if (active) setError(message(err)); });
    return () => { active = false; };
  }, [definition.key]);

  return (
    <section className="space-y-4 rounded-xl border border-slate-800 p-4 text-sm text-slate-300">
      <div className="space-y-1">
        <h3 className="font-semibold text-white">Unique task fields</h3>
        <p>Choose one workflow and task type. The rule covers every status, including closed tasks.</p>
      </div>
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
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="grid gap-1">Workflow
          <select className={selectClass} value={workflow} onChange={e => setWorkflow(e.target.value)}>
            <option value="">Choose workflow</option>
            {workflows.map(w => <option key={w.id} value={w.id}>{w.project_name || 'Project #' + w.project_id} / {w.name} (#{w.id})</option>)}
          </select>
        </label>
        <label className="grid gap-1">Task type
          <select className={selectClass} value={type} onChange={e => setType(e.target.value)}>
            <option value="">Choose task type</option>
            {definition.task_types.map(t => t.task_type && <option key={t.task_type}>{t.task_type}</option>)}
          </select>
        </label>
      </div>
      {error && <p role="alert" className="text-red-300">{error}</p>}
      {workflow && type && <RuleEditor key={JSON.stringify([workflow, type, definition.field_schemas])}
        rows={resolvedFieldRows(definition.field_schemas, type)}
        endpoint={`/api/v1/workflows/${workflow}/task-uniqueness/${encodeURIComponent(type)}`} />}
    </section>
  );
}

function RuleEditor({ endpoint, rows }: { endpoint: string; rows: ReturnType<typeof resolvedFieldRows> }) {
  const [config, setConfig] = useState<Config>();
  const [draft, setDraft] = useState<Selection>({ key_fields: [], check_fields: [] });
  const [preview, setPreview] = useState<Preview>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);
  useEffect(() => {
    let active = true;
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
  if (!config) return error ? <p role="alert" className="text-red-300">{error}</p> : <p>Loading rule…</p>;
  if (!rows.length) return <p>No fields yet. Add fields under Field schemas before setting a rule.</p>;
  const eligible = new Set(config.fields.map(field => field.key));
  const disable = draft.key_fields.length === 0;
  const invalid = disable && draft.check_fields.length > 0;
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-x-6 gap-y-1">
        <p>Saved key · <code className="text-amber-300">{config.key_fields.join(' + ') || 'Disabled'}</code></p>
        <p>Saved checks · <code className="text-sky-300">{config.check_fields.join(', ') || 'None'}</code></p>
      </div>
      <div className={fieldTableFrame}>
        <table className={fieldTableStyle} aria-label="Resolved task fields and uniqueness roles">
          <thead className={fieldTableHeader}><tr>
            <th scope="col">Uniqueness</th>
            <FieldHeaders />
          </tr></thead>
          <tbody>
            {rows.map(({ field, scope }) => (
              <tr key={field.key} className="border-b border-slate-700/60 align-top last:border-0">
                <td>
                  {eligible.has(field.key) ? (
                    <select disabled={busy} aria-label={`Uniqueness for ${field.key}`}
                      className={selectClass} onChange={e => choose(field.key, e.target.value)}
                      value={draft.key_fields.includes(field.key) ? 'key_fields' : draft.check_fields.includes(field.key) ? 'check_fields' : ''}>
                      <option value="">Unused</option>
                      <option value="key_fields" disabled={draft.key_fields.length >= 8 && !draft.key_fields.includes(field.key)}>Unique key</option>
                      <option value="check_fields" disabled={draft.check_fields.length >= 8 && !draft.check_fields.includes(field.key)}>Check on reuse</option>
                    </select>
                  ) : <span className="text-slate-400">Ineligible type</span>}
                </td>
                <td className="font-mono text-amber-300">{scope}</td>
                <FieldCells field={field} requiredByRule={draft.key_fields.includes(field.key) || draft.check_fields.includes(field.key)} />
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="text-xs text-slate-400">“By rule” means your selection requires a field that the shared schema leaves optional.
        Text, select, number and checkbox fields are eligible.</p>
      {invalid && <p role="alert" className="text-amber-300">Choose a unique key or clear all checks to disable the rule.</p>}
      {error && <p role="alert" className="text-red-300">{error}</p>}
      {saved && <p role="status" className="text-emerald-300">Rule saved.</p>}
      {preview && <div role="status" className="space-y-1">
        <p>{preview.task_count} tasks · {preview.invalid_count} invalid · {preview.duplicate_groups} duplicate groups · {preview.inconsistent_groups} inconsistent groups</p>
        {!preview.can_apply && <p className="text-amber-300">Resolve conflicts before applying. Check tasks {preview.example_ids.map(id => '#' + id).join(', ')}.</p>}
        {disable && <p>Disabling allows duplicate tasks and stops reuse. Existing tasks will be preserved.</p>}
      </div>}
      <div className="flex gap-2">
        <Button size="sm" variant="secondary" disabled={busy || invalid || (disable && !config.key_fields.length)}
          onClick={() => submit(false)}>Preview changes</Button>
        {preview?.can_apply && <Button size="sm" variant={disable ? 'danger' : 'primary'} disabled={busy} onClick={() => submit(true)}>{disable ? 'Disable rule' : 'Apply rule'}</Button>}
      </div>
    </div>
  );
}
