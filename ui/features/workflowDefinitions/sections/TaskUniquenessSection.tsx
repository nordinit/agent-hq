import { useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { api, type Workflow, type WorkflowTypeConfig } from '@/lib/api';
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
const selectClass = 'rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-sm text-white';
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
      <h3 className="font-semibold text-white">Unique task fields</h3>
      <p>Choose a workflow and task type. A unique key identifies one task across all statuses, including closed tasks.
        Selected fields become required and read-only after creation. Check fields must also match when reusing a task.</p>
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
        endpoint={`/api/v1/workflows/${workflow}/task-uniqueness/${encodeURIComponent(type)}`} />}
    </section>
  );
}

function RuleEditor({ endpoint }: { endpoint: string }) {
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
  if (!config.fields.length) return <p>Add text, number, select or checkbox fields to configure a key.</p>;
  const disable = draft.key_fields.length === 0;
  return (
    <div className="space-y-3">
      <p>Current key · {config.key_fields.join(' + ') || 'Disabled'} · Check on reuse · {config.check_fields.join(', ') || 'None'}</p>
      <div className="grid gap-2 md:grid-cols-2">
        {config.fields.map(({ key, label }) => (
          <label key={key} className="flex items-center justify-between gap-2 rounded-lg bg-slate-950/50 p-2">
            <span>{label} <span className="block text-xs text-slate-400">{key}</span></span>
            <select disabled={busy} className={selectClass} onChange={e => choose(key, e.target.value)}
              value={draft.key_fields.includes(key) ? 'key_fields' : draft.check_fields.includes(key) ? 'check_fields' : ''}>
              <option value="">Unused</option>
              <option value="key_fields">Unique key</option>
              <option value="check_fields">Check on reuse</option>
            </select>
          </label>
        ))}
      </div>
      {error && <p role="alert" className="text-red-300">{error}</p>}
      {saved && <p role="status" className="text-emerald-300">Rule saved.</p>}
      {preview && <div role="status" className="space-y-1">
        <p>{preview.task_count} tasks · {preview.invalid_count} invalid · {preview.duplicate_groups} duplicate groups · {preview.inconsistent_groups} inconsistent groups</p>
        {!preview.can_apply && <p className="text-amber-300">Resolve conflicts before applying. Check tasks {preview.example_ids.map(id => '#' + id).join(', ')}.</p>}
        {disable && <p>Disabling allows duplicate tasks and stops reuse. Existing tasks will be preserved.</p>}
      </div>}
      <div className="flex gap-2">
        <Button size="sm" variant="secondary" disabled={busy || (disable && (!config.key_fields.length || !!draft.check_fields.length))}
          onClick={() => submit(false)}>Preview changes</Button>
        {preview?.can_apply && <Button size="sm" disabled={busy} onClick={() => submit(true)}>{disable ? 'Disable rule' : 'Apply rule'}</Button>}
      </div>
    </div>
  );
}
