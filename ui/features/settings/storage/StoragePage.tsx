'use client';

import { useEffect, useState } from 'react';
import { Database, FolderOpen, MessagesSquare, RefreshCw } from 'lucide-react';
import { useNamedSession } from '@/components/AppShell';
import { apiFetch } from '@/lib/api/http';
import { formatDateTime } from '@/lib/date';
import { breakdown, bytes, type Overview } from './model';
import { Retention } from './Retention';

const base = '/api/v1/settings/storage';
const tabs = ['Storage usage', 'Retention'] as const;
const display = {
  backups: { label: 'Backups', icon: Database, bar: 'bg-amber-400', text: 'text-amber-400' },
  sessions: { label: 'Sessions', icon: MessagesSquare, bar: 'bg-sky-400', text: 'text-sky-400' },
  workspaces: { label: 'Workspaces', icon: FolderOpen, bar: 'bg-teal-400', text: 'text-teal-400' },
};

function Usage({ overview }: { overview: Overview }) {
  if (!overview.usage) return null;
  const { total, rows, partial } = breakdown(overview.usage);
  return (
    <>
      <div className="mb-4 mt-5">
        <div className="text-3xl font-semibold tabular-nums">
          {rows.every((row) => row.bytes === null) ? 'Unavailable' : bytes(total)}
        </div>
        <div className="mt-1 text-xs text-zinc-400">Across backups, sessions and workspaces</div>
      </div>
      <div aria-hidden className="mb-4 flex h-3 overflow-hidden rounded-full bg-zinc-800">
        {rows.map((row) => (
          <div key={row.key} className={display[row.key].bar} style={{ width: row.percent + '%' }} />
        ))}
      </div>
      <ul className="divide-y divide-zinc-800">
        {rows.map((row) => {
          const { label, icon: Icon, text } = display[row.key];
          return (
            <li className="flex items-center gap-2 py-4 sm:gap-3" key={row.key}>
              <Icon size={17} className={text} aria-hidden />
              <div className="flex-1 font-medium">
                {label}
                {row.bytes !== null && row.skipped > 0 && (
                  <p className="text-xs font-normal text-zinc-400">{row.skipped.toLocaleString()} skipped</p>
                )}
              </div>
              {row.bytes !== null && (
                <span className="text-xs tabular-nums text-zinc-400">{row.percent.toFixed(1)}%</span>
              )}
              <span className="min-w-20 text-right font-medium tabular-nums sm:min-w-28">
                {row.bytes === null ? 'Unavailable' : bytes(row.bytes)}
              </span>
            </li>
          );
        })}
      </ul>
      {partial && (
        <p className="text-xs text-zinc-400">
          Totals cover measured files only. Links and inaccessible locations are skipped.
        </p>
      )}
    </>
  );
}

function StoragePanel() {
  const [tab, setTab] = useState<(typeof tabs)[number]>('Storage usage');
  const [overview, setOverview] = useState<Overview>();
  const [error, setError] = useState('');
  const [refreshing, setRefreshing] = useState(false);
  const [version, setVersion] = useState(0);

  useEffect(() => {
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let firstLoad = true;
    async function load() {
      try {
        const data = await apiFetch<Overview>(base + '/overview', { signal: abort.signal });
        if (abort.signal.aborted) return;
        if (firstLoad && !data.usage && !data.running && !data.failed) {
          await apiFetch(base + '/scans', { method: 'POST', body: '{}', signal: abort.signal });
          if (abort.signal.aborted) return;
          data.running = true;
        }
        firstLoad = false;
        setOverview(data);
        setError('');
        if (data.running) timer = setTimeout(load, 3000);
      } catch {
        if (!abort.signal.aborted) setError('Could not load storage usage. Refresh to try again.');
      }
    }
    void load();
    return () => {
      abort.abort();
      clearTimeout(timer);
    };
  }, [version]);

  async function refresh() {
    setRefreshing(true);
    setError('');
    try {
      await apiFetch(base + '/scans', { method: 'POST', body: '{}' });
      setVersion((previous) => previous + 1);
    } catch {
      setError('Could not start the measurement. Try again.');
    } finally {
      setRefreshing(false);
    }
  }
  const busy = refreshing || (!error && overview?.running);
  return (
    <section className="max-w-3xl pb-10 text-sm text-zinc-100">
      <h2 className="text-xl font-semibold">Storage &amp; Maintenance</h2>
      <div role="group" aria-label="Storage views" className="my-5 inline-flex rounded-lg bg-zinc-900 p-1">
        {tabs.map((name) => (
          <button
            key={name}
            type="button"
            aria-pressed={name === tab}
            onClick={() => setTab(name)}
            className={
              'rounded-md px-4 py-2 font-medium ' +
              (name === tab ? 'bg-zinc-700 text-white shadow-sm' : 'text-zinc-400 hover:text-white')
            }
          >
            {name}
          </button>
        ))}
      </div>
      <div className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-4 sm:p-6">
        <div hidden={tab !== 'Storage usage'}>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p role="status" className="text-xs text-zinc-400">
              {busy
                ? 'Measuring storage…'
                : overview?.updatedAt
                  ? 'Updated ' + formatDateTime(overview.updatedAt)
                  : overview
                    ? 'Measure current usage across three categories.'
                    : 'Loading…'}
            </p>
            <button
              className="inline-flex items-center gap-2 rounded-md border border-zinc-700 px-3 py-2 font-medium hover:bg-zinc-800 disabled:opacity-50"
              type="button"
              disabled={!!busy || (!overview && !error)}
              onClick={refresh}
            >
              <RefreshCw size={15} aria-hidden className={busy ? 'animate-spin' : ''} />
              {overview?.usage ? 'Refresh' : 'Measure storage'}
            </button>
          </div>
          {(error || overview?.failed) && (
            <p role="alert" className="mt-3 text-rose-300">
              {error || 'The last measurement failed. Check the storage locations and try again.'}
            </p>
          )}
          {overview && <Usage overview={overview} />}
        </div>
        <div hidden={tab !== 'Retention'}>
          <Retention usage={overview?.usage} />
        </div>
      </div>
    </section>
  );
}

export default function StoragePage() {
  return useNamedSession() ? <p>Host operator access required.</p> : <StoragePanel />;
}
