'use client';
import { useState } from 'react';
import { button, input, panel, scopeName, type Directory, type Role } from './model';
export default function RoleEditor({
  directory: d,
  initial,
  duplicate,
  save,
  cancel,
  busy,
}: {
  directory: Directory;
  initial?: Role;
  duplicate: boolean;
  save: (body: unknown, id?: number) => void;
  cancel: () => void;
  busy: boolean;
}) {
  const role = duplicate ? undefined : initial;
  const [name, setName] = useState((initial?.name ?? '') + (duplicate ? ' copy' : ''));
  const [description, setDescription] = useState(initial?.description ?? '');
  const [selected, setSelected] = useState<string[]>(initial?.permissions ?? []);
  const [review, setReview] = useState(false);
  const normalized = [
    ...new Set([
      ...selected,
      ...(selected.some((k) => !['roles.manage', 'people.invite', 'people.manage'].includes(k))
        ? ['work.read']
        : []),
      ...(selected.some((k) => ['files.upload', 'files.delete'].includes(k)) ? ['files.read'] : []),
      ...(selected.includes('contracts.edit') ? ['contracts.read'] : []),
    ]),
  ].sort();
  const affected = d.grants.filter((g) => g.role_id === role?.id);
  const before = role?.permissions ?? [];
  const groups = [...new Set(Object.keys(d.catalog).map((k) => k.split('.')[0]))];
  return (
    <section className={panel}>
      <h2 className="font-semibold">{review ? 'Review role changes' : role ? 'Edit role' : 'Create role'}</h2>
      {review ? (
        <>
          <p className="font-medium">{name}</p>
          <p>
            Added permissions ·{' '}
            {normalized
              .filter((k) => !before.includes(k))
              .map((k) => d.catalog[k])
              .join(', ') || 'None'}
          </p>
          <p>
            Removed permissions ·{' '}
            {before
              .filter((k) => !normalized.includes(k))
              .map((k) => d.catalog[k])
              .join(', ') || 'None'}
          </p>
          <p>
            {new Set(affected.map((g) => g.person_id)).size} people hold this role across {affected.length}{' '}
            assignments.
          </p>
          {affected.map((g) => (
            <div key={g.id} className="text-sm text-slate-300">
              {d.users.find((u) => u.id === g.person_id)?.name} · {scopeName(d, g)}
            </div>
          ))}
          <button
            className={button}
            disabled={busy}
            onClick={() =>
              save(
                {
                  name,
                  description,
                  permissions: normalized,
                  revision: role?.revision,
                  assignment_ids: affected.map((g) => g.id),
                },
                role?.id,
              )
            }
          >
            Save role
          </button>
          <button className={button} onClick={() => setReview(false)}>
            Back to editing
          </button>
        </>
      ) : (
        <>
          <label className="block">
            Role name{' '}
            <input required className={input} value={name} onChange={(e) => setName(e.target.value)} />
          </label>
          <label className="block">
            Description{' '}
            <input className={input} value={description} onChange={(e) => setDescription(e.target.value)} />
          </label>
          <div className="grid gap-4 sm:grid-cols-2">
            {groups.map((group) => (
              <fieldset key={group}>
                <legend className="capitalize font-semibold mb-1">{group}</legend>
                {Object.entries(d.catalog)
                  .filter(([k]) => k.startsWith(group + '.'))
                  .map(([k, label]) => (
                    <label key={k} className="block text-sm py-1">
                      <input
                        type="checkbox"
                        checked={normalized.includes(k)}
                        disabled={normalized.includes(k) && !selected.includes(k)}
                        onChange={(e) =>
                          setSelected(e.target.checked ? [...selected, k] : selected.filter((x) => x !== k))
                        }
                      />{' '}
                      {label}
                      {normalized.includes(k) && !selected.includes(k) && ' (required)'}
                    </label>
                  ))}
              </fieldset>
            ))}
          </div>
          <div className="flex gap-2">
            <button disabled={!name.trim()} className={button} onClick={() => setReview(true)}>
              Review changes
            </button>
            <button className={button} onClick={cancel}>
              Cancel
            </button>
          </div>
        </>
      )}
    </section>
  );
}
