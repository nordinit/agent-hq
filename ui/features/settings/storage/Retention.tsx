'use client';

import { useEffect, useState } from 'react';
import { apiFetch } from '@/lib/api/http';
import { bytes, olderThan, pastRetention, type Overview, type Policy, type Revision } from './model';

const route = '/api/v1/settings/storage/policy';
const fields = [
  { key: 'sessionDays', label: 'Failed runtime sessions', unit: 'days', max: 8760 },
  { key: 'backupDays', label: 'Daily backups', unit: 'days', max: 8760 },
  { key: 'backupWeeks', label: 'Weekly backups', unit: 'weeks', max: 1252 },
  { key: 'backupMonths', label: 'Monthly backups', unit: 'months', max: 288 },
] as const;

export function Retention({ usage }: { usage: Overview['usage'] | undefined }) {
  const [saved, setSaved] = useState<Revision>();
  const [draft, setDraft] = useState<Policy>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [reload, setReload] = useState(0);

  useEffect(() => {
    const abort = new AbortController();
    apiFetch<Revision>(route, { signal: abort.signal })
      .then((data) => {
        if (!abort.signal.aborted) {
          setSaved(data);
          setDraft(data.policy);
          setError('');
        }
      })
      .catch(() => {
        if (!abort.signal.aborted) setError('Could not load retention periods.');
      });
    return () => abort.abort();
  }, [reload]);

  const amount = draft ? pastRetention(usage?.sessions, draft.sessionDays) : null;
  const count = draft ? olderThan(usage?.sessions.failedCounts, draft.sessionDays) : null;
  const dirty = fields.some(({ key }) => saved?.policy[key] !== draft?.[key]);
  return (
    <form
      onSubmit={async (e) => {
        e.preventDefault();
        if (!saved || !draft || pending || !dirty) return;
        setError('');
        setNotice('');
        setPending(true);
        try {
          const next = await apiFetch<Revision>(route, {
            method: 'PUT',
            body: JSON.stringify({ revision: saved.revision, policy: draft }),
          });
          setSaved(next);
          setDraft(next.policy);
          setNotice('Retention periods saved.');
        } catch (err) {
          setError(err instanceof Error ? err.message : 'Could not save retention periods.');
        } finally {
          setPending(false);
        }
      }}
    >
      {!draft && !error && <p role="status">Loading retention periods…</p>}
      {draft && (
        <fieldset disabled={pending} className="pb-5">
          {fields.map(({ key, label, unit, max }) => (
            <div key={key}>
              {key === 'backupDays' && (
                <div className="mb-2 mt-5 border-t border-zinc-800 pt-5">
                  <h3 className="font-medium">Database backups</h3>
                  <p id="backup-hint" className="mt-1 text-sm text-zinc-400">
                    Keep the latest verified backup from each day, week and month. One backup can cover
                    multiple periods. Weeks start on Monday.
                  </p>
                </div>
              )}
              <div className="flex items-center justify-between gap-4 py-2">
                <div>
                  <label htmlFor={key} className={key === 'sessionDays' ? 'font-medium' : ''}>
                    {label}
                  </label>
                  {key === 'sessionDays' && (
                    <div id="session-hint" className="mt-1 text-sm text-zinc-400">
                      <p>Applies to failed sessions across all runtimes. Saving leaves files in place.</p>
                      {count !== null && (
                        <p className="mt-2 text-xs">
                          {count.toLocaleString()} {count === 1 ? 'session' : 'sessions'} past retention at
                          last measurement
                          {amount !== null && <> · {bytes(amount)} in local archive candidates</>}
                        </p>
                      )}
                    </div>
                  )}
                </div>
                <div className="inline-flex items-center gap-2 rounded-md border border-zinc-700 bg-zinc-950 px-3 py-2 focus-within:border-amber-400">
                  <input
                    type="number"
                    min={1}
                    max={max}
                    step={1}
                    required
                    id={key}
                    aria-describedby={
                      (key === 'sessionDays' ? 'session-hint ' : 'backup-hint ') + key + '-unit'
                    }
                    value={Number.isNaN(draft[key]) ? '' : draft[key]}
                    className="w-14 bg-transparent text-right tabular-nums outline-none"
                    onChange={(e) => {
                      setDraft({ ...draft, [key]: e.target.valueAsNumber });
                      setNotice('');
                    }}
                  />
                  <span id={key + '-unit'} className="w-14 text-zinc-400">
                    {unit}
                  </span>
                </div>
              </div>
            </div>
          ))}
        </fieldset>
      )}
      {error && (
        <div className="mb-4 flex gap-3" role="alert">
          <p className="text-rose-300">{error}</p>
          <button
            type="button"
            className="underline"
            onClick={() => {
              setNotice('');
              setReload(reload + 1);
            }}
          >
            Reload
          </button>
        </div>
      )}
      {draft && (
        <div className="flex flex-wrap items-center gap-4 border-t border-zinc-800 pt-5">
          <button
            type="submit"
            disabled={!dirty || pending}
            className="rounded-md bg-amber-400 px-4 py-2 font-medium text-zinc-950 hover:bg-amber-300 disabled:opacity-50"
          >
            {pending ? 'Saving…' : 'Save changes'}
          </button>
          {notice && (
            <span role="status" className="text-emerald-300">
              {notice}
            </span>
          )}
        </div>
      )}
    </form>
  );
}
