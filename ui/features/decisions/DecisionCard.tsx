'use client';

import { useState, type FormEvent } from 'react';
import Link from 'next/link';
import { ArrowRight, CheckCircle2, ChevronRight, HelpCircle, ClipboardCheck, UserCheck, ListChecks } from 'lucide-react';
import { useScopedSession } from '@/components/AppShell';
import { ApiError } from '@/lib/api/http';
import { timeAgo, formatDateTime } from '@/lib/date';
import { actions, choices, kinds, postDecision, type Action, type Decision } from './decisions';

const styles = {
  approval: { Icon: ClipboardCheck, tint: 'bg-amber-400/10 text-amber-300' },
  question: { Icon: HelpCircle, tint: 'bg-sky-400/10 text-sky-300' },
  work: { Icon: ListChecks, tint: 'bg-emerald-400/10 text-emerald-300' },
  handoff: { Icon: UserCheck, tint: 'bg-violet-400/10 text-violet-300' },
};
const secondary = 'inline-flex items-center justify-center gap-1.5 rounded-md border border-slate-700 px-3 py-1.5 text-sm font-medium text-slate-200 hover:border-slate-500 hover:bg-slate-800 disabled:opacity-50';
const primary = 'rounded-md bg-amber-400 px-3 py-1.5 text-sm font-semibold text-slate-950 hover:bg-amber-300 disabled:opacity-50';

function Respond({ decision, onResolved }: { decision: Decision; onResolved: (message: string) => void }) {
  const [action, setAction] = useState<Action>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const required = action === 'answered' || action === 'changes_requested';
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!action) return;
    const response = String(new FormData(event.currentTarget).get('response')).trim();
    if (required && !response) {
      setError('Please provide a response.');
      return;
    }
    setBusy(true);
    setError('');
    try {
      await postDecision('/' + decision.id + '/resolve', { action, response: response || undefined });
      onResolved(kinds[decision.kind] + ' #' + decision.id + ' saved in task notes.');
    } catch (e) {
      setBusy(false);
      if (e instanceof ApiError && [403, 404, 409].includes(e.status)) {
        onResolved(e.status === 409 ? 'Someone already responded. Showing the latest reply.' : e.message);
        return;
      }
      setError(e instanceof Error ? e.message : 'Unable to respond.');
    }
  }

  const actionLabel = (value: Action) => value === 'cancelled' && decision.kind === 'question'
    ? 'Cancel question' : actions[value][0];
  const available: Action[] = decision.can_resolve ? [...choices[decision.kind]] : [];
  if (decision.can_cancel) available.push('cancelled');
  if (!action) return (
    <div className="flex flex-wrap gap-2">
      {available.map((value, index) => (
        <button key={value} type="button" onClick={() => setAction(value)} className={index === 0 && value !== 'cancelled' ? primary : secondary}>
          {value === 'answered' ? 'Reply' : actionLabel(value)}
        </button>
      ))}
    </div>
  );

  return (
    <form className="space-y-2" onSubmit={submit}>
      <label className="block text-sm text-slate-300">
        {action === 'answered' ? 'Your answer' : action === 'changes_requested' ? 'What should change?' : 'Comment (optional)'}
        <textarea name="response" autoFocus required={required} maxLength={4000} disabled={busy} rows={3}
          className="mt-1.5 block w-full rounded-lg border border-slate-700 bg-slate-950 p-3 text-slate-100 focus:border-amber-400 focus:outline-none" />
      </label>
      <p className="text-xs leading-relaxed text-slate-400">
        {action === 'cancelled'
          ? decision.kind === 'question'
            ? 'Closes this question and releases any hold. A running agent continues.'
            : 'Closes this request and releases its hold. The linked task continues.'
          : decision.blocking ? 'This releases the hold on the next run. Other workflow rules still apply.'
          : 'Your response will be visible to task readers and included in the next run.'}
      </p>
      {error && <p className="text-sm text-red-300" role="alert">{error}</p>}
      <div className="flex flex-wrap gap-2">
        <button type="submit" disabled={busy} className={primary}>
          {busy ? 'Saving…' : actionLabel(action)}
        </button>
        <button type="button" disabled={busy} className={secondary} onClick={() => { setAction(undefined); setError(''); }}>
          Cancel
        </button>
      </div>
    </form>
  );
}

