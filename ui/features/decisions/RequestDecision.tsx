'use client';

import Link from 'next/link';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { ChevronRight, MessageCircleQuestion, Plus } from 'lucide-react';
import { useScopedSession } from '@/components/AppShell';
import { extensions } from '@/features/extensions';
import { ApiError } from '@/lib/api/http';
import { TaskContext, useTaskContext } from './TaskContext';
import { DecisionCard } from './DecisionCard';
import { useDecisionPage } from './useDecisionPage';
import { call, input } from '@/features/people/model';
import { postDecision, type RequestOptions } from './decisions';

interface Props {
  taskId: number;
  projectId?: number | null;
  workflowId?: number | null;
  canRequest?: boolean;
  options?: RequestOptions;
  onSaved?: () => void;
}

function QuestionForm({ taskId, projectId, workflowId, options, close }: Props & { close: (saved?: boolean) => void }) {
  const scoped = useScopedSession();
  const [recipient, setRecipient] = useState('');
  const [wait, setWait] = useState(false);
  const isAgent = recipient.startsWith('agent:');
  const context = useTaskContext(taskId, isAgent);
  const canWait = !!options?.wait;
  const agents = options?.agents.filter(agent => agent.question) ?? [];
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
    if (pending || !context.ready) return;
    const form = new FormData(event.currentTarget);
    setPending(true);
    setError('');
    try {
      const request = {
        kind: 'question',
        prompt: String(form.get('prompt')).trim(),
        recipient_id: !isAgent && recipient ? Number(recipient.split(':')[1]) : undefined,
        recipient_agent_id: isAgent ? Number(recipient.split(':')[1]) : undefined,
        blocking: canWait && wait,
        ...context.request,
      };
      // A timeout can happen after the server saved the request. Retry that same intent.
      const body = JSON.stringify({ taskId, ...request, context_digest: undefined });
      if (attempt.current?.body !== body) {
        attempt.current = { body, key: crypto.getRandomValues(new Uint32Array(4)).join('-') };
      }
      await postDecision('/task/' + taskId, { ...request, request_key: attempt.current.key });
      close(true);
    } catch (e) {
      setPending(false);
      if (e instanceof ApiError && e.status === 409 && context.request.include_context) context.refresh();
      setError(e instanceof Error ? e.message : 'Unable to send your question.');
    }
  }

  return (
    <form onSubmit={submit} className="mt-3 space-y-3">
      <label className="flex min-w-0 flex-col gap-1 text-xs text-slate-400">
        Send to
        <select className={input + ' w-full'} name="recipient" disabled={pending}
          value={recipient} onChange={e => { setRecipient(e.target.value); context.reset(); setError(''); }}>
          <option value="">Any task editor</option>
          {people.length > 0 && <optgroup label="People">
            {people.map(person => <option key={person.id} value={'person:' + person.id}>{person.name}</option>)}
          </optgroup>}
          {agents.length > 0 && <optgroup label="Agents">
            {agents.map(agent => <option key={agent.id} value={'agent:' + agent.id}>{agent.name}</option>)}
          </optgroup>}
        </select>
      </label>
      {loadFailed && <p className="text-xs text-amber-300">Couldn’t load individual task editors.</p>}
      <textarea name="prompt" required maxLength={2000} rows={3} disabled={pending}
        aria-label="Your question" className={input + ' block w-full'}
        placeholder="What do you need to know?"
      />
      <div className="space-y-2 text-xs leading-relaxed text-slate-300">
        {isAgent && <TaskContext state={context} access={options?.context_access} pending={pending} />}
        {canWait && <label className="flex items-start gap-2">
          <input type="checkbox" checked={wait} disabled={pending} onChange={e => setWait(e.target.checked)}
            className="mt-0.5 accent-amber-400" />
          Wait for an answer before the next run
        </label>}
        <p className="text-slate-400">
          Task readers can see the question and answer.
          {isAgent && !scoped && ' You can follow the agent’s run in Chat.'}
          {canWait && wait && ' The current run continues.'}
        </p>
      </div>
      {error && <p className="text-sm text-red-300" role="alert">{error}</p>}
      <div className="flex gap-2 text-sm">
        <button type="submit" disabled={pending || !context.ready} className="rounded-md bg-amber-400 px-3 py-2 font-medium text-slate-950 hover:bg-amber-300 disabled:opacity-60">
          {pending ? 'Sending…' : 'Send question'}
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
  const { page, data, counts, error, notice, load, changePage, resolved } =
    useDecisionPage({ taskId: props.taskId, status, pageSize });
  const link = extensions.taskDecisionLink?.(props.taskId);
  const scoped = useScopedSession();
  const origin = data?.request_options?.origin;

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
    refresh('Question sent.');
  }

  return (
    <section aria-label="Task questions" className="min-w-0 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="inline-flex items-center gap-1.5 text-sm font-medium text-slate-200">
          <MessageCircleQuestion className="h-4 w-4 text-slate-400" /> Questions
        </h3>
        {!open && props.canRequest !== false && (
          <button type="button" onClick={() => setOpen(true)}
            className="inline-flex items-center gap-1 rounded-md border border-slate-700 px-2.5 py-1.5 text-xs font-medium text-slate-200 hover:border-amber-400">
            <Plus className="h-3.5 w-3.5" /> Ask a question
          </button>
        )}
      </div>
      {origin && (
        <Link className="inline-flex items-center text-xs text-emerald-300 hover:underline"
          href={(scoped ? '/tasks?id=' : '/tasks/') + origin.task_id}>
          Requested by task #{origin.task_id} · Request #{origin.id} <ChevronRight className="h-3.5 w-3.5" />
        </Link>
      )}
      {open && <QuestionForm {...props} options={data?.request_options} close={closeRequest} />}
      <div className="flex flex-wrap items-center gap-3 text-xs">
        {(['pending', 'resolved'] as const).map(value => (
          <button key={value} type="button" aria-pressed={value === status}
            className={value === status ? 'font-medium text-amber-300' : 'text-slate-400 hover:text-slate-200'}
            onClick={() => { if (value !== status) { changePage(0); setStatus(value); } }}>
            {value === 'pending' ? 'Pending' : 'Resolved'}{' '}
            <span className="tabular-nums">({counts?.[value] ?? '…'})</span>
          </button>
        ))}
        {link && <Link href={link.href} className="ml-auto inline-flex items-center gap-1 text-slate-400 hover:text-amber-300">
          {link.label} <ChevronRight className="h-3 w-3" />
        </Link>}
      </div>
      {notice && <p role="status" className="text-xs text-slate-300">{notice}</p>}
      {error ? <p role="alert" className="text-xs text-red-300">{error}{' '}
        <button type="button" className="underline" onClick={() => void load()}>Retry</button>
      </p> : !data ? <p className="text-xs text-slate-400">Loading questions…</p>
        : data.total === 0 && <p className="text-xs text-slate-400">No {status} questions.</p>}
      {data?.decisions.map(d => <DecisionCard key={d.id} decision={d} onResolved={refresh} />)}
      {data && data.total > pageSize && (
        <nav aria-label="Task question pages" className="flex items-center justify-between text-xs text-slate-300">
          <button type="button" disabled={!page} className="disabled:opacity-50" onClick={() => changePage(page - 1)}>Previous</button>
          {page + 1} of {Math.ceil(data.total / pageSize)}
          <button type="button" disabled={(page + 1) * pageSize >= data.total} className="disabled:opacity-50" onClick={() => changePage(page + 1)}>Next</button>
        </nav>
      )}
    </section>
  );
}
