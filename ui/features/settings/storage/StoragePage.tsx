'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { HardDrive, ShieldCheck, RefreshCw } from 'lucide-react';
import { useNamedSession } from '@/components/AppShell';
import { apiFetch } from '@/lib/api/http';
import { formatDateTime } from '@/lib/date';
import {
  bytes,
  labels,
  reasons,
  volumeWarning,
  type Category,
  type History,
  type Overview,
  type Revision,
  type Summary,
} from './model';
import { InventoryList } from './InventoryList';
import { PolicyEditor } from './PolicyEditor';

const tabs = [
  'Overview',
  'Run safeguards',
  'Sessions',
  'Workspaces',
  'Releases & backups',
  'History',
  'Policy',
] as const;
const base = '/api/v1/settings/storage';
const panel = 'rounded-xl border border-zinc-800 bg-zinc-900/50 p-4 sm:p-5';
const secondary =
  'rounded-lg border border-zinc-700 px-3 py-2 font-medium hover:bg-zinc-800 disabled:opacity-50';
const primary =
  'rounded-lg bg-amber-400 px-3 py-2 font-semibold text-zinc-950 hover:bg-amber-300 disabled:opacity-50';
const categories: Category[] = ['sessions', 'workspaces', 'releases', 'backups'];

function Volumes({ summary, settings }: { summary: Summary; settings: Revision }) {
  const volumes = [...new Set(summary.roots.map((r) => r.volume).filter(Boolean))];
  return (
    <div className="grid gap-3 lg:grid-cols-2">
      {volumes.map((volume) => {
        const roots = summary.roots.filter((r) => r.volume === volume);
        const root = roots[0];
        const used = root.capacity! - root.free!;
        const warning = volumeWarning(root, settings.policy);
        return (
          <div key={volume} className={panel}>
            <div className="flex items-center gap-2 text-zinc-300">
              <HardDrive size={16} />
              {root.external ? 'Other volume' : 'Home volume'}
              {warning && <span className="ml-auto text-rose-300">{warning}</span>}
            </div>
            <p className="mb-3 mt-2 text-xl font-semibold tabular-nums">
              {bytes(root.free!)} free{' '}
              <span className="text-xs font-normal text-zinc-400">of {bytes(root.capacity!)}</span>
            </p>
            <progress
              value={used}
              max={root.capacity}
              className="h-2 w-full accent-amber-400"
              aria-label="Disk used"
            />
            <p className="mt-2 text-xs text-zinc-400">
              {bytes(used)} used · {roots.map((r) => labels[r.category]).join(', ')}
            </p>
          </div>
        );
      })}
    </div>
  );
}