export function DecisionCard({ decision: d, showTask, onResolved }: {
  decision: Decision;
  showTask?: boolean;
  onResolved: (message: string) => void;
}) {
  const { Icon, tint } = styles[d.kind];
  const scoped = useScopedSession();
  const recipient = d.recipient_agent_id ? (d.recipient_name || 'Agent #' + d.recipient_agent_id) + ' · Agent'
    : d.recipient_id ? (d.recipient_name || 'User #' + d.recipient_id) : 'Any task editor';
  return (
    <article className="flex min-w-0 gap-3 rounded-xl border border-slate-800 bg-slate-900/60 p-4 sm:gap-4 sm:p-5">
      <div className={'hidden h-9 w-9 shrink-0 items-center justify-center rounded-lg sm:flex ' + tint}>
        <Icon className="h-5 w-5" />
      </div>
      <div className="min-w-0 flex-1 space-y-3 [overflow-wrap:anywhere]">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-slate-400">
          <span className={'rounded px-1.5 py-0.5 font-medium ' + tint}>{kinds[d.kind]}</span>
          <span>#{d.id}</span>
          <span className="text-slate-300" title={d.requested_by}>{d.requester_name || d.requested_by}</span>
          <ArrowRight className="h-3 w-3" aria-label="for" />
          <span>{recipient}</span>
          <time dateTime={d.created_at} title={formatDateTime(d.created_at)} className="ml-auto">{timeAgo(d.created_at)}</time>
        </div>
        <h2 className="whitespace-pre-wrap text-base font-medium leading-relaxed text-slate-100">{d.prompt}</h2>
        {!d.action && d.blocking && <p className="text-xs font-medium text-amber-300">Next run on hold</p>}
        {d.linked_task_id && (d.linked_status ? (
          <Link className="inline-flex items-center gap-1 text-sm text-emerald-300 hover:underline"
            href={(scoped ? '/tasks?id=' : '/tasks/') + d.linked_task_id}>
            Task #{d.linked_task_id} · {d.linked_status} <ChevronRight className="h-3.5 w-3.5" />
          </Link>
        ) : <p className="text-sm text-slate-400">Linked task unavailable</p>)}
        {d.responding_instance_id && <p className="text-xs text-slate-400">
          Run #{d.responding_instance_id} · {d.run_status}
          {!scoped && d.recipient_agent_id && <Link
            href={`/chat?agentId=${d.recipient_agent_id}&instanceId=${d.responding_instance_id}`}
            className="ml-2 inline-flex items-center text-sky-300 hover:underline">
            View in Chat <ChevronRight className="h-3.5 w-3.5" />
          </Link>}
        </p>}
        {!d.action && d.delivery_error && <p role="alert" className="text-sm text-red-300">{d.delivery_error}</p>}
        {!d.action && !d.delivery_error && d.recipient_agent_id && d.kind === 'question' && !d.responding_instance_id &&
          <p className="text-xs text-slate-400">Queued for the next available run in an active workflow</p>}
        {showTask && <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1 text-sm">
          <Link href={(scoped ? '/tasks?id=' : '/tasks/') + d.task_id}
            className="font-medium text-amber-300 hover:underline">
            #{d.task_id} {d.task_title} <ChevronRight className="inline h-3 w-3" />
          </Link>
          <span className="text-xs text-slate-400">{[d.project_name, d.workflow_name, d.task_status].filter(Boolean).join(' / ')}</span>
        </div>}
        {d.action ? (
          <div className="space-y-1 rounded-lg bg-slate-950/60 px-3 py-2.5">
            <p className="flex flex-wrap items-center gap-x-2 text-xs text-slate-400">
              <span className="inline-flex items-center gap-1 font-medium text-slate-200">
                <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400" />{d.kind === 'work' && d.action === 'completed' ? 'Work finished' : actions[d.action][1]}
              </span>
              <span>{d.resolver_name}</span>
              {d.resolved_at && <time dateTime={d.resolved_at}>{formatDateTime(d.resolved_at)}</time>}
            </p>
            {d.response && <p className="whitespace-pre-wrap text-sm text-slate-200">{d.response}</p>}
          </div>
        ) : d.can_resolve || d.can_cancel ? (
          <Respond decision={d} onResolved={onResolved} />
        ) : !d.delivery_error && !d.recipient_agent_id && !d.linked_task_id && <p className="text-xs text-slate-400">Waiting for {d.recipient_id ? recipient : 'a task editor'}</p>}
      </div>
    </article>
  );
}
