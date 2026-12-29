'use client';

import { useEffect, useState } from 'react';
import { apiFetch } from '@/lib/api/http';
import { bytes, pastRetention, type Overview, type Policy, type Revision } from './model';

const route = '/api/v1/settings/storage/policy';
const fields = [
  {
    key: 'sessionDays',
    category: 'sessions',
    label: 'Sessions',
    hint: 'Flags older inactive sessions for review. Session files stay in place.',
  },
  {
    key: 'backupDays',
    category: 'backups',
    label: 'Database backups',
    hint: 'Applies to routine dumps on the next backup run. The newest dump and rollback copies are kept.',
  },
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
        <fieldset disabled={pending} className="divide-y divide-zinc-800">
          {fields.map(({ key, category, label, hint }) => {
            const amount = pastRetention(usage?.[category], draft[key]);
            return (
              <div key={key} className="flex flex-wrap items-start justify-between gap-4 py-5 first:pt-0">
                <div className="min-w-40 flex-1">
                  <label htmlFor={key} className="font-medium">
                    {label}
                  </label>
                  <p id={key + '-hint'} className="mt-1 text-sm text-zinc-400">
                    {hint}
                  </p>
                  {amount !== null && (
                    <p className="mt-2 text-xs text-zinc-400">
                      {bytes(amount)} older than this period at last measurement
                    </p>
                  )}
                </div>
                <div className="inline-flex items-center gap-2 rounded-md border border-zinc-700 bg-zinc-950 px-3 py-2 focus-within:border-amber-400">
                  <input
                    type="number"
                    min={1}
                    max={8760}
                    step={1}
                    required
                    id={key}
                    aria-describedby={key + '-hint ' + key + '-unit'}
                    value={Number.isNaN(draft[key]) ? '' : draft[key]}
                    className="w-16 bg-transparent text-right tabular-nums outline-none"
                    onChange={(e) => {
                      setDraft({ ...draft, [key]: e.target.valueAsNumber });
                      setNotice('');
                    }}
                  />
                  <span id={key + '-unit'} className="text-zinc-400">
                    days
                  </span>
                </div>
              </div>
            );
          })}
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
