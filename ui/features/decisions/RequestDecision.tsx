'use client';

import Link from 'next/link';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { ChevronRight, MessageCircleQuestion, Plus } from 'lucide-react';
import { extensions } from '@/features/extensions';
import { DecisionCard } from './DecisionCard';
import { useDecisionPage } from './useDecisionPage';
import { call, input } from '@/features/people/model';
import { kinds, postDecision, type Kind } from './decisions';

interface Props {
  taskId: number;
  projectId?: number | null;
  workflowId?: number | null;
  canRequest?: boolean;
  onSaved?: () => void;
}

function RequestForm({ taskId, projectId, workflowId, close }: Props & { close: (saved?: boolean) => void }) {
  const [kind, setKind] = useState<Kind>('question');
  const [people, setPeople] = useState<{ id: number; name: string }[]>([]);
  const attempt = useRef<{ body: string; key: string } | null>(null);
  const [pending, setPending] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    if (!projectId && !workflowId) return;
    const controller = new AbortController();
    const query = new URLSearchParams();
    if (projectId) query.set('project_id', String(projectId));
    if (workflowId) query.set('workflow_id', String(workflowId));
    call<{ people: typeof people }>('assignees?' + query, 'GET', undefined, controller.signal)
      .then(data => setPeople(data.people))
      .catch(() => { if (!controller.signal.aborted) setLoadFailed(true); });
    return () => controller.abort();
  }, [projectId, workflowId]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setPending(true);
    setError('');
    try {
      const request = {
        kind,
        prompt: String(form.get('prompt')).trim(),
        recipient_id: Number(form.get('recipient')) || undefined,
      };
      // A timeout can happen after the server saved the request. Retry that same intent.
      const body = JSON.stringify(request);
      if (attempt.current?.body !== body) {
        attempt.current = { body, key: crypto.getRandomValues(new Uint32Array(4)).join('-') };
      }
      await postDecision('/task/' + taskId, { ...request, request_key: attempt.current.key });
      close(true);
    } catch (e) {
      setPending(false);
      setError(e instanceof Error ? e.message : 'Unable to request input.');
    }
  }

  return (
    <form onSubmit={submit} className="mt-3 space-y-3">
      <div className="flex flex-wrap gap-2">
        <label className="flex flex-1 flex-col gap-1 text-xs text-slate-400">
          Request
          <select className={input} value={kind} onChange={event => setKind(event.target.value as Kind)} disabled={pending}>
            {Object.entries(kinds).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
          </select>
        </label>
        <label className="flex min-w-0 max-w-full flex-auto flex-col gap-1 text-xs text-slate-400">
          For
          <select className={input + ' max-w-full'} name="recipient" disabled={pending}>
            <option value="">Any task editor</option>
            {people.map(person => <option key={person.id} value={person.id}>{person.name}</option>)}
          </select>
        </label>
      </div>
      {loadFailed && <p className="text-xs text-amber-300">Couldn’t load individual reviewers.</p>}
      <textarea name="prompt" required maxLength={2000} rows={3} disabled={pending}
        aria-label="Describe the request" className={input + ' block w-full'}
        placeholder={{
          question: 'What do you need to know?',
          approval: 'What should the reviewer approve? Include the evidence they need.',
          handoff: 'What should a person do before marking this handoff complete?',
        }[kind]}
      />
      <p className="text-xs leading-relaxed text-slate-400">
        Task readers can see both the request and the response. Sending a request leaves the workflow unchanged.
      </p>
      {error && <p className="text-sm text-red-300" role="alert">{error}</p>}
      <div className="flex gap-2 text-sm">
        <button type="submit" disabled={pending} className="rounded-md bg-amber-400 px-3 py-2 font-medium text-slate-950 hover:bg-amber-300 disabled:opacity-60">
          {pending ? 'Sending…' : 'Send request'}
        </button>
        <button type="button" disabled={pending} onClick={() => close()} className="px-2 text-slate-400 hover:text-white">Cancel</button>
      </div>
    </form>
  );
}

const pageSize = 4;

export function RequestDecision(props: Props) {
  const [open, setOpen] = useState(false);
  const [status, setStatus] = useState<'pending' | 'resolved'>('pending');
  const { page, data, error, notice, load, changePage, resolved } =
    useDecisionPage({ taskId: props.taskId, status, pageSize });
  const link = extensions.taskDecisionLink?.(props.taskId);

  function refresh(message: string) {
    resolved(message);
    props.onSaved?.();
  }

  function closeRequest(saved?: boolean) {
    setOpen(false);
    if (!saved) return;
    if (status !== 'pending' || page) {
      setStatus('pending');
      changePage(0);
    }
    refresh('Request recorded in task notes.');
  }

  return (
    <section aria-label="Task decisions" className="min-w-0 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="inline-flex items-center gap-1.5 text-sm font-medium text-slate-200">
          <MessageCircleQuestion className="h-4 w-4 text-slate-400" /> Decisions
        </h3>
        {!open && props.canRequest !== false && (
          <button type="button" onClick={() => setOpen(true)}
            className="inline-flex items-center gap-1 rounded-md border border-slate-700 px-2.5 py-1.5 text-xs font-medium text-slate-200 hover:border-amber-400">
            <Plus className="h-3.5 w-3.5" /> Request input
          </button>
        )}
      </div>
      {open && <RequestForm {...props} close={closeRequest} />}
      <div className="flex flex-wrap items-center gap-3 text-xs">
        {(['pending', 'resolved'] as const).map(value => (
          <button key={value} type="button" aria-pressed={value === status}
            className={value === status ? 'font-medium text-amber-300' : 'text-slate-400 hover:text-slate-200'}
            onClick={() => { if (value !== status) { changePage(0); setStatus(value); } }}>
            {value === 'pending' ? 'Pending' : 'Resolved'}
            {value === status && data ? ' (' + data.total + ')' : ''}
          </button>
        ))}
        {link && <Link href={link.href} className="ml-auto inline-flex items-center gap-1 text-slate-400 hover:text-amber-300">
          {link.label} <ChevronRight className="h-3 w-3" />
        </Link>}
      </div>
      {notice && <p role="status" className="text-xs text-slate-300">{notice}</p>}
      {error ? <p role="alert" className="text-xs text-red-300">{error}{' '}
        <button type="button" className="underline" onClick={() => void load()}>Retry</button>
      </p> : !data ? <p className="text-xs text-slate-400">Loading decisions…</p>
        : data.total === 0 && <p className="text-xs text-slate-400">No {status} requests.</p>}
      {data?.decisions.map(d => <DecisionCard key={d.id} decision={d} onResolved={refresh} />)}
      {data && data.total > pageSize && (
        <nav aria-label="Task decision pages" className="flex items-center justify-between text-xs text-slate-300">
          <button type="button" disabled={!page} className="disabled:opacity-50" onClick={() => changePage(page - 1)}>Previous</button>
          {page + 1} of {Math.ceil(data.total / pageSize)}
          <button type="button" disabled={(page + 1) * pageSize >= data.total} className="disabled:opacity-50" onClick={() => changePage(page + 1)}>Next</button>
        </nav>
      )}
    </section>
  );
}
