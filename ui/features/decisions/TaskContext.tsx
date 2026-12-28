'use client';

import { useEffect, useId, useState } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { apiFetch } from '@/lib/api/http';
import { decisionsApi, type RequestOptions } from './decisions';

type Notes = 'none' | 'recent' | 'all';
const defaults = {
  title_description: true, status: true, notes: 'none' as Notes,
  run_summaries: false, attachments: false, related_tasks: false, requests: false,
};
const labels = {
  title_description: 'Title and description excerpt',
  status: 'Task status',
  run_summaries: 'Previous run summaries',
  attachments: 'Attachment names and details',
  related_tasks: 'Related tasks in this workflow',
  requests: 'Previous requests and responses',
};
const fields = Object.keys(labels) as (keyof typeof labels)[];
type Preview = {
  bytes: number;
  digest: string;
  context: {
    task: number;
    title?: string;
    description?: string;
    status?: string;
    notes?: { id: number; author: string; created_at: string; content: string }[];
    run_summaries?: { id: number; status: string; task_outcome: string | null; summary: string }[];
    attachments?: { id: number; filename: string; mime_type: string; size: number }[];
    related_tasks?: { source_task_id: number; target_task_id: number; relationship_type_key: string; title: string; status: string }[];
    requests?: { id: number; kind: string; prompt: string; action: string | null; response: string | null }[];
  };
};

export function useTaskContext(taskId: number, available: boolean) {
  const [enabled, setEnabled] = useState(true);
  const [expanded, setExpanded] = useState(false);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [selection, select] = useState(defaults);
  const [revision, setRevision] = useState(0);
  const [result, setResult] = useState<{ key: string; preview?: Preview; error?: string }>();
  const active = available && enabled;
  const empty = selection.notes === 'none' && !fields.some(field => selection[field]);
  const body = active && !empty ? JSON.stringify(selection) : '';
  const key = taskId + '/' + revision + '/' + body;
  const current = result?.key === key ? result : undefined;
  const preview = current?.preview;
  useEffect(() => {
    if (!body) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      apiFetch<Preview>(decisionsApi + '/task/' + taskId + '/context-preview', {
        method: 'POST', body, signal: controller.signal, cache: 'no-store',
      }).then(data => {
        if (!controller.signal.aborted) setResult({ key, preview: data });
      }).catch(e => {
        if (!controller.signal.aborted) setResult({ key, error: e instanceof Error ? e.message : 'Preview unavailable.' });
      });
    }, 150);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [body, key, taskId]);

  function refresh() {
    setRevision(value => value + 1);
    setExpanded(true);
    setPreviewOpen(true);
  }
  function reset() {
    setEnabled(true);
    setExpanded(false);
    setPreviewOpen(false);
    select(defaults);
    setRevision(value => value + 1);
  }
  return {
    enabled, setEnabled, expanded, setExpanded, selection, select, reset, refresh, preview, previewOpen, setPreviewOpen,
    error: empty ? 'Select at least one field or turn off task context.' : current?.error,
    ready: !active || !!preview,
    request: active ? { include_context: true, context_options: selection, context_digest: preview?.digest }
      : { include_context: false },
  };
}

function PreviewContent({ context: c }: { context: Preview['context'] }) {
  const groups = [
    ['Notes', c.notes?.map(n => '#' + n.id + ' · ' + n.author + ' · ' + n.created_at + '\n' + n.content)],
    ['Run summaries', c.run_summaries?.map(r => ['#' + r.id, r.status, r.task_outcome].filter(Boolean).join(' · ') + '\n' + r.summary)],
    ['Attachments', c.attachments?.map(a => ['#' + a.id, a.filename, a.mime_type, a.size + ' bytes'].filter(Boolean).join(' · '))],
    ['Related tasks', c.related_tasks?.map(r =>
      '#' + r.source_task_id + ' → #' + r.target_task_id + ' · ' + r.relationship_type_key + ' · ' + r.title + ' · ' + r.status)],
    ['Previous requests', c.requests?.map(r =>
      '#' + r.id + ' · ' + r.kind + ' · ' + (r.action || 'pending') + '\n' + r.prompt + (r.response ? '\n' + r.response : ''))],
  ] as const;
  return (
    <div tabIndex={0} role="region" aria-label="Shared task context" className="mt-2 max-h-64 space-y-2 overflow-y-auto rounded-md bg-slate-950 p-3 whitespace-pre-wrap [overflow-wrap:anywhere]">
      <p className="font-medium text-slate-100">Task #{c.task}{c.status && ' · ' + c.status}{c.title && ' · ' + c.title}</p>
      {c.description && <p>{c.description}</p>}
      {groups.map(([label, rows]) => rows && <div key={label} className="space-y-1.5">
        <p className="font-medium text-slate-400">{label} ({rows.length})</p>
        {rows.map((row, i) => <p key={i} className="border-l border-slate-700 pl-2">{row}</p>)}
      </div>)}
    </div>
  );
}

