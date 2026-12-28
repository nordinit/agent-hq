'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { api, type PermissionItem } from '@/lib/api';

const profileNames = (roles: string[]) =>
  roles.map((role) => (role === 'scoped_runtime' ? 'scoped credentials' : 'admin credentials')).join(' and ') || 'none';

export function PermissionReviews({
  title = 'Permissions to review',
  intro,
  items,
  selected,
  onSelect,
  onRefresh,
  onMessage,
}: {
  title?: string;
  intro?: string;
  items: PermissionItem[];
  selected: PermissionItem | null;
  onSelect: (item: PermissionItem | null) => void;
  onRefresh: () => void;
  onMessage: (text: string) => void;
}) {
  const [retry, setRetry] = useState<{ task_id: number; instance_id: number; dispatch_hold?: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    if (!selected) return;
    const close = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) onSelect(null);
    };
    document.addEventListener('keydown', close);
    return () => document.removeEventListener('keydown', close);
  }, [selected, busy, onSelect]);
  useEffect(() => { setError(''); }, [selected]);
  async function decide(decision: 'approve' | 'deny' | 'dismiss') {
    if (!selected || busy) return;
    setBusy(true);
    setError('');
    try {
      const result = await api.decidePermission({
        agent_id: selected.agent_id,
        key: selected.key,
        revision: selected.revision,
        decision,
      });
      onMessage(
        `${selected.agent_name} · ${selected.label} · ${decision === 'approve' ? 'Review saved' : decision === 'deny' ? 'Denied' : 'Dismissed'}`,
      );
      setRetry(result.retry);
      onSelect(null);
      onRefresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }
  if (!items.length && !selected && !retry) return null;
  return (
    <section className="space-y-2 rounded-lg border border-slate-700 bg-slate-900 p-4">
      <h2 className="font-semibold text-white">{title}</h2>
      {intro && <p className="text-sm text-slate-400">{intro}</p>}
      {retry && (
        <div className="space-y-2">
          <Button
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              setError('');
              try {
                if (retry.dispatch_hold) await api.retryDispatchOnce(retry.task_id, retry.instance_id);
                else await api.unpauseTask(retry.task_id, retry.instance_id);
                onMessage(`Task #${retry.task_id} is eligible to run again.`);
                setRetry(null);
                onRefresh();
              } catch (e) {
                setError(e instanceof Error ? e.message : String(e));
              } finally {
                setBusy(false);
              }
            }}
          >
            Retry task #{retry.task_id}
          </Button>
          {error && !selected && <p role="alert">{error}</p>}
        </div>
      )}
      {items.map((item) => (
        <div
          key={item.agent_id + '-' + item.key}
          className="flex items-center justify-between gap-3 border-t border-slate-800 py-2"
        >
          <div>
            <p className="text-sm text-slate-100">
              {item.kind === 'diagnostic' ? item.agent_name : `${item.agent_name} · ${item.label}`}
            </p>
            <p className="text-xs text-slate-400">
              {item.kind === 'change'
                ? 'Permission changed'
                : item.kind === 'diagnostic'
                  ? item.description
                  : 'Permission needed'}
              {item.attempts > 0 && ` · ${item.attempts} blocked ${item.attempts === 1 ? 'attempt' : 'attempts'}`}
              {item.kind === 'diagnostic' && item.last_seen && ` · last ${new Date(item.last_seen).toLocaleString()}`}
              {item.task_id && ` · Task #${item.task_id}`}
              {item.instance_id && ` · Run #${item.instance_id}`}
            </p>
          </div>
          <Button
            size="sm"
            onClick={() => onSelect(item)}
          >
            Review
          </Button>
        </div>
      ))}
      {selected && (
        <div className="fixed inset-0 z-50 flex justify-end bg-black/50">
          <aside
            role="dialog"
            aria-modal="true"
            aria-label={selected.label}
            className="flex h-full w-full max-w-lg flex-col gap-4 overflow-y-auto border-l border-slate-700 bg-slate-900 p-5 text-sm"
          >
            <p className="text-slate-400">{selected.agent_name}</p>
            <h2 className="text-lg font-semibold text-white">{selected.label}</h2>
            <p>{selected.description}</p>
            {selected.kind === 'diagnostic' && (
              <p className="text-slate-400">
                Agent HQ refused this call because it reached outside what the agent&apos;s access covers. There is
                nothing to approve: correct the agent&apos;s instructions or the tool it called, then dismiss this. A
                dismissed item stays hidden until this agent&apos;s permissions change.
              </p>
            )}
            {selected.kind !== 'diagnostic' && (
              <>
                <code>{selected.key}</code>
                <p>
                  This permission applies to this agent across all its assigned projects
                  {selected.projects.length ? ' including ' + selected.projects.map((p) => p.name).join(', ') : ''}.
                </p>
                <dl>
                  <dt className="text-slate-400">
                    {selected.kind === 'grant' ? 'Currently enabled for' : 'Previously reviewed for'}
                  </dt>
                  <dd>{profileNames(selected.before)}</dd>
                  <dt className="mt-2 text-slate-400">
                    {selected.kind === 'grant' ? 'After approval' : 'Current configuration'}
                  </dt>
                  <dd>{profileNames(selected.after)}</dd>
                </dl>
                <p className="text-xs text-slate-400">
                  {selected.baseline_source === 'imported'
                    ? 'Imported baseline'
                    : selected.baseline_source === 'initial'
                      ? 'Initial policy'
                      : 'Last reviewed by ' + selected.reviewer}{' '}
                  · {new Date(selected.reviewed_at).toLocaleString()}
                </p>
              </>
            )}
            {selected.servers.length > 0 && <p>Assigned MCP servers · {selected.servers.join(', ')}</p>}
            {selected.attempts > 0 && (
              <p>
                {selected.attempts} blocked attempts · Last seen {new Date(selected.last_seen!).toLocaleString()}
              </p>
            )}
            {selected.task_id && (
              <Link href={'/tasks/' + selected.task_id} className="text-amber-300 underline">
                Open task #{selected.task_id}
                {selected.instance_id ? ' · Run #' + selected.instance_id : ''}
              </Link>
            )}
            {!selected.can_decide && <p>This decision requires the installation operator.</p>}
            {error && (
              <p role="alert" className="text-red-300">
                {error}{' '}
                <button
                  className="underline"
                  onClick={() => {
                  onSelect(null);
                    onRefresh();
                  }}
                >
                  Refresh reviews
                </button>
              </p>
            )}
            <div className="mt-auto flex flex-wrap justify-end gap-2">
              <Button disabled={busy} onClick={() => onSelect(null)}>
                Close
              </Button>
              {selected.can_decide && (
                <Button
                  disabled={busy}
                  onClick={() => void decide(selected.kind === 'diagnostic' ? 'dismiss' : 'deny')}
                >
                  {selected.kind === 'diagnostic' ? 'Dismiss' : 'Deny'}
                </Button>
              )}
              {selected.can_approve && (
                <Button variant="primary" disabled={busy} onClick={() => void decide('approve')}>
                  {selected.kind === 'change' && selected.after.every((r) => selected.before.includes(r))
                    ? 'Acknowledge removal'
                    : 'Approve'}
                </Button>
              )}
            </div>
          </aside>
        </div>
      )}
    </section>
  );
}
