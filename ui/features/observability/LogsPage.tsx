'use client';
import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { ChevronRight, Copy, Pause, Play } from 'lucide-react';
import { api, type Agent, type LogEntry, type LogPage } from '@/lib/api';
import { parseDbDate } from '@/lib/date';
import {
  action,
  control,
  Notice,
  Refresh,
  SearchBox,
  SettingsHeader,
  surface,
  useDebouncedSearch,
} from '@/features/settings/SettingsUI';

const levels = ['all', 'error', 'warn', 'info', 'debug'] as const;
const colors = {
  all: 'text-zinc-100',
  error: 'text-rose-300',
  warn: 'text-amber-300',
  info: 'text-sky-300',
  debug: 'text-zinc-400',
};
const columns =
  'grid grid-cols-[auto_1fr_auto] items-center gap-x-3 gap-y-1 px-3 py-2.5 xl:grid-cols-[9.5rem_3.5rem_7rem_5rem_1fr_2rem]';
const empty: LogPage = { entries: [], more: false, counts: {} };
function LogRow({ entry }: { entry: LogEntry }) {
  const [open, setOpen] = useState(false);
  const [message, setMessage] = useState('');
  const time = parseDbDate(entry.created_at);
  const toggle = () => setOpen((x) => !x);
  return (
    <div className="hover:bg-zinc-800/40">
      <div className={columns}>
        <time
          dateTime={entry.created_at}
          title={time.toLocaleString()}
          className="text-xs tabular-nums text-zinc-400"
        >
          {time.toLocaleString(undefined, {
            month: 'short',
            day: 'numeric',
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit',
          })}
        </time>
        <span className={'font-mono text-xs font-medium uppercase ' + colors[entry.level]}>{entry.level}</span>
        <div className="col-start-1 row-start-2 truncate xl:col-auto xl:row-auto">
          {entry.agent_id ? (
            <Link className="text-zinc-300 hover:underline" href={'/agents/' + entry.agent_id}>
              {entry.agent_name || '#' + entry.agent_id}
            </Link>
          ) : (
            'System'
          )}
        </div>
        <div className="col-start-2 row-start-2 truncate xl:col-auto xl:row-auto">
          {entry.instance_id ? (
            <Link
              className="text-amber-300 hover:underline"
              href={'/chat?instanceId=' + entry.instance_id + (entry.agent_id ? '&agentId=' + entry.agent_id : '')}
            >
              #{entry.instance_id}
            </Link>
          ) : (
            '—'
          )}
        </div>
        <button
          type="button"
          aria-expanded={open}
          onClick={toggle}
          className="col-span-3 flex min-w-0 items-center gap-1 text-left font-mono text-zinc-200 xl:col-span-1"
        >
          <ChevronRight size={13} className={open ? 'shrink-0 rotate-90' : 'shrink-0'} />
          <span className="truncate">{entry.message || 'Empty message'}</span>
        </button>
        <button
          type="button"
          className="col-start-3 row-start-1 p-1 text-zinc-400 hover:text-white xl:col-auto xl:row-auto"
          aria-label="Copy log message"
          title="Copy message"
          onClick={async () => {
            try {
              await navigator.clipboard.writeText(entry.message);
              setMessage('Copied');
            } catch {
              setOpen(true);
              setMessage('Select the message to copy it.');
            }
            setTimeout(() => setMessage(''), 2000);
          }}
        >
          <Copy size={14} />
        </button>
      </div>
      {message && (
        <div role="status" className="px-4 pb-2 text-right text-amber-300">
          {message}
        </div>
      )}
      {open && (
        <pre className="mx-3 mb-3 whitespace-pre-wrap break-words rounded-lg bg-zinc-950 p-3 font-mono leading-relaxed text-zinc-200">
          {entry.message}
        </pre>
      )}
    </div>
  );
}

