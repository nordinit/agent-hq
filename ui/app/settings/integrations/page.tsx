'use client';
import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { ArrowLeft, ChevronRight, Copy, Plus } from 'lucide-react';
import { formatDateTime, parseDbDate } from '@/lib/date';
import {
  action,
  control,
  Notice,
  primary,
  Refresh,
  SearchBox,
  Sections,
  SettingsHeader,
  State,
  surface,
} from '@/features/settings/SettingsUI';
import { apiFetch } from '@/lib/api/http';

type Scope = { project: number; workflow: number | null };
type Filters = {
  receive: boolean;
  send: boolean;
  url: string;
  subscribe: string[];
  publish: string[];
  types: string[];
  fields: string[];
  scopes: Scope[];
};
type Entry = {
  id?: number;
  name: string;
  slug: string;
  configured?: boolean;
  revision?: number;
  role?: string;
  settings: Filters;
  enabled?: boolean;
  tenant_id?: number;
};
type Row = {
  id: number;
  integration_id: number;
  event_name: string;
  task_id: number;
  state: string;
  created_at: string;
  last_error?: string;
  attempts?: number;
};
type Directory = {
  projects: (Scope & { id: number; name: string; workflow_name: string })[];
  fields: string[];
  integrations: Entry[];
  incoming: Row[];
  history: Row[];
};
const blank: Entry = {
  name: '',
  slug: '',
  settings: {
    receive: false,
    send: false,
    url: '',
    subscribe: [],
    publish: [],
    fields: [],
    types: [],
    scopes: [],
  },
};
const url = '/api/v1/integrations';
const input = control + ' block w-full mt-1';
const panel = surface + ' p-4 space-y-4';
const tabs = ['Overview', 'Access', 'Events', 'Activity'] as const;
type Tab = (typeof tabs)[number];
const kind = (entry: Entry) => (entry.role === 'Webhook' ? 'Webhook' : 'Connected client');

function Endpoint({ value }: { value: string }) {
  const [result, setResult] = useState('');
  return (
    <div className="flex items-center gap-2 rounded-lg bg-zinc-950 p-2">
      <code className="min-w-0 flex-1 break-all text-xs">{value}</code>
      <button
        className={action}
        aria-label="Copy endpoint"
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(value);
            setResult('Copied');
          } catch {
            setResult('Copy manually');
          }
        }}
      >
        <Copy size={14} />
        {result}
      </button>
    </div>
  );
}

