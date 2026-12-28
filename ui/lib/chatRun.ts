export interface ChatOrigin {
  run_stage?: string | null;
  task_id?: number | null;
  request_id?: number | null;
  request_prompt?: string | null;
  source_task_id?: number | null;
  source_task_title?: string | null;
}

export function chatRunLabel(row: ChatOrigin & { instance_id?: number | null }) {
  if (row.run_stage === 'request' || row.request_id) return 'Question';
  if (row.task_id) return 'Task';
  if (row.run_stage === 'chat' || row.instance_id === null) return 'Direct';
  return 'Run';
}

// Session history is ordered by ordinal, with at most 500 events per response.
// On live updates re-read the last page, including any streaming message.
export async function readRunHistory<T>(
  read: (page: { limit: number; offset: number }) => Promise<T[]>,
  prior: T[] = [],
  stopped: () => boolean = () => false,
): Promise<T[]> {
  const limit = 500;
  const rows = prior.slice(0, Math.floor(Math.max(0, prior.length - 1) / limit) * limit);
  while (!stopped()) {
    const page = await read({ limit, offset: rows.length });
    rows.push(...page);
    if (page.length < limit) break;
  }
  return rows;
}