function StoragePanel() {
  const [tab, setTab] = useState<(typeof tabs)[number]>('Overview');
  const [overview, setOverview] = useState<Overview>();
  const [settings, setSettings] = useState<Revision>();
  const [history, setHistory] = useState<History>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const load = useCallback(async () => {
    try {
      const [data, jobs, policy] = await Promise.all([
        apiFetch<Overview>(base + '/overview'),
        apiFetch<History>(base + '/jobs'),
        apiFetch<Revision>(base + '/policy'),
      ]);
      setSettings(policy);
      setOverview(data);
      setHistory(jobs);
      setError('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Inventory unavailable');
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);
  const active = overview?.active;
  useEffect(() => {
    if (!active) return;
    const timer = setTimeout(() => void load(), 3000);
    return () => clearTimeout(timer);
  }, [active, load]);

  const action = async (url: string, payload?: Revision) => {
    setPending(true);
    setNotice('');
    try {
      await apiFetch(base + url, { method: 'POST', body: JSON.stringify(payload ?? {}) });
      if (payload) setNotice('Preview requested with draft settings. Saved policy is unchanged.');
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Request failed');
    } finally {
      setPending(false);
    }
  };
  const latest = overview?.latest;
  const summary = latest?.summary;
  const review = summary?.roots.reduce((sum, r) => sum + r.reviewBytes, 0);
  const select = (c: Category) =>
    setTab(c === 'sessions' ? 'Sessions' : c === 'workspaces' ? 'Workspaces' : 'Releases & backups');

  return (
    <section className="space-y-4 pb-12 text-sm text-zinc-100">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h2 className="text-xl font-semibold">Storage &amp; Maintenance</h2>
          <p className="mt-1 flex items-center gap-1.5 text-xs text-zinc-400">
            <ShieldCheck size={15} className="text-emerald-400" />
            Preview only · No files will be moved or deleted
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <button aria-label="Refresh storage status" className={secondary} onClick={() => void load()}>
            <RefreshCw size={15} />
          </button>
          <button className={secondary} disabled={pending || !!active} onClick={() => action('/scans')}>
            Scan storage
          </button>
          <button className={primary} disabled={pending || !!active} onClick={() => action('/previews')}>
            Preview cleanup
          </button>
        </div>
      </div>
      {error && (
        <p role="alert" className="text-rose-300">
          {error}
        </p>
      )}
      {notice && (
        <p role="status" className="text-emerald-300">
          {notice}
        </p>
      )}
      {active && (
        <div role="status" className={panel + ' flex items-center justify-between gap-3'}>
          <span>
            Running {active.kind} #{active.id} · Started {formatDateTime(active.started_at)}
          </span>
          <button
            className={secondary}
            disabled={pending || active.cancel_requested}
            onClick={() => action('/jobs/' + active.id + '/cancel')}
          >
            {active.cancel_requested ? 'Cancelling…' : 'Cancel'}
          </button>
        </div>
      )}
      {history?.jobs[0]?.error && (
        <p className="text-rose-300" role="alert">
          Last job failed. {history.jobs[0].error}
        </p>
      )}
      {latest && (
        <div className="flex flex-wrap justify-between gap-2 text-xs text-zinc-400">
          <span>
            Last {latest.kind} · {formatDateTime(latest.finished_at!)} · Policy {latest.revision}
            {latest.draft && (
              <strong className="ml-2 text-amber-300">Draft preview · Saved settings unchanged</strong>
            )}
            {settings && latest.revision !== settings.revision && (
              <strong className="ml-2 text-amber-300">Policy changed. Run a fresh preview.</strong>
            )}
          </span>
          <span>
            {settings?.policy.nightly
              ? `Nightly at ${settings.policy.time} ${settings.policy.timeZone}`
              : 'Manual scans'}
          </span>
        </div>
      )}
      <div className="flex flex-wrap gap-1.5">
        {tabs.map((name) => (
          <button
            key={name}
            aria-pressed={tab === name}
            onClick={() => setTab(name)}
            className={
              'rounded-lg px-3 py-2 text-xs font-medium ' +
              (tab === name ? 'bg-amber-400/15 text-amber-300' : 'text-zinc-400 hover:bg-zinc-800')
            }
          >
            {name}
          </button>
        ))}
      </div>
      {!overview && !error && <p role="status">Loading storage…</p>}
      {overview && !summary && !['Run safeguards', 'Policy', 'History'].includes(tab) && (
        <div className={panel}>
          <h3 className="font-semibold">No inventory yet</h3>
          <p className="mt-2 text-zinc-400">
            Run a scan to measure registered storage locations and see what needs protection.
          </p>
        </div>
      )}
      {tab === 'Overview' && summary && settings && (
        <>
          <Volumes
            summary={summary}
            settings={latest?.draft ? { ...settings, policy: latest.draft } : settings}
          />
          <div className={panel}>
            <div className="mb-4 flex flex-wrap items-baseline justify-between gap-2">
              <h3 className="text-base font-semibold">Inventory</h3>
              <span className="text-amber-300">{bytes(review!)} for review · 0 B reclaimed</span>
            </div>
            {summary.roots.map((root) => {
              const prior = overview?.previous?.summary?.roots.find(
                (r) => r.category === root.category && r.volume === root.volume,
              );
              const delta =
                prior && prior.state === 'ready' && root.state === 'ready' ? root.bytes - prior.bytes : null;
              return (
                <button
                  key={root.category}
                  onClick={() => select(root.category)}
                  className="grid w-full grid-cols-2 gap-2 border-t border-zinc-800 py-3 text-left hover:bg-zinc-800/40 sm:grid-cols-4"
                >
                  <span className="font-medium">{labels[root.category]}</span>
                  <span className="text-zinc-400">
                    {root.volume && ['ready', 'partial'].includes(root.state)
                      ? root.count.toLocaleString() + ' items'
                      : root.state.replaceAll('_', ' ')}
                    {root.skipped > 0 && <span className="text-amber-300"> · {root.skipped} skipped</span>}
                  </span>
                  <span className="tabular-nums">
                    {root.volume ? bytes(root.bytes) : '—'}
                    {delta !== null && (
                      <small className="ml-2 text-zinc-400">
                        {delta > 0 ? '+' : ''}
                        {bytes(delta)}
                      </small>
                    )}
                  </span>
                  <span className="text-right text-zinc-300">
                    {root.reviewBytes
                      ? bytes(root.reviewBytes) + ' to review'
                      : root.volume
                        ? 'Protected'
                        : '—'}{' '}
                    ›
                  </span>
                </button>
              );
            })}
            <p className="mt-3 text-xs text-zinc-400">
              Scans measure all review candidates. Previews apply the review budget, oldest sessions first.
              Sizes are allocated file bytes. Shared blocks, open handles and archive size require
              verification before space can be reclaimed.
            </p>
          </div>
        </>
      )}
      {summary &&
        latest &&
        categories
          .filter(
            (c) =>
              tab ===
              (c === 'sessions' ? 'Sessions' : c === 'workspaces' ? 'Workspaces' : 'Releases & backups'),
          )
          .map((c) => (
            <div key={c} className={panel + ' space-y-4'}>
              <h3 className="text-base font-semibold">{labels[c]}</h3>
              {c === 'sessions' && (
                <p className="text-zinc-400">
                  The preview protects shared conversations, chat references and incident examples. Age alone
                  never authorizes removal.
                </p>
              )}
              {c === 'workspaces' && (
                <p className="text-zinc-400">
                  Only generated directories in idle, terminal tasks are considered for review. Source files
                  and Git history stay protected.
                </p>
              )}
              {c === 'releases' && (
                <div className="space-y-2 text-zinc-400">
                  <p>
                    Deployment check ·{' '}
                    <strong className={summary.targets.state === 'drift' ? 'text-rose-300' : 'text-zinc-100'}>
                      {summary.targets.state}
                    </strong>
                  </p>
                  <div className="flex flex-wrap gap-4">
                    {Object.entries(summary.targets)
                      .filter(([k]) => k !== 'state')
                      .map(([k, v]) => (
                        <span key={k}>
                          {k.replace('startup', 'startup ')} <code>{v ?? 'unknown'}</code>
                        </span>
                      ))}
                  </div>
                  <p>
                    All releases remain protected until deployment history and rollback coverage are verified.
                  </p>
                </div>
              )}
              {c === 'backups' && (
                <p className="text-zinc-400">
                  All backups remain protected. This inventory does not certify a restore.
                </p>
              )}
              <InventoryList key={latest.id} category={c} id={latest.id} />
            </div>
          ))}
      {tab === 'Run safeguards' && overview && (
        <div className={panel + ' space-y-3'}>
          <h3 className="text-base font-semibold">Dispatch review</h3>
          <p className="text-zinc-400">
            Showing up to 50 tasks in the current tenant, with holds first. Missing results require review
            unless the stage permits one corrective retry. Transient delays are {overview.retries.join(', ')}{' '}
            seconds. The eleventh failure within 24 hours holds the task across stage changes.
          </p>
          {!overview.tasks.length && <p>No active holds or retries in this tenant.</p>}
          {overview.tasks.map((task) => {
            const r = task.dispatch_retry;
            return (
              <div
                className="flex flex-wrap items-center justify-between gap-2 border-t border-zinc-800 py-3"
                key={task.id}
              >
                <div>
                  <Link className="font-medium text-amber-300" href={`/tasks/${task.id}`}>
                    Task #{task.id}
                  </Link>{' '}
                  · {task.status}{' '}
                  {task.workflow_id && (
                    <Link className="underline" href={`/workflows/${task.workflow_id}`}>
                      {' '}
                      · Workflow #{task.workflow_id}
                    </Link>
                  )}
                  <p className="mt-1 text-xs text-zinc-400">
                    {r.code.replaceAll('_', ' ')} · {r.count} failures ·{' '}
                    <Link
                      className="underline"
                      href={`/chat?agentId=${r.agentId}&instanceId=${r.instanceId}`}
                    >
                      Run #{r.instanceId}
                    </Link>
                  </p>
                  {!!r.providerUntil && (
                    <p className="text-xs text-zinc-400">
                      Provider cooldown until {formatDateTime(new Date(r.providerUntil))}
                    </p>
                  )}
                </div>
                <span>
                  {task.paused_at
                    ? 'Operator paused'
                    : task.active_instance_id
                      ? 'Run linked'
                      : (r.hold?.replaceAll('_', ' ') ??
                        (r.nextAt
                          ? 'Eligible after ' + formatDateTime(new Date(r.nextAt))
                          : 'Retry authorized'))}
                </span>
              </div>
            );
          })}
        </div>
      )}
      {tab === 'Policy' && settings && (
        <div className={panel}>
          <PolicyEditor
            current={settings}
            key={settings.revision}
            busy={pending || !!active}
            preview={(draft) => action('/previews', draft)}
            saved={(next) => {
              setSettings(next);
              setNotice('Policy revision ' + next.revision + ' saved.');
              void load();
            }}
          />
        </div>
      )}
      {tab === 'History' && history && (
        <div className={panel + ' space-y-3'}>
          <h3 className="font-semibold">Scan and preview history</h3>
          {!history.jobs.length && <p>No scans recorded.</p>}
          {history.jobs.map((job) => (
            <div key={job.id} className="flex flex-wrap justify-between gap-2 border-t border-zinc-800 pt-3">
              <div>
                #{job.id} · {job.kind} · {job.status}
                <p className="text-xs text-zinc-400">
                  {formatDateTime(job.started_at)} · {job.actor} · Policy {job.revision}
                  {job.draft ? ' (draft)' : ''}
                </p>
                {job.summary && (
                  <details className="mt-2 text-xs text-zinc-300">
                    <summary className="cursor-pointer">Review breakdown</summary>
                    {Object.entries(job.summary.reasons).map(([reason, info]) => (
                      <p className="mt-1" key={reason}>
                        {reasons[reason] ?? reason} · {info.count.toLocaleString()} items ·{' '}
                        {bytes(info.bytes)}
                      </p>
                    ))}
                  </details>
                )}
              </div>
              <span>
                {job.error ??
                  (job.summary
                    ? bytes(job.summary.roots.reduce((n, r) => n + r.reviewBytes, 0)) + ' for review'
                    : '—')}
              </span>
            </div>
          ))}
          {history.next && (
            <button
              className={secondary}
              onClick={async () => {
                try {
                  const more = await apiFetch<History>(base + '/jobs?before=' + history.next);
                  setHistory({ ...more, jobs: [...history.jobs, ...more.jobs] });
                } catch {
                  setError('Could not load older jobs.');
                }
              }}
            >
              Older jobs
            </button>
          )}
          <h3 className="pt-4 font-semibold">Recent policy revisions</h3>
          {history.revisions.map((r) => (
            <p className="text-zinc-400" key={r.revision}>
              Revision {r.revision} · {r.actor} · {formatDateTime(r.created_at)}
            </p>
          ))}
          <p className="text-xs text-zinc-400">Recovery is unavailable until verified archives exist.</p>
        </div>
      )}
    </section>
  );
}

export default function StoragePage() {
  return useNamedSession() ? <p>Host operator access required.</p> : <StoragePanel />;
}