const labels = {
  subscribe: 'Outcomes and events to receive',
  publish: 'Permitted events to send',
  types: 'Task types · leave empty for all',
  fields: 'Evidence included in deliveries',
};
const choices = {
  subscribe: [
    'qa_pass',
    'qa_fail',
    'approved_for_merge',
    'changes_requested',
    'approval_blocked',
    'task.cancelled',
    'deployed_live',
    'live_verified',
    'uat_pass',
  ],
  publish: [
    'dev_deploy_queued',
    'dev_deploying',
    'deployed_for_qa',
    'dev_deploy_failed',
    'dev_deploy_stale_released',
    'release_candidate_saved',
    'dev_lease_released',
  ],
  types: ['backend', 'frontend', 'fullstack', 'configuration', 'ops', 'pm', 'qa'],
};
export default function Integrations() {
  const router = useRouter();
  const [data, setData] = useState<Directory>();
  const [editing, setEditing] = useState(false);
  const [item, pick] = useState<Entry>(blank);
  const [tab, setTab] = useState<Tab>('Overview');
  const [notice, say] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [query, setQuery] = useState('');
  const [type, setType] = useState('');
  const [status, setStatus] = useState('');
  const [accessQuery, setAccessQuery] = useState('');
  const initial = data?.integrations.find((x) => x.id === item.id) ?? blank;
  const dirty = editing && JSON.stringify(item) !== JSON.stringify(initial);
  function mayLeave() {
    return !dirty || window.confirm('Discard unsaved integration changes?');
  }
  useEffect(() => {
    if (!dirty) return;
    const beforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = true;
    };
    const navigate = (e: MouseEvent) => {
      if (
        e.target instanceof Element &&
        e.target.closest('a[href]') &&
        !e.ctrlKey &&
        !e.metaKey &&
        !window.confirm('Discard unsaved integration changes?')
      ) {
        e.preventDefault();
        e.stopPropagation();
      }
    };
    const changePage = (e: Event) => {
      if (!window.confirm('Discard unsaved integration changes?')) e.preventDefault();
    };
    window.addEventListener('settings:navigate', changePage);
    window.addEventListener('beforeunload', beforeUnload);
    document.addEventListener('click', navigate, true);
    return () => {
      window.removeEventListener('settings:navigate', changePage);
      window.removeEventListener('beforeunload', beforeUnload);
      document.removeEventListener('click', navigate, true);
    };
  }, [dirty]);
  function open(entry?: Entry, section: Tab = 'Overview') {
    pick(entry ?? blank);
    setEditing(!!entry);
    setTab(section);
    setAccessQuery('');
    setError('');
    say('');
    const path = '/settings/integrations';
    router.replace(entry?.id ? path + '?integration=' + entry.id : path, { scroll: false });
  }
  function failure(e: unknown) {
    setError(e instanceof Error ? e.message : 'Unable to load integrations.');
  }
  const refresh = useCallback(async (id?: number, retryId?: number) => {
    setBusy(true);
    setError('');
    say('');
    try {
      if (retryId) await apiFetch(url + '/deliveries/' + retryId + '/retry', { method: 'POST' });
      const d = await apiFetch<Directory>(url);
      setData(d);
      const selected = d.integrations.find((x) => x.id === id);
      if (selected) {
        pick(selected);
        setEditing(true);
      }
      if (retryId) say('Delivery queued for retry.');
    } catch (e) {
      failure(e);
    } finally {
      setBusy(false);
    }
  }, []);
  useEffect(() => {
    const id = Number(new URLSearchParams(window.location.search).get('integration'));
    void refresh(id);
  }, [refresh]);
  const s = item.settings;
  function update(changes: Partial<Filters>) {
    setError('');
    say('');
    pick({ ...item, settings: { ...s, ...changes } });
  }
  function checks(k: keyof typeof labels) {
    const selected = s[k];
    const names = k === 'fields' ? data?.fields : choices[k];
    return (
      <fieldset className="space-y-2">
        <legend className="text-slate-400">{labels[k]}</legend>
        <div className="flex flex-wrap gap-x-5 gap-y-2">
          {Array.from(new Set([...(names ?? []), ...selected])).map((n) => (
            <label key={n}>
              <input
                type="checkbox"
                checked={selected.includes(n)}
                onChange={(e) =>
                  update({ [k]: e.target.checked ? [...selected, n] : selected.filter((x) => x !== n) })
                }
              />{' '}
              {n}
            </label>
          ))}
        </div>
        {k !== 'fields' && (
          <input
            className={input}
            placeholder="Add a custom key and press Enter"
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                const n = e.currentTarget.value.trim();
                if (/^[a-z][a-z0-9_.-]{0,70}$/.test(n) && !selected.includes(n)) {
                  update({ [k]: [...selected, n] });
                  e.currentTarget.value = '';
                }
              }
            }}
          />
        )}
      </fieldset>
    );
  }
  function scope(project: number, workflow: number | null, label: string) {
    const match = (x: Scope) => x.project === project && x.workflow === workflow;
    const all = workflow !== null && s.scopes.some((x) => x.project === project && x.workflow === null);
    return (
      <label className="block py-1" key={workflow ?? 'all'}>
        <input
          type="checkbox"
          disabled={all}
          checked={all || s.scopes.some(match)}
          onChange={(e) =>
            update({
              scopes: e.target.checked
                ? [...s.scopes.filter((x) => workflow !== null || x.project !== project), { project, workflow }]
                : s.scopes.filter((x) => !match(x)),
            })
          }
        />{' '}
        {label}
      </label>
    );
  }
  async function save() {
    setBusy(true);
    setError('');
    say('');
    try {
      const { id } = await apiFetch<{ id: number }>(url, { method: 'POST', body: JSON.stringify(item) });
      const d = await apiFetch<Directory>(url);
      setData(d);
      const saved = d.integrations.find((x) => x.id === id);
      if (!saved) throw new Error('Saved integration unavailable. Refresh the directory.');
      open(saved, item.id ? tab : 'Access');
      say(
        item.id
          ? 'Integration saved.'
          : 'Webhook created. Select access, then configure event directions and signing.',
      );
    } catch (e) {
      failure(e);
    } finally {
      setBusy(false);
    }
  }
  const list =
    data?.integrations.filter(
      (i) =>
        (i.name + ' ' + i.slug).toLowerCase().includes(query.trim().toLowerCase()) &&
        (!type || type === kind(i)) &&
        (!status || status === (i.enabled ? 'enabled' : 'disabled')),
    ) ?? [];
  const activity = data
    ? [
        ...data.history.map((r) => ({ ...r, outgoing: true })),
        ...data.incoming.map((r) => ({ ...r, outgoing: false })),
      ].sort((a, b) => parseDbDate(b.created_at).getTime() - parseDbDate(a.created_at).getTime())
    : [];
  const events = activity.filter((r) => r.integration_id === item.id);
  const feedback = (
    <>
      {error && <Notice error>{error}</Notice>}
      {notice && <Notice>{notice}</Notice>}
    </>
  );
  if (!editing || !data)
    return (
      <div className="space-y-5">
        <SettingsHeader
          title="Integrations"
          description="Manage connected clients and exchange workflow events with other services."
        >
          <Refresh busy={busy} onClick={() => void refresh()} />
          <button className={primary} disabled={!data || busy} onClick={() => open(blank)}>
            <Plus size={15} />
            New integration
          </button>
        </SettingsHeader>
        {feedback}
        <div className="flex flex-wrap gap-2">
          <SearchBox label="Search by name or key" value={query} onChange={setQuery} />
          <select
            className={control}
            aria-label="Integration type"
            value={type}
            onChange={(e) => setType(e.target.value)}
          >
            <option value="">All types</option>
            <option>Webhook</option>
            <option>Connected client</option>
          </select>
          <select
            className={control}
            aria-label="Integration status"
            value={status}
            onChange={(e) => setStatus(e.target.value)}
          >
            <option value="">All states</option>
            <option value="enabled">Enabled</option>
            <option value="disabled">Disabled</option>
          </select>
        </div>
        <div className={surface + ' divide-y divide-zinc-800'}>
          {list.map((i) => {
            const last = activity.find((r) => r.integration_id === i.id);
            return (
              <button
                key={i.id}
                disabled={busy}
                onClick={() => open(i)}
                className="grid w-full grid-cols-[1fr_auto] items-center gap-3 px-4 py-4 text-left text-sm text-zinc-300 hover:bg-zinc-800/60 xl:grid-cols-[minmax(0,1fr)_9rem_8rem_10rem_auto]"
              >
                <span className="min-w-0">
                  <strong className="block truncate font-medium text-white">{i.name}</strong>
                  <code className="break-all text-xs text-zinc-400">{i.slug}</code>
                </span>
                <span>{kind(i)}</span>
                <State
                  tone={
                    !i.enabled
                      ? 'muted'
                      : !i.configured && (i.settings.receive || i.settings.send)
                        ? 'warn'
                        : 'good'
                  }
                >
                  {!i.enabled
                    ? 'Disabled'
                    : !i.configured && (i.settings.receive || i.settings.send)
                      ? 'Key missing'
                      : 'Enabled'}
                </State>
                <span className="text-xs text-zinc-400">
                  {last ? 'Last event · ' + formatDateTime(last.created_at) : 'No recent events'}
                </span>
                <ChevronRight className="hidden text-zinc-500 xl:block" size={16} />
              </button>
            );
          })}
          {!list.length && (
            <p className="p-8 text-center text-sm text-zinc-400">
              {busy
                ? 'Loading integrations…'
                : !data
                  ? 'Refresh to try again.'
                  : data.integrations.length
                    ? 'No matching integrations.'
                    : 'Create a webhook or connect a client to get started.'}
            </p>
          )}
        </div>
      </div>
    );
  const endpoint = '/integration-events/' + item.tenant_id + '/' + item.slug;
  const term = accessQuery.trim().toLowerCase();
  const projects = data.projects
    .filter((p, n, a) => a.findIndex((x) => x.id === p.id) === n)
    .filter(
      (p) =>
        p.name.toLowerCase().includes(term) ||
        data.projects.some((w) => w.id === p.id && w.workflow_name?.toLowerCase().includes(term)),
    );
  return (
    <div className="space-y-5 text-sm text-zinc-200">
      <button
        className="flex items-center gap-1 text-xs text-zinc-400 hover:text-white"
        disabled={busy}
        onClick={() => {
          if (mayLeave()) open();
        }}
      >
        <ArrowLeft size={14} />
        Integrations
      </button>
      <SettingsHeader
        title={item.name || 'New integration'}
        description={
          item.id
            ? kind(item) + ' · ' + item.slug
            : 'Create a webhook. You can set permissions before enabling any events.'
        }
      >
        {item.id && <State tone={item.enabled ? 'good' : 'muted'}>{item.enabled ? 'Enabled' : 'Disabled'}</State>}
        {item.id && (
          <Refresh
            busy={busy}
            onClick={() => {
              if (mayLeave()) {
                pick(initial);
                void refresh(item.id);
              }
            }}
          />
        )}
      </SettingsHeader>
      {feedback}
      {item.id && <Sections items={tabs} current={tab} onChange={setTab} />}
      <fieldset disabled={busy} className="min-w-0 space-y-4">
        {!item.id ? (
          <div className={panel}>
            <label className="block">
              Name
              <input
                className={input}
                maxLength={100}
                placeholder="Inventory"
                value={item.name}
                onChange={(e) => pick({ ...item, name: e.target.value })}
              />
            </label>
            <label className="block">
              Unique key
              <input
                className={input}
                maxLength={61}
                placeholder="inventory"
                value={item.slug}
                onChange={(e) => pick({ ...item, slug: e.target.value })}
              />
            </label>
            <p className="text-xs text-zinc-400">
              Start with a lowercase letter. Use 2–61 lowercase letters, digits, hyphens or underscores. This key
              becomes part of the endpoint.
            </p>
          </div>
        ) : (
          <>
            {tab === 'Overview' && (
              <>
                <section className={surface + ' divide-y divide-zinc-800'}>
                  <div className="flex flex-wrap items-center justify-between gap-3 p-4">
                    <span>Webhook signing key</span>
                    <State tone={item.configured ? 'good' : 'muted'}>
                      {item.configured ? 'Available' : 'Not configured'}
                    </State>
                  </div>
                  <button
                    onClick={() => setTab('Access')}
                    className="flex w-full flex-wrap justify-between gap-3 p-4 hover:bg-zinc-800/50"
                  >
                    Project and workflow access
                    <span className="text-amber-300">{s.scopes.length} selections →</span>
                  </button>
                  <button
                    onClick={() => setTab('Events')}
                    className="flex w-full flex-wrap justify-between gap-3 p-4 hover:bg-zinc-800/50"
                  >
                    Event directions
                    <span className="text-amber-300">
                      {s.receive ? 'From Agent HQ' : ' '}
                      {s.send && s.receive ? ' · ' : ''}
                      {s.send ? 'To Agent HQ' : ''}
                      {!s.receive && !s.send ? 'Configure' : ''} →
                    </span>
                  </button>
                  <button
                    onClick={() => setTab('Activity')}
                    className="flex w-full flex-wrap justify-between gap-3 p-4 hover:bg-zinc-800/50"
                  >
                    Last event
                    <span className="text-amber-300">
                      {events.length ? formatDateTime(events[0].created_at) : 'No recent events'} →
                    </span>
                  </button>
                </section>
              </>
            )}
            {tab === 'Access' && (
              <>
                {item.role !== 'Webhook' && (
                  <Link className={action} href={'/settings/integrations/' + item.id}>
                    Manage client credentials and API / MCP permissions ↗
                  </Link>
                )}
                <section className={panel}>
                  <h3 className="font-semibold">Project and workflow access</h3>
                  <SearchBox label="Find projects and workflows" value={accessQuery} onChange={setAccessQuery} />
                  {!projects.length && <Notice>No projects or workflows found.</Notice>}
                  {projects.map((p) => (
                    <details
                      key={p.id}
                      className="border-t border-zinc-800 pt-3"
                      open={!!term || s.scopes.some((x) => x.project === p.id)}
                    >
                      <summary className="cursor-pointer font-medium">{p.name}</summary>
                      <div className="mt-2 border-l border-zinc-700 pl-4 text-zinc-300">
                        {scope(p.id, null, 'All workflows, including future workflows')}
                        {data.projects
                          .filter(
                            (w) =>
                              w.id === p.id &&
                              w.workflow !== null &&
                              (p.name.toLowerCase().includes(term) ||
                                w.workflow_name?.toLowerCase().includes(term)),
                          )
                          .map((w) => scope(p.id, w.workflow, w.workflow_name))}
                      </div>
                    </details>
                  ))}
                </section>
                <section className={panel}>{checks('types')}</section>
              </>
            )}
            {tab === 'Events' && (
              <>
                <section className={panel}>
                  <h3 className="font-semibold">Event directions</h3>
                  <label className="block">
                    <input
                      type="checkbox"
                      checked={s.receive}
                      onChange={(e) => update({ receive: e.target.checked })}
                    />{' '}
                    Agent HQ → {item.name}
                  </label>
                  <label className="block">
                    <input type="checkbox" checked={s.send} onChange={(e) => update({ send: e.target.checked })} />{' '}
                    {item.name} → Agent HQ
                  </label>
                  {!item.configured && (
                    <p className="break-all text-xs text-amber-300">
                      Install the host signing key at ~/.config/agent-hq/integration-keys/{item.tenant_id}-
                      {item.slug}.key before enabling events.
                    </p>
                  )}
                  {(s.receive || s.send) && !s.scopes.length && (
                    <button onClick={() => setTab('Access')} className="text-amber-300">
                      Select a project or workflow in Access →
                    </button>
                  )}
                </section>
                {s.receive && (
                  <section className={panel}>
                    <h3 className="font-semibold">From Agent HQ</h3>
                    <label className="block">
                      Webhook URL
                      <input
                        type="url"
                        className={input}
                        value={s.url}
                        onChange={(e) => update({ url: e.target.value })}
                      />
                    </label>
                    {checks('subscribe')}
                    {checks('fields')}
                  </section>
                )}
                {s.send && (
                  <section className={panel}>
                    <h3 className="font-semibold">To Agent HQ · POST to this path on your API host</h3>
                    <Endpoint key={endpoint} value={endpoint} />
                    {checks('publish')}
                  </section>
                )}
              </>
            )}
            {tab === 'Activity' && (
              <section className={surface + ' divide-y divide-zinc-800'}>
                {!events.length && <p className="p-6 text-center text-zinc-400">No recent events.</p>}
                {events.map((r) => (
                  <div key={String(r.outgoing) + r.id} className="space-y-2 p-4">
                    <div className="flex flex-wrap items-center gap-3">
                      <span className="break-all font-medium">{r.event_name}</span>
                      <State tone={r.state === 'failed' ? 'bad' : 'muted'}>{r.state}</State>
                      {r.outgoing && r.state === 'failed' && (
                        <button
                          className={action}
                          disabled={dirty || !item.enabled}
                          onClick={() => void refresh(item.id, r.id)}
                        >
                          Retry
                        </button>
                      )}
                    </div>
                    <p className="text-xs text-zinc-400">
                      {r.outgoing ? 'From' : 'To'} Agent HQ · Task #{r.task_id} · {formatDateTime(r.created_at)}
                      {r.attempts !== undefined ? ' · Attempts ' + r.attempts : ''}
                    </p>
                    {r.last_error && <p className="break-words text-xs text-rose-300">{r.last_error}</p>}
                  </div>
                ))}
              </section>
            )}
          </>
        )}
      </fieldset>
      {(!item.id || dirty) && (
        <div className="sticky bottom-2 flex flex-wrap items-center justify-end gap-3 rounded-xl border border-zinc-700 bg-zinc-900 p-3 shadow-xl">
          {dirty && <span className="mr-auto text-xs text-amber-300">Unsaved changes</span>}
          <button className={action} disabled={busy} onClick={() => (item.id ? pick(initial) : open())}>
            {item.id ? 'Discard' : 'Cancel'}
          </button>
          <button
            className={primary}
            disabled={busy || !item.name.trim() || !item.slug.trim()}
            onClick={() => void save()}
          >
            {item.id ? 'Save integration' : 'Create webhook'}
          </button>
        </div>
      )}
    </div>
  );
}
