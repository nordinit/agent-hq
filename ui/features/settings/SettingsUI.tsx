import { useState, useEffect, type ReactNode } from 'react';
import { RefreshCw, Search } from 'lucide-react';

export function useDebouncedSearch(value: string) {
  const [query, setQuery] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setQuery(value.trim()), 250);
    return () => clearTimeout(timer);
  }, [value]);
  return query;
}

export const surface = 'overflow-hidden rounded-xl border border-zinc-800 bg-zinc-900/40';
export const control =
  'min-w-0 rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-2 text-sm text-zinc-200 focus:border-amber-400 focus:outline-none';
export const action =
  control + ' inline-flex items-center justify-center gap-2 hover:bg-zinc-800 disabled:opacity-50';
export const primary =
  'inline-flex items-center justify-center gap-2 rounded-lg bg-amber-400 px-3 py-2 text-sm font-semibold text-zinc-950 hover:bg-amber-300 disabled:opacity-50';

export function SettingsHeader({
  title,
  description,
  children,
}: {
  title: string;
  description: string;
  children?: ReactNode;
}) {
  return (
    <header className="flex flex-wrap items-center justify-between gap-3">
      <div>
        <h2 className="text-lg font-semibold text-white">{title}</h2>
        <p className="mt-1 max-w-2xl text-sm text-zinc-400">{description}</p>
      </div>
      <div className="flex flex-wrap items-center gap-2">{children}</div>
    </header>
  );
}

export function Sections<T extends string>({
  items,
  current,
  onChange,
}: {
  items: readonly T[];
  current: T;
  onChange: (value: T) => void;
}) {
  return (
    <div className="flex max-w-full gap-5 overflow-x-auto border-b border-zinc-800">
      {items.map((item) => (
        <button
          type="button"
          key={item}
          aria-pressed={current === item}
          onClick={() => onChange(item)}
          className={
            'shrink-0 border-b-2 pb-2.5 text-sm font-medium transition-colors ' +
            (current === item
              ? 'border-amber-400 text-amber-300'
              : 'border-transparent text-zinc-400 hover:text-white')
          }
        >
          {item}
        </button>
      ))}
    </div>
  );
}

export function Refresh({ busy, onClick }: { busy: boolean; onClick: () => void }) {
  return (
    <button type="button" disabled={busy} onClick={onClick} className={action}>
      <RefreshCw size={14} className={busy ? 'animate-spin' : ''} />
      Refresh
    </button>
  );
}

export function SearchBox({
  label,
  value,
  onChange,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <label className={control + ' flex flex-1 basis-48 items-center gap-2 focus-within:border-amber-400'}>
      <Search size={15} className="shrink-0 text-zinc-400" />
      <input
        type="search"
        aria-label={label}
        placeholder={label}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className="min-w-0 flex-1 bg-transparent outline-none"
      />
    </label>
  );
}

export function State({
  children,
  tone = 'muted',
}: {
  children: ReactNode;
  tone?: 'good' | 'warn' | 'muted' | 'bad';
}) {
  const color = {
    good: 'bg-emerald-400/10 text-emerald-300',
    warn: 'bg-amber-400/10 text-amber-300',
    bad: 'bg-rose-400/10 text-rose-300',
    muted: 'bg-zinc-700/40 text-zinc-300',
  };
  return (
    <span
      className={
        'inline-flex w-fit items-center gap-1.5 rounded-full px-2 py-1 text-xs font-medium ' + color[tone]
      }
    >
      <span className="h-1.5 w-1.5 rounded-full bg-current" />
      {children}
    </span>
  );
}

export function Notice({ children, error = false }: { children: ReactNode; error?: boolean }) {
  return (
    <p
      role={error ? 'alert' : 'status'}
      className={
        'rounded-lg border px-4 py-3 text-sm ' +
        (error ? 'border-rose-400/20 bg-rose-400/5 text-rose-300' : 'border-zinc-800 bg-zinc-900/40 text-zinc-400')
      }
    >
      {children}
    </p>
  );
}