export default function LogsPage() {
  const [agents, setAgents] = useState<Agent[]>([]);
  const [page, setPage] = useState<LogPage>(empty);
  const [agent, setAgent] = useState('');
  const [run, setRun] = useState('');
  const [hours, setHours] = useState('24');
  const [query, setQuery] = useState('');
  const [level, setLevel] = useState<(typeof levels)[number]>('all');
  const [live, setLive] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [agentError, setAgentError] = useState(false);
  const search = useDebouncedSearch(query);
  const runId = useDebouncedSearch(run);
  const version = useRef(0);
  const start = useRef<string | undefined>();
  useEffect(() => {
    void api
      .getAgents()
      .then(setAgents)
      .catch(() => setAgentError(true));
  }, []);
  const load = useCallback(
    async (last?: LogEntry) => {
      const id = ++version.current;
      if (!last) start.current = hours ? new Date(Date.now() - Number(hours) * 3600000).toISOString() : undefined;
      setBusy(true);
      setError('');
      try {
        const result = await api.getLogPage({
          q: search,
          agent_id: Number(agent) || undefined,
          instance_id: Number(runId) || undefined,
          level: level === 'all' ? undefined : level,
          from: start.current,
          limit: 100,
          before: last?.created_at,
          before_id: last?.id,
        });
        if (id === version.current)
          setPage((prev) =>
            last
              ? { entries: [...prev.entries, ...result.entries], more: result.more, counts: prev.counts }
              : result,
          );
      } catch (e) {
        if (id === version.current) setError(e instanceof Error ? e.message : 'Could not load logs.');
      } finally {
        if (id === version.current) setBusy(false);
      }
    },
    [agent, runId, search, hours, level],
  );
  useEffect(() => {
    setPage(empty);
    void load();
  }, [load]);
  useEffect(() => {
    if (!live || busy) return;
    const timer = setInterval(() => {
      if (!document.hidden) void load();
    }, 10000);
    return () => clearInterval(timer);
  }, [live, busy, load]);
  const total = Object.values(page.counts).reduce((sum, n) => sum + n, 0);
  return (
    <div className="space-y-5">
      <SettingsHeader title="Logs" description="Inspect runtime events and open the run behind each message.">
        <button className={action} aria-pressed={live} onClick={() => setLive(!live)}>
          {live ? (
            <>
              <Pause size={14} />
              Pause · 10s
            </>
          ) : (
            <>
              <Play size={14} />
              Auto-refresh
            </>
          )}
        </button>
        <Refresh busy={busy} onClick={() => void load()} />
      </SettingsHeader>
      <div className="flex flex-wrap gap-2">
        <SearchBox label="Search log messages" value={query} onChange={setQuery} />
        <select
          aria-label="Agent"
          className={control + ' max-w-full sm:max-w-48'}
          value={agent}
          onChange={(e) => setAgent(e.target.value)}
        >
          <option value="">All agents</option>
          {agents.map((a) => (
            <option key={a.id} value={a.id}>
              {a.name}
            </option>
          ))}
        </select>
        <input
          aria-label="Run ID"
          placeholder="Run ID"
          inputMode="numeric"
          className={control + ' w-28'}
          value={run}
          onChange={(e) => {
            if (/^\d*$/.test(e.target.value)) setRun(e.target.value);
          }}
        />
        <select
          aria-label="Time range"
          value={hours}
          className={control}
          onChange={(e) => setHours(e.target.value)}
        >
          <option value="1">Last hour</option>
          <option value="24">Last 24 hours</option>
          <option value="168">Last 7 days</option>
          <option value="">All time</option>
        </select>
      </div>
      <div className="flex flex-wrap gap-2">
        {levels.map((item) => (
          <button
            key={item}
            aria-pressed={level === item}
            onClick={() => setLevel(item)}
            className={
              'flex items-center gap-2 rounded-md border px-2.5 py-1.5 text-xs capitalize ' +
              colors[item] +
              (level === item ? ' border-zinc-500 bg-zinc-800' : ' border-zinc-800 hover:border-zinc-600')
            }
          >
            {item === 'warn' ? 'Warnings' : item === 'error' ? 'Errors' : item}
            <span className="tabular-nums">{item === 'all' ? total : (page.counts[item] ?? 0)}</span>
          </button>
        ))}
      </div>
      {agentError && <Notice error>Agent list unavailable. You can still search messages and runs.</Notice>}
      {error && <Notice error>{error}</Notice>}
      <div aria-busy={busy} className={surface + ' divide-y divide-zinc-800 text-xs'}>
        <div className="hidden bg-zinc-900 font-medium text-zinc-400 xl:block">
          <div className={columns}>
            <span>Time</span>
            <span>Level</span>
            <span>Agent</span>
            <span>Run</span>
            <span>Message</span>
          </div>
        </div>
        {page.entries.map((entry) => (
          <LogRow key={entry.id} entry={entry} />
        ))}
        {!page.entries.length && !error && (
          <p className="p-8 text-center text-sm text-zinc-400">
            {busy ? 'Loading logs…' : 'No logs match these filters.'}
          </p>
        )}
      </div>
      {page.more && (
        <button
          className={action}
          disabled={busy}
          onClick={() => {
            setLive(false);
            void load(page.entries.at(-1));
          }}
        >
          Load older logs
        </button>
      )}
    </div>
  );
}
