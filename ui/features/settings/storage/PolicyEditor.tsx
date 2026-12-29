'use client';

import { useState } from 'react';
import { apiFetch } from '@/lib/api/http';
import type { Policy, Revision } from './model';

const numeric = [
  ['failedHours', 'Failed sessions · hours', 1, 8760],
  ['exampleCount', 'First and last examples per incident', 3, 100],
  ['successDays', 'Successful sessions · days', 1, 8760],
  ['workspaceHours', 'Completed workspaces · idle hours', 1, 8760],
  ['releaseDays', 'Recent release protection · days', 1, 8760],
  ['previewGiB', 'Review budget · GiB', 1, 100],
  ['warningGiB', 'Home volume warning · GiB free', 1, 8760],
  ['criticalGiB', 'Home volume critical · GiB free', 1, 8760],
  ['externalPercent', 'Other volume warning · % free', 1, 100],
] as const;
const field =
  'block mt-1 w-full rounded-md border border-zinc-700 bg-zinc-950 px-3 py-2 text-zinc-100 focus:border-amber-400';

export function PolicyEditor({
  current,
  saved,
  busy,
  preview,
}: {
  current: Revision;
  saved: (next: Revision) => void;
  busy: boolean;
  preview: (draft: Revision) => void;
}) {
  const [values, setValues] = useState<Policy>(current.policy);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const dirty = JSON.stringify(values) !== JSON.stringify(current.policy);
  return (
    <form
      className="space-y-5"
      onSubmit={async (e) => {
        e.preventDefault();
        if (values.criticalGiB >= values.warningGiB)
          return setError('Critical free space must be below the warning threshold.');
        if ((e.nativeEvent as SubmitEvent).submitter?.getAttribute('value') === 'preview') {
          setError('');
          preview({ revision: current.revision, policy: values });
          return;
        }
        setPending(true);
        setError('');
        try {
          saved(
            await apiFetch<Revision>('/api/v1/settings/storage/policy', {
              method: 'PUT',
              body: JSON.stringify({ revision: current.revision, policy: values }),
            }),
          );
        } catch (err) {
          setError(err instanceof Error ? err.message : 'Could not save policy.');
        } finally {
          setPending(false);
        }
      }}
    >
      <div>
        <h3 className="text-base font-medium">Preview policy · revision {current.revision}</h3>
        <p className="mt-1 text-zinc-400">
          Saving affects future scans. It never starts a cleanup or changes agent retry limits.
        </p>
      </div>
      <fieldset disabled={pending} className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
        {numeric.map(([key, label, min, max]) => (
          <label key={key} className="text-xs text-zinc-300">
            {label}
            <input
              type="number"
              step={1}
              min={min}
              max={max}
              required
              value={Number.isNaN(values[key]) ? '' : values[key]}
              className={field}
              onChange={(e) => setValues({ ...values, [key]: e.target.valueAsNumber })}
            />
          </label>
        ))}
      </fieldset>
      <label className="flex items-center gap-2">
        <input
          type="checkbox"
          checked={values.includeSuccessful}
          onChange={(e) => setValues({ ...values, includeSuccessful: e.target.checked })}
        />
        Include inactive successful sessions for review
      </label>
      <div className="border-t border-zinc-800 pt-4">
        <label className="flex items-center gap-2">
          <input
            type="checkbox"
            checked={values.nightly}
            onChange={(e) => setValues({ ...values, nightly: e.target.checked })}
          />
          Schedule a nightly inventory
        </label>
        <div className="mt-3 grid gap-4 sm:grid-cols-2">
          <label>
            Local start time
            <input
              required
              className={field}
              type="time"
              value={values.time}
              onChange={(e) => setValues({ ...values, time: e.target.value })}
            />
          </label>
          <label>
            Time zone
            <input
              required
              className={field}
              value={values.timeZone}
              onChange={(e) => setValues({ ...values, timeZone: e.target.value })}
            />
          </label>
        </div>
      </div>
      {error && (
        <p className="text-rose-300" role="alert">
          {error}
        </p>
      )}
      <div className="flex flex-wrap gap-4">
        <button
          type="submit"
          value="preview"
          className="rounded-lg border border-zinc-700 px-3 py-2 disabled:opacity-50"
          disabled={!dirty || busy || pending}
        >
          Preview draft
        </button>
        <button
          type="submit"
          disabled={!dirty || pending}
          className="rounded-lg bg-amber-400 px-4 py-2 font-semibold text-zinc-950 disabled:opacity-50"
        >
          {pending ? 'Saving…' : 'Save policy'}
        </button>
        {dirty && (
          <button
            type="button"
            onClick={() => {
              setValues(current.policy);
              setError('');
            }}
          >
            Discard edits
          </button>
        )}
      </div>
    </form>
  );
}
