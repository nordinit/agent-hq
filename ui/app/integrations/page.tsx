'use client';
import { useEffect, useState } from 'react';
import Link from 'next/link';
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
const input = 'rounded-lg bg-slate-950 border border-slate-700 px-3 py-2 w-full';
const button = 'rounded-lg border border-slate-600 px-3 py-2 text-sm hover:bg-slate-800';
const panel = 'rounded-xl border border-slate-800 bg-slate-900/60 p-5 space-y-4';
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
  const [data, setData] = useState<Directory>(),
    [item, pick] = useState<Entry>(blank),
    [notice, say] = useState('');
  function error(e: unknown) {
    say(e instanceof Error ? e.message : 'Could not load integrations');
  }
  async function load(id?: number) {
    const d = await apiFetch<Directory>(url);
    setData(d);
    pick(d.integrations.find((x) => x.id === id) ?? d.integrations[0] ?? blank);
  }
  useEffect(() => {
    void load().catch(error);
  }, []);
  const s = item.settings;
  function update(changes: Partial<Filters>) {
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
                ? [
                    ...s.scopes.filter((x) => workflow !== null || x.project !== project),
                    { project, workflow },
                  ]
                : s.scopes.filter((x) => !match(x)),
            })
          }
        />{' '}
        {label}
      </label>
    );
  }
  async function save() {
    const { id } = await apiFetch<{ id: number }>(url, { method: 'POST', body: JSON.stringify(item) });
    await load(id);
    say('Saved. Only events within the selected scope are allowed.');
  }
  return (
    <main className="mx-auto max-w-6xl space-y-6 p-6 text-sm text-slate-200">
      <header className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold text-white">Integrations</h1>
          <p className="text-slate-400">Manage connected clients, workflow events and delivery history.</p>
        </div>
        <div className="flex gap-2">
          <button
            className={button}
            onClick={() => {
              pick(blank);
              say('');
            }}
          >
            New integration
          </button>
        </div>
      </header>
      {notice && (
        <p role="status" className="rounded bg-slate-800 p-3">
          {notice}
        </p>
      )}
      {data && (
        <div className="grid gap-6 md:grid-cols-[240px_minmax(0,1fr)]">
          <nav className="space-y-2">
            {data.integrations.map((i) => (
              <button
                key={i.id}
                className={
                  'block w-full rounded-lg px-4 py-3 text-left ' +
                  (i.id === item.id ? 'bg-cyan-950 text-cyan-200' : 'hover:bg-slate-800')
                }
                onClick={() => {
                  pick(i);
                  say('');
                }}
              >
                {i.name}
                <span className="block text-xs text-slate-400">
                  {i.enabled ? (i.role === 'Webhook' ? 'Webhook' : 'Connected client') : 'Disabled'}
                </span>
              </button>
            ))}
          </nav>
          <div className="space-y-4">
            <section className={panel}>
              <h2 className="text-lg font-medium">{item.name || 'New integration'}</h2>
              {item.id ? (
                <p className="text-sm text-slate-400">
                  {item.slug} ·{' '}
                  {item.configured ? 'Signing key available' : 'Signing key required for events'}
                </p>
              ) : (
                <>
                  <input
                    className={input}
                    placeholder="Name"
                    value={item.name}
                    onChange={(e) => pick({ ...item, name: e.target.value })}
                  />
                  <input
                    className={input}
                    placeholder="Unique key, e.g. inventory"
                    value={item.slug}
                    onChange={(e) => pick({ ...item, slug: e.target.value })}
                  />
                </>
              )}
              {item.id && item.role !== 'Webhook' && (
                <Link className="block text-cyan-300" href={'/integrations/' + item.id}>
                  Manage client credentials and API / MCP permissions ↗
                </Link>
              )}
              <div className="flex flex-wrap gap-6">
                <label>
                  <input
                    type="checkbox"
                    checked={s.receive}
                    onChange={(e) => update({ receive: e.target.checked })}
                  />{' '}
                  Receive events from Agent HQ
                </label>
                <label>
                  <input
                    type="checkbox"
                    checked={s.send}
                    onChange={(e) => update({ send: e.target.checked })}
                  />{' '}
                  Send events to Agent HQ
                </label>
              </div>
              {(s.receive || s.send) && !item.configured && (
                <p>
                  Install a signing key on the host under ~/.config/agent-hq/integration-keys/
                  {item.tenant_id ?? 'TENANT'}-{item.slug || 'KEY'}.key
                </p>
              )}
            </section>
            {(s.send || s.receive) && (
              <section className={panel}>
                <h2 className="font-medium">Project and workflow access</h2>
                {data.projects
                  .filter((p, n, a) => a.findIndex((x) => x.id === p.id) === n)
                  .map((p) => (
                    <details key={p.id} open={s.scopes.some((x) => x.project === p.id)}>
                      <summary className="cursor-pointer">{p.name}</summary>
                      <div className="pl-5">
                        {scope(p.id, null, 'All workflows, including future workflows')}
                        {data.projects
                          .filter((x) => x.id === p.id && x.workflow !== null)
                          .map((x) => scope(p.id, x.workflow, x.workflow_name))}
                      </div>
                    </details>
                  ))}
                {checks('types')}
              </section>
            )}
            {s.receive && (
              <section className={panel}>
                <label>
                  Webhook URL
                  <input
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
                <p>
                  POST /integration-events/{item.tenant_id}/{item.slug}
                </p>
                {checks('publish')}
              </section>
            )}
            <button
              className="rounded-lg bg-cyan-300 px-4 py-2 font-semibold text-slate-950"
              onClick={() => void save().catch(error)}
            >
              Save integration
            </button>
            {item.id && (
              <section className={panel}>
                <div className="flex items-center justify-between">
                  <h2>Event activity</h2>
                  <button className={button} onClick={() => void load(item.id).catch(error)}>
                    Refresh
                  </button>
                </div>
                {(['history', 'incoming'] as const).map((k) => (
                  <div key={k}>
                    <h3 className="text-slate-400">{k === 'history' ? 'From Agent HQ' : 'To Agent HQ'}</h3>
                    {data[k]
                      .filter((x) => x.integration_id === item.id)
                      .map((r) => (
                        <div className="border-b border-slate-800 py-2" key={r.id}>
                          #{r.task_id} · {r.event_name} · {r.state}{' '}
                          {r.attempts !== undefined && ' · attempts ' + r.attempts}{' '}
                          <small>{new Date(r.created_at).toLocaleString()}</small> {r.last_error}{' '}
                          {r.state === 'failed' && k === 'history' && (
                            <button
                              className={button}
                              onClick={() =>
                                void apiFetch(url + '/deliveries/' + r.id + '/retry', { method: 'POST' })
                                  .then(() => load(item.id))
                                  .catch(error)
                              }
                            >
                              Retry
                            </button>
                          )}
                        </div>
                      ))}
                  </div>
                ))}
              </section>
            )}
          </div>
        </div>
      )}
    </main>
  );
}
