'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import { apiFetch } from '@/lib/api/http';
import { formatDateTime } from '@/lib/date';
import { bytes, reasons, type Category, type Item } from './model';

const control = 'rounded-md border border-zinc-700 bg-zinc-950 px-2 py-1.5 text-xs text-zinc-200';
type Page = { items: Item[]; next: number | null };

export function InventoryList({ id, category }: { id: number; category: Category }) {
  const [filter, setFilter] = useState('');
  const [agent, setAgent] = useState('');
  const [status, setStatus] = useState('');
  const [olderHours, setOlderHours] = useState('');
  const [failure, setFailure] = useState('');
  const [cursors, setCursors] = useState<number[]>([]);
  const [page, setPage] = useState<Page>();
  const [error, setError] = useState('');
  const after = cursors.at(-1);
  useEffect(() => {
    const abort = new AbortController();
    const query = new URLSearchParams({ category });
    if (after) query.set('after', String(after));
    if (filter) query.set(['true', 'false'].includes(filter) ? 'review' : 'reason', filter);
    if (status) query.set('status', status);
    if (olderHours) query.set('olderHours', olderHours);
    if (agent) query.set('agent', agent);
    if (failure) query.set('failure', failure);
    setPage(undefined);
    setError('');
    apiFetch<Page>(`/api/v1/settings/storage/jobs/${id}?${query}`, { signal: abort.signal })
      .then((result) => {
        if (!abort.signal.aborted) setPage(result);
      })
      .catch((err) => {
        if (!abort.signal.aborted) setError(err.message);
      });
    return () => abort.abort();
  }, [id, category, after, filter, agent, failure, status, olderHours]);
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap gap-2">
        <select
          className={control}
          aria-label="Protection filter"
          value={filter}
          onChange={(e) => {
            setFilter(e.target.value);
            setCursors([]);
          }}
        >
          <option value="">All items</option>
          <option value="true">For review</option>
          <option value="false">Protected</option>
          {Object.entries(reasons).map(([key, label]) => (
            <option key={key} value={key}>
              {label}
            </option>
          ))}
        </select>
        {category === 'sessions' && (
          <>
            <select
              className={control}
              aria-label="Run status"
              value={status}
              onChange={(e) => {
                setStatus(e.target.value);
                setCursors([]);
              }}
            >
              <option value="">All statuses</option>
              <option value="failed">Failed</option>
              <option value="done">Succeeded</option>
              <option value="cancelled">Cancelled</option>
            </select>
            <select
              className={control}
              aria-label="Last activity"
              value={olderHours}
              onChange={(e) => {
                setOlderHours(e.target.value);
                setCursors([]);
              }}
            >
              <option value="">Any age</option>
              <option value="48">Older than 48 hours</option>
              <option value="336">Older than 14 days</option>
              <option value="720">Older than 30 days</option>
            </select>
            <input
              className={control + ' w-32'}
              type="number"
              min="1"
              placeholder="Agent ID"
              aria-label="Filter by agent ID"
              value={agent}
              onChange={(e) => {
                setAgent(e.target.value);
                setCursors([]);
              }}
            />
            <select
              className={control}
              aria-label="Failure reason"
              value={failure}
              onChange={(e) => {
                setFailure(e.target.value);
                setCursors([]);
              }}
            >
              <option value="">All outcomes</option>
              {['missing_required_outcome', 'sign_in_required', 'provider_limit', 'timeout', 'other'].map(
                (key) => (
                  <option key={key} value={key}>
                    {key.replaceAll('_', ' ')}
                  </option>
                ),
              )}
            </select>
          </>
        )}
      </div>
      {error && (
        <p role="alert" className="text-rose-300">
          {error}
        </p>
      )}
      {!page && !error && <p role="status">Reading inventory…</p>}
      {page && !page.items.length && <p className="py-4 text-zinc-400">No items match these filters.</p>}
      {page && page.items.length > 0 && (
        <div className="overflow-auto">
          <table className="w-full whitespace-nowrap text-left text-xs">
            <thead className="text-zinc-400">
              <tr>
                {['Item', 'Last activity', 'Size', 'Disposition', 'For review'].map((h) => (
                  <th key={h} className="py-2 pr-4 font-medium">
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {page.items.map((item) => (
                <tr key={item.identity} className="border-t border-zinc-800">
                  <td className="py-3 pr-4">
                    {item.taskId ? (
                      <Link className="text-amber-300 hover:underline" href={`/tasks/${item.taskId}`}>
                        Task #{item.taskId}
                      </Link>
                    ) : (
                      <code>{item.revision ?? item.identity.slice(0, 10)}</code>
                    )}
                    {item.agentId && item.instanceId && (
                      <Link
                        className="ml-2 text-zinc-300 underline"
                        href={`/chat?agentId=${item.agentId}&instanceId=${item.instanceId}`}
                      >
                        Run #{item.instanceId}
                      </Link>
                    )}
                    {item.failure && (
                      <p className="mt-1 text-zinc-500">
                        Agent #{item.agentId} · {item.failure.replaceAll('_', ' ')}
                      </p>
                    )}
                    {item.linked != null && (
                      <p className="text-zinc-400">{item.linked ? 'Git worktree' : 'Git checkout'}</p>
                    )}
                  </td>
                  <td className="pr-4 text-zinc-400">
                    {item.modified ? formatDateTime(new Date(item.modified)) : 'Unknown'}
                  </td>
                  <td className="pr-4 tabular-nums">
                    {bytes(item.bytes)}
                    {!!item.generated && <p className="text-zinc-400">{bytes(item.generated)} generated</p>}
                  </td>
                  <td className={item.review ? 'pr-4 text-amber-300' : 'pr-4 text-zinc-400'}>
                    {reasons[item.reason] ?? item.reason}
                  </td>
                  <td className="tabular-nums">{item.review ? bytes(item.reviewBytes) : '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <div className="flex items-center justify-end gap-3 text-xs">
        <button
          type="button"
          className="disabled:opacity-40"
          disabled={!cursors.length}
          onClick={() => setCursors(cursors.slice(0, -1))}
        >
          Previous
        </button>
        <span>Page {cursors.length + 1}</span>
        <button
          type="button"
          className="disabled:opacity-40"
          disabled={!page?.next}
          onClick={() => {
            if (page?.next) setCursors([...cursors, page.next]);
          }}
        >
          Next
        </button>
      </div>
    </div>
  );
}
