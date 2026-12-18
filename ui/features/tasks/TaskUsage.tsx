import { useEffect, useRef, useState } from 'react';
import { api, type JobInstance } from '@/lib/api';
import { readAllTaskUsage, summarizeTaskUsage } from '@/lib/taskUsage';

const count = (n: number) => n.toLocaleString('en-US');
const runs = (n: number) => count(n) + (n === 1 ? ' run' : ' runs');

export function TaskUsage({ taskId, instances, total }: { taskId: number; instances: JobInstance[]; total: number }) {
  const [all, setAll] = useState<ReturnType<typeof summarizeTaskUsage>>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => active.current?.abort(), []);

  async function calculate() {
    active.current?.abort();
    const controller = new AbortController();
    active.current = controller;
    setBusy(true);
    setError('');
    try {
      const usage = await readAllTaskUsage(
        beforeId => api.getTaskInstancesPage(taskId, { beforeId, limit: 200 }),
        controller.signal,
      );
      if (!controller.signal.aborted) setAll(usage);
    } catch (e) {
      if (!controller.signal.aborted) {
        setAll(undefined);
        setError(e instanceof Error ? e.message : 'Unable to calculate usage.');
      }
    } finally {
      if (active.current === controller) setBusy(false);
    }
  }

  const summary = all && all.runs >= total ? all : summarizeTaskUsage(instances);
  const subset = summary.runs < total;
  const incomplete = !!(summary.missing || summary.partial);
  const breakdown = [
    ['Input', summary.input],
    ['Output', summary.output],
    ['Cached input', summary.cached],
  ] as const;

  return (
    <section aria-label="Task token usage" className="space-y-2 rounded-lg border border-slate-700/70 bg-slate-950/50 p-3 text-xs text-slate-400">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="flex flex-wrap items-center gap-2">
          <span className="text-sm font-semibold tabular-nums text-slate-100">
            {summary.total.runs ? count(summary.total.tokens) + ' tokens' : 'Token usage unavailable'}
          </span>
          {incomplete && summary.total.runs > 0 && <span className="text-amber-300">Partial</span>}
          <span>{subset ? count(summary.runs) + ' of ' + runs(total) + ' loaded' : 'Across ' + runs(summary.runs)}</span>
        </p>
        <button type="button" className="font-medium text-amber-300 hover:underline disabled:opacity-50"
          disabled={busy} onClick={() => void calculate()}>
          {busy ? 'Calculating…' : subset ? 'Calculate all runs' : 'Refresh usage'}
        </button>
      </div>
      {summary.missing < summary.runs && (
        <div className="flex flex-wrap gap-x-5 gap-y-1 tabular-nums">
          {breakdown.map(([label, value]) => value.runs > 0 && (
            <span key={label}>
              {label} <strong className="font-medium text-slate-200">{count(value.tokens)}</strong>
              {value.runs < summary.runs && ' (' + runs(value.runs) + ')'}
            </span>
          ))}
        </div>
      )}
      {incomplete && <p>{[
        summary.partial && runs(summary.partial) + ' with partial counts',
        summary.missing && runs(summary.missing) + ' without usage data',
      ].filter(Boolean).join(' · ')}</p>}
      {summary.cached.runs > 0 && <p>Runtimes differ in whether input includes cached tokens. Cache reads are shown separately.</p>}
      {error && <p role="alert" className="text-red-300">{error}</p>}
    </section>
  );
}
