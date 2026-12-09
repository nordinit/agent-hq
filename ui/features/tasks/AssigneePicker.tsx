'use client';
import { useEffect, useId, useState } from 'react';
import { call } from '@/features/people/model';

export function AssigneePicker({
  value,
  onChange,
  project,
  workflow,
  filter = false,
  rule = false,
  named = false,
  label = 'Assignee',
}: {
  value: string;
  onChange: (value: string, name: string) => void;
  project?: number | null;
  workflow?: number | null;
  filter?: boolean;
  rule?: boolean;
  named?: boolean;
  label?: string;
}) {
  const id = useId();
  const [options, setOptions] = useState<{
    agents: { id: number; name: string }[];
    people: { id: number; name: string }[];
  }>({ agents: [], people: [] });
  const [error, setError] = useState(''),
    [open, setOpen] = useState(false),
    [search, setSearch] = useState('');
  useEffect(() => {
    let current = true;
    const q = new URLSearchParams();
    if (project) q.set('project_id', String(project));
    if (workflow) q.set('workflow_id', String(workflow));
    if (rule) q.set('for_rule', 'true');
    setOptions({ agents: [], people: [] });
    setError('');
    call<typeof options>('assignees?' + q)
      .then((v) => {
        if (current) setOptions(v);
      })
      .catch((e) => {
        if (current) setError(e.message);
      });
    return () => {
      current = false;
    };
  }, [project, workflow, rule]);
  const groups = [
    {
      label: '',
      items: [
        ...(filter
          ? [{ value: '', name: 'All assignees' }, ...(named ? [{ value: 'me', name: 'Me' }] : [])]
          : []),
        ...(!rule ? [{ value: 'unassigned', name: 'Unassigned' }] : []),
      ],
    },
    { label: 'People', items: options.people.map((p) => ({ value: 'person:' + p.id, name: p.name })) },
    { label: 'Agents', items: options.agents.map((a) => ({ value: 'agent:' + a.id, name: a.name })) },
  ];
  const selected =
    groups.flatMap((g) => g.items).find((i) => i.value === value)?.name ??
    (value === 'me' ? 'Me' : value || 'Choose assignee');
  return (
    <div
      className="relative inline-block text-sm"
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget)) setOpen(false);
      }}
    >
      <button
        type="button"
        aria-expanded={open}
        aria-controls={id}
        className="rounded border border-slate-600 bg-slate-800 px-3 py-2"
        onClick={() => {
          setOpen(!open);
          setSearch('');
        }}
      >
        {label} · {selected}
      </button>
      {open && (
        <div
          id={id}
          className="absolute left-0 z-50 mt-1 w-60 max-h-72 overflow-auto rounded border border-slate-600 bg-slate-900 p-2 shadow-xl"
        >
          <input
            autoFocus
            aria-label="Search assignees"
            placeholder="Search assignees"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') setOpen(false);
            }}
            className="w-full rounded bg-slate-800 p-2"
          />
          {error && <p role="alert">{error}</p>}
          {groups.map((g) => {
            const items = g.items.filter((i) => i.name.toLowerCase().includes(search.toLowerCase()));
            return (
              items.length > 0 && (
                <div key={g.label}>
                  {g.label && <p className="mt-2 px-2 text-xs text-slate-400">{g.label}</p>}
                  {items.map((i) => (
                    <button
                      key={i.value}
                      type="button"
                      className="block w-full rounded p-2 text-left hover:bg-slate-700"
                      onClick={() => {
                        onChange(i.value, i.name);
                        setOpen(false);
                      }}
                    >
                      {i.name}
                    </button>
                  ))}
                </div>
              )
            );
          })}
        </div>
      )}
    </div>
  );
}
