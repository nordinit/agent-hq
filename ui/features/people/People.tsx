'use client';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import RoleEditor from './RoleEditor';
import {
  button,
  call,
  includesScope,
  input,
  panel,
  parseScope,
  scopeName,
  scopeValue,
  type Scope,
  type Directory,
  type Grant,
  type Role,
  type User,
} from './model';

export default function People({ scope: fixed }: { scope?: Scope }) {
  const [d, setDirectory] = useState<Directory>(),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(false);
  const [tab, setTab] = useState('users'),
    [userId, setUser] = useState(0),
    [roleId, setRole] = useState(0),
    [scope, setScope] = useState(fixed ? scopeValue(fixed) : 'all');
  const [editor, setEditor] = useState<{ initial?: Role; duplicate: boolean }>(),
    [inviting, setInviting] = useState(false),
    [link, setLink] = useState('');
  const [delegable, setDelegable] = useState(false),
    [inspect, setInspect] = useState('');
  async function refresh() {
    setDirectory(await call<Directory>('directory'));
  }
  useEffect(() => {
    refresh().catch((e) => setError(e.message));
  }, []);
  useEffect(() => {
    if (fixed) return;
    const sync = () => setTab(location.hash.startsWith('#roles') ? 'roles' : 'users');
    sync();
    window.addEventListener('hashchange', sync);
    return () => window.removeEventListener('hashchange', sync);
  }, [fixed]);
  async function change(
    path: string,
    method: string,
    body?: unknown,
    done?: (result: { id?: number; invitation?: string }) => void,
  ) {
    setBusy(true);
    setError('');
    try {
      const result = await call<{ id?: number; invitation?: string }>(path, method, body);
      await refresh();
      done?.(result);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }
  const notice = error && (
    <p role="alert" className="rounded-md bg-red-950 p-3 text-red-200">
      {error}
    </p>
  );
  if (!d) return <div>{notice || 'Loading people…'}</div>;
  const user = d.users.find((u) => u.id === userId);
  const manageSelectedUser =
    user && (!user.tenant_operator || d.manageOperators) && (d.owner || (d.managePeople && !user.owner && !d.protectedAccounts.includes(user.id)));
  const scopes = [
    parseScope('all'),
    ...d.projects.map((p) => parseScope('p' + p.id)),
    ...d.workflows.map((w) => parseScope('w' + w.id)),
  ];
  const selectedScope = fixed ?? parseScope(scope);
  const choices = d.roles.filter(
    (r) =>
      ((!selectedScope.project_id && !selectedScope.workflow_id) ||
        !r.permissions.some((k) => ['roles.manage', 'people.invite', 'people.manage'].includes(k))) &&
      (d.owner || d.delegation.some((g) => g.role_id === r.id && includesScope(d, g, selectedScope))),
  );
  const allowedRole = choices.find((r) => r.id === roleId);
  function inviteLink(token: string, email: string) {
    setLink(location.origin + '/login#' + new URLSearchParams({ invite: token, email }).toString());
  }
  function account(u: User, operation: string) {
    if (
      ['reset', 'disable', 'make_owner', 'remove_owner', 'make_operator', 'remove_operator'].includes(operation) &&
      !window.confirm(operation.replace('_', ' ') + ' for ' + u.name + '?')
    )
      return;
    void change('users/' + u.id, 'PUT', { operation }, (result) => {
      if (result.invitation && u.email) inviteLink(result.invitation, u.email);
    });
  }
  function showGrant(g: Grant) {
    const direct = !fixed || scopeValue(g) === scopeValue(fixed);
    const inherited = !!fixed && !direct;
    return (
      <div key={g.id} className="flex flex-wrap items-center gap-3 border-b border-slate-700 py-2 text-sm">
        {fixed && <strong>{d!.users.find((u) => u.id === g.person_id)?.name}</strong>}
        <a className="text-amber-300" href={'/settings/people#roles-' + g.role_id}>
          {g.role_name}
        </a>
        <span>
          {inherited ? 'Inherited from ' : ''}
          {scopeName(d!, g)}
          {g.delegable ? ' · Can assign this role' : ''}
        </span>
        {inherited && (
          <a className="underline" href={g.project_id ? '/projects/' + g.project_id : '/settings/people'}>
            Manage at source
          </a>
        )}
        {direct &&
          (d!.owner ||
            (!g.delegable &&
              d!.delegation.some(
                (source) => source.role_id === g.role_id && includesScope(d!, source, g),
              ))) && (
            <button
              className="ml-auto text-slate-400"
              disabled={busy}
              onClick={() => change('assignments/' + g.id, 'DELETE')}
            >
              Remove
            </button>
          )}
      </div>
    );
  }
  const assign = (
    <form
      className="flex flex-wrap items-center gap-2"
      onSubmit={(e) => {
        e.preventDefault();
        if (user && allowedRole)
          void change('assignments', 'POST', {
            person_id: user.id,
            role_id: allowedRole.id,
            ...selectedScope,
            delegable,
          });
      }}
    >
      {fixed && (
        <select
          aria-label="Person"
          className={input}
          value={userId}
          onChange={(e) => setUser(Number(e.target.value))}
        >
          <option value="0">Select person</option>
          {d.users
            .filter((u) => !u.disabled)
            .map((u) => (
              <option key={u.id} value={u.id}>
                {u.name}
              </option>
            ))}
        </select>
      )}
      {!fixed && (
        <select
          aria-label="Assignment scope"
          className={input}
          value={scope}
          onChange={(e) => setScope(e.target.value)}
        >
          {scopes.map((s) => (
            <option key={scopeValue(s)} value={scopeValue(s)}>
              {scopeName(d, s)}
            </option>
          ))}
        </select>
      )}
      <select
        className={input}
        aria-label="Role"
        value={allowedRole?.id ?? 0}
        onChange={(e) => {
          setRole(Number(e.target.value));
          setDelegable(false);
        }}
      >
        <option value="0">Select role</option>
        {choices.map((r) => (
          <option key={r.id} value={r.id}>
            {r.name}
          </option>
        ))}
      </select>
      {d.owner &&
        allowedRole &&
        !allowedRole.permissions.some((k) =>
          ['roles.manage', 'people.invite', 'people.manage'].includes(k),
        ) && (
          <label className="text-sm">
            <input type="checkbox" checked={delegable} onChange={(e) => setDelegable(e.target.checked)} /> Can
            assign this role
          </label>
        )}
      <button className={button} disabled={busy || !user || !allowedRole}>
        Assign
      </button>
    </form>
  );
  if (fixed)
    return (
      <section className={panel}>
        <h2 className="font-semibold">People with access</h2>
        {notice}
        {d.grants.filter((g) => includesScope(d, g, fixed)).map(showGrant)}
        {assign}
      </section>
    );
  return (
    <div data-tour-target="settings-people" className="space-y-4 text-slate-200">
      <header className="flex flex-wrap items-center justify-between">
        <h2 className="text-xl font-semibold">People</h2>
        <Link className="text-sm text-amber-300" href="/tasks">
          Tasks
        </Link>
      </header>
      <nav className="flex gap-4 border-b border-slate-700">
        {['users', ...(d.manageRoles ? ['roles'] : [])].map((t) => (
          <button
            key={t}
            className={
              'capitalize pb-2 ' + (tab === t ? 'border-b-2 border-amber-400 text-white' : 'text-slate-400')
            }
            onClick={() => {
              setTab(t);
              setEditor(undefined);
              history.replaceState(null, '', '#' + t);
            }}
          >
            {t}
          </button>
        ))}
      </nav>
      {notice}
      {link && (
        <section className={panel}>
          <label className="block">
            Single-use account link · expires in 48 hours
            <input
              aria-label="Account link"
              className={input + ' w-full mt-2'}
              readOnly
              value={link}
              onFocus={(e) => e.target.select()}
            />
          </label>
          <button className={button} onClick={() => setLink('')}>
            Dismiss
          </button>
        </section>
      )}
      {tab === 'roles' && d.manageRoles ? (
        <>
          {editor ? (
            <RoleEditor
              key={(editor.initial?.id ?? 0) + String(editor.duplicate)}
              directory={d}
              initial={editor.initial}
              duplicate={editor.duplicate}
              busy={busy}
              cancel={() => setEditor(undefined)}
              save={(body, id) =>
                change(id ? 'roles/' + id : 'roles', id ? 'PUT' : 'POST', body, () => setEditor(undefined))
              }
            />
          ) : (
            <>
              <button className={button} onClick={() => setEditor({ duplicate: false })}>
                Create role
              </button>
              {d.roles.map((r) => (
                <article className={panel} id={'roles-' + r.id} key={r.id}>
                  <strong>{r.name}</strong>
                  <p>{r.description}</p>
                  <p className="text-sm text-slate-400">
                    {r.permissions.map((k) => d.catalog[k]).join(' · ')}
                  </p>
                  <p className="text-sm">
                    {d.grants
                      .filter((g) => g.role_id === r.id)
                      .map((g) => d.users.find((u) => u.id === g.person_id)?.name + ' · ' + scopeName(d, g))
                      .join(', ') || 'No assignments'}
                  </p>
                  <div className="flex gap-2">
                    <button className={button} onClick={() => setEditor({ initial: r, duplicate: false })}>
                      Edit
                    </button>
                    <button className={button} onClick={() => setEditor({ initial: r, duplicate: true })}>
                      Duplicate
                    </button>
                    {!d.grants.some((g) => g.role_id === r.id) && (
                      <button
                        className={button}
                        disabled={busy}
                        onClick={() => {
                          if (confirm('Delete ' + r.name + '?')) void change('roles/' + r.id, 'DELETE');
                        }}
                      >
                        Delete role
                      </button>
                    )}
                  </div>
                </article>
              ))}
            </>
          )}
        </>
      ) : (
        <>
          {d.invite && (
            <button className={button} onClick={() => setInviting(!inviting)}>
              {inviting ? 'Cancel invitation' : 'Invite person'}
            </button>
          )}
          {inviting && (
            <form
              className={panel}
              onSubmit={(e) => {
                e.preventDefault();
                const f = new FormData(e.currentTarget);
                const email = String(f.get('email'));
                void change('users', 'POST', { name: f.get('name'), email, owner: f.has('owner'), tenant_operator: f.has('tenant_operator') }, (r) => {
                  setUser(r.id!);
                  inviteLink(r.invitation!, email);
                  setInviting(false);
                });
              }}
            >
              <label className="block">
                Display name <input className={input} required name="name" />
              </label>
              <label className="block">
                Login email <input className={input} required type="email" name="email" />
              </label>
              {d.owner && (
                <label className="block">
                  <input type="checkbox" name="owner" /> Workspace owner
                </label>
              )}
              {d.manageOperators && (
                <label className="block">
                  <input type="checkbox" name="tenant_operator" /> Tenant operator
                </label>
              )}
              <button className={button} disabled={busy}>
                Create invitation link
              </button>
            </form>
          )}
          <div className="grid gap-4 md:grid-cols-[minmax(12rem,1fr)_3fr]">
            <div className={panel}>
              {d.users.length === 0 && 'No users yet.'}
              {d.users.map((u) => (
                <button
                  key={u.id}
                  className={'block text-left w-full rounded p-2 ' + (u.id === userId ? 'bg-slate-700' : '')}
                  onClick={() => {
                    setUser(u.id);
                    setInspect('');
                  }}
                >
                  <strong>{u.name}</strong>
                  <span className="block text-xs text-slate-400">
                    {u.disabled ? 'Disabled' : u.pending ? 'Invited' : u.tenant_operator ? 'Tenant operator' : u.owner ? 'Workspace owner' : u.email}
                  </span>
                </button>
              ))}
            </div>
            {user && (
              <section className={panel}>
                <h3 className="text-lg font-semibold">{user.name}</h3>
                <p>
                  {user.email}
                  {user.owner ? ' · Workspace owner' : ''}{user.tenant_operator ? ' · Tenant operator' : ''}
                </p>
                {manageSelectedUser && (
                  <form
                    onSubmit={(e) => {
                      e.preventDefault();
                      void change('users/' + user.id, 'PUT', {
                        operation: 'rename',
                        name: new FormData(e.currentTarget).get('name'),
                      });
                    }}
                    key={user.id}
                  >
                    <label>
                      Display name <input className={input} required name="name" defaultValue={user.name} />
                    </label>{' '}
                    <button className={button} disabled={busy}>
                      Save name
                    </button>
                  </form>
                )}
                {manageSelectedUser && (
                  <div className="flex flex-wrap gap-2">
                    {[
                      ...(d.owner && !user.disabled ? ['reset'] : []),
                      user.disabled ? 'enable' : 'disable',
                      ...(d.manageOperators ? [user.tenant_operator ? 'remove_operator' : 'make_operator'] : []),
                      ...(d.owner ? [user.owner ? 'remove_owner' : 'make_owner'] : []),
                    ].map((op) => (
                      <button key={op} disabled={busy} className={button} onClick={() => account(user, op)}>
                        {
                          {
                            reset: 'New sign-in link',
                            enable: 'Enable',
                            disable: 'Disable',
                            make_operator: 'Grant tenant operator',
                            remove_operator: 'Remove tenant operator',
                            make_owner: 'Make owner',
                            remove_owner: 'Remove ownership',
                          }[op]
                        }
                      </button>
                    ))}
                    {!user.owner && !user.tenant_operator && (
                      <button
                        className={button}
                        disabled={busy}
                        onClick={() => {
                          if (confirm('Permanently delete ' + user.name + ' and revoke all their access?'))
                            void change('users/' + user.id, 'DELETE', undefined, () => setUser(0));
                        }}
                      >
                        Delete user
                      </button>
                    )}
                  </div>
                )}
                <h4 className="font-medium">Role assignments</h4>
                {d.grants.filter((g) => g.person_id === user.id).map(showGrant)}
                {assign}
                <h4 className="font-medium">
                  {d.manageRoles ? 'Effective access' : 'Access through visible assignments'}
                </h4>
                <select
                  aria-label="Inspect access in scope"
                  className={input}
                  value={inspect}
                  onChange={(e) => setInspect(e.target.value)}
                >
                  <option value="">Choose a project or workflow</option>
                  {scopes.map((s) => (
                    <option key={scopeValue(s)} value={scopeValue(s)}>
                      {scopeName(d, s)}
                    </option>
                  ))}
                </select>
                {inspect && (
                  <div className="text-sm">
                    {user.disabled
                      ? 'Account disabled'
                      : user.tenant_operator
                        ? 'Operator access across this tenant.'
                      : user.owner
                        ? 'All task and workflow permissions through workspace ownership.'
                        : Object.entries(d.catalog).map(([key, label]) => {
                            const via = d.grants.filter(
                              (g) =>
                                g.person_id === user.id &&
                                g.permissions.includes(key) &&
                                includesScope(d, g, parseScope(inspect)),
                            );
                            return via.length ? (
                              <p key={key}>
                                {label} · {via.map((g) => g.role_name + ' on ' + scopeName(d, g)).join(', ')}
                              </p>
                            ) : null;
                          })}
                  </div>
                )}
              </section>
            )}
          </div>
        </>
      )}
    </div>
  );
}