export function TaskContext({ state, access, pending, work }: {
  state: ReturnType<typeof useTaskContext>;
  access: RequestOptions['context_access'];
  pending: boolean;
  work: boolean;
}) {
  const id = useId();
  const { enabled, expanded, selection, preview, error } = state;
  const count = preview?.context.notes?.length;
  const field = (key: keyof typeof labels) => (
    <label key={key} className="flex items-start gap-2">
      <input className="mt-0.5 accent-amber-400" type="checkbox" checked={selection[key]}
        onChange={e => state.select({ ...selection, [key]: e.target.checked })} />
      {labels[key]}
    </label>
  );
  return (
    <fieldset disabled={pending} className="min-w-0 space-y-1.5 rounded-lg border border-slate-700/80 px-3 py-2">
      <div className="flex flex-wrap items-center justify-between gap-x-2">
        <label className="flex items-center gap-2 font-medium text-slate-100">
          <input type="checkbox" checked={enabled} className="accent-amber-400"
            onChange={e => state.setEnabled(e.target.checked)} />
          Include task context
        </label>
        {enabled && <button type="button" aria-expanded={expanded} aria-controls={id}
          onClick={() => state.setExpanded(!expanded)} className="inline-flex items-center gap-1 py-1 text-amber-300 hover:underline">
          {expanded ? 'Collapse' : 'Customize'}
          {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
        </button>}
      </div>
      {enabled && <>
        {!expanded && <p className="text-slate-400">
          {[...fields.filter(k => selection[k]).map(k => labels[k]),
            selection.notes === 'recent' ? 'Recent notes' : selection.notes === 'all' ? 'All notes' : ''].filter(Boolean).join(' · ')}
        </p>}
        <div id={id} hidden={!expanded} className="space-y-2 py-1">
          {field('title_description')}
          {field('status')}
          <fieldset className="min-w-0">
            <legend className="mb-1 text-slate-400">Task notes</legend>
            <div className="flex flex-wrap gap-1">
              {(['none', 'recent', 'all'] as const).map(mode =>
                <label key={mode} className="cursor-pointer">
                  <input className="peer sr-only" type="radio" name="notes" checked={selection.notes === mode}
                    onChange={() => state.select({ ...selection, notes: mode })} />
                  <span className="block rounded-md border border-slate-700 px-2.5 py-1.5 hover:border-slate-500 peer-checked:border-amber-400/60 peer-checked:bg-amber-400/10 peer-checked:text-amber-200 peer-focus-visible:ring-2">
                    {{ none: 'None', recent: 'Recent (last 6)', all: 'All notes' }[mode]}
                  </span>
                </label>)}
            </div>
            {selection.notes === 'all' && <p className="mt-1 text-slate-400">Long histories can increase token use. Total context is limited to 192 KiB.</p>}
          </fieldset>
          {access?.run_summaries && field('run_summaries')}
          {access?.attachments && field('attachments')}
          {field('related_tasks')}
          {field('requests')}
          <p className="text-slate-400">
            {selection.title_description && 'Includes up to 500 title and 4,000 description characters. '}
            {selection.attachments && 'File contents stay on the source task. '}
            {!work && 'The agent receives this snapshot with your question.'}
          </p>
        </div>
        {work && <p className="text-slate-400">Anyone who can read the linked task can see this context.</p>}
        {error ? <p role="alert" className="text-amber-300">{error}{' '}
          <button type="button" className="underline" onClick={state.refresh}>Review selection</button>
        </p> : <div className="border-t border-slate-800 pt-1.5">
          <button type="button" aria-expanded={state.previewOpen} aria-controls={id + '-preview'}
            className="inline-flex items-center gap-1 py-1 text-slate-300 hover:text-white"
            onClick={() => state.setPreviewOpen(!state.previewOpen)}>
            {state.previewOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
            Preview context{count !== undefined && ' · ' + count + (count === 1 ? ' note' : ' notes')}
            <span role="status">{preview ? ' · ' + preview.bytes.toLocaleString() + ' bytes' : ' · Loading…'}</span>
          </button>
          <div id={id + '-preview'} hidden={!state.previewOpen}>
            {state.previewOpen && preview && <PreviewContent context={preview.context} />}
          </div>
        </div>}
      </>}
    </fieldset>
  );
}
