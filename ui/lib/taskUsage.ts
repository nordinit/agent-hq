import type { JobInstance, TaskLogPage } from './api/types';

type RunUsage = Pick<JobInstance, 'id' | 'token_input' | 'token_output' | 'token_total' | 'token_cached_input' | 'token_usage_status'>;
type Measure = { tokens: number; runs: number };

function add(measure: Measure, value: number | null | undefined) {
  if (value == null) return;
  measure.tokens += value;
  measure.runs++;
}

// Runtime snapshots are cumulative per run. Cache reads are included in some
// providers' input counts and separate in others, so never add or subtract them.
export function summarizeTaskUsage(rows: RunUsage[]) {
  const input = { tokens: 0, runs: 0 };
  const output = { tokens: 0, runs: 0 };
  const cached = { tokens: 0, runs: 0 };
  const total = { tokens: 0, runs: 0 };
  let missing = 0;
  let partial = 0;
  const runs = new Map(rows.map(row => [row.id, row]));
  for (const row of runs.values()) {
    const { token_input: incoming, token_output: outgoing, token_cached_input: reads, token_total: recorded } = row;
    if (row.token_usage_status === 'unavailable' || (incoming == null && outgoing == null && recorded == null && reads == null)) {
      missing++;
      continue;
    }
    const complete = recorded != null || (incoming != null && outgoing != null);
    if (!complete || row.token_usage_status === 'partial') partial++;
    add(input, incoming);
    add(output, outgoing);
    add(cached, reads);
    if (recorded != null || incoming != null || outgoing != null) {
      add(total, recorded ?? ((incoming ?? 0) + (outgoing ?? 0)));
    }
  }
  return { runs: runs.size, missing, partial, input, output, cached, total };
}

// Fetch only on explicit request. Keep numeric snapshots rather than retaining
// every page of run metadata. Reject a changing history instead of showing a
// subtotal as if it covered the entire task.
export async function readAllTaskUsage(readPage: (beforeId?: number) => Promise<TaskLogPage<RunUsage>>, signal: AbortSignal) {
  const rows: RunUsage[] = [];
  let expected: number | undefined;
  let cursor: number | undefined;
  const changed = 'Run history changed. Recalculate to include the latest runs.';
  for (;;) {
    signal.throwIfAborted();
    const page = await readPage(cursor);
    signal.throwIfAborted();
    expected ??= page.total;
    if (expected !== page.total) throw new Error(changed);
    for (const row of page.items) {
      const { id, token_input, token_output, token_total, token_usage_status, token_cached_input } = row;
      rows.push({ id, token_input, token_output, token_total, token_usage_status, token_cached_input });
    }
    if (!page.has_more) break;
    if (!page.next_before_id || !page.items.length || rows.length >= expected ||
      (cursor != null && page.next_before_id >= cursor)) throw new Error(changed);
    cursor = page.next_before_id;
  }
  const summary = summarizeTaskUsage(rows);
  if (summary.runs !== expected) throw new Error(changed);
  return summary;
}
