import type { DashboardBlock, DashboardColumn, DashboardDocument, DashboardDraft, DashboardOperation, DashboardRange, DashboardSection, DashboardTaskDetail } from './dashboardTypes.ts';
import type { Scalar, MetricsResult, MetricsScope } from './metricsTypes.ts';
import { createClientId } from './clientId.ts';

export const dashboardId = createClientId;
// `templates` counts enabled agents (/api/v1/stats enabledTemplates); job templates were merged into agents, and the key stays because saved pages reference it.
export const operationLabels: Record<DashboardOperation, string> = {
  agents: 'Total agents', active_runs: 'Active runs', templates: 'Enabled agents', runs: 'Runs · last 24h',
  completed_runs: 'Completed runs · last 24h', tokens: 'Tokens · last 24h', failed_runs: 'Failed runs · last 24h',
  failures: 'Recent failures', completed_tasks: 'Completed tasks · last 24h', links: 'Quick links',
};
/** Pages pin at most this many metric sources (the API enforces the same limit). */
export const DASHBOARD_METRIC_LIMIT = 30;
export const dashboardRangeLabels: Record<DashboardRange, string> = { '24h': 'Last 24 hours', '48h': 'Last 48 hours', '7d': 'Last 7 days', '30d': 'Last 30 days' };
const rangeMs: Record<DashboardRange, number> = { '24h': 86_400_000, '48h': 172_800_000, '7d': 604_800_000, '30d': 2_592_000_000 };
/** The concrete window a relative range covers when the page loads at `now`. */
export function resolveDashboardRange(range: DashboardRange, now = Date.now()): { from: string; to: string } {
  return { from: new Date(now - rangeMs[range]).toISOString(), to: new Date(now).toISOString() };
}
/** The tasks a task-list block asks for: its own filters, narrowed to the page's project, workflow and task type. */
export function taskListRequest(block: Extract<DashboardBlock, { type: 'task_list' }>, scope: MetricsScope) {
  return { ...(block.assignee?{assignee:block.assignee}:{}),projectId: scope.project_id, workflowId: block.workflow_id ?? scope.workflow_id, statuses: block.statuses,
    taskTypes: block.task_types?.length ? block.task_types : scope.task_type ? [scope.task_type] : undefined, limit: block.limit ?? 10 };
}
/** The line a task-list row shows under its title, or null when the chosen source is empty. */
export function taskListDetail(task: { blocker_reason?: string | null; latest_task_outcome?: string | null; custom_fields?: Record<string, unknown> | null }, detail?: DashboardTaskDetail): string | null {
  const text = (value: unknown) => value == null || value === '' ? null : typeof value === 'object' ? JSON.stringify(value) : String(value);
  if (detail?.kind === 'outcome') return text(task.latest_task_outcome);
  if (detail?.kind === 'field') return text(task.custom_fields?.[detail.key]);
  return text(task.blocker_reason) ?? text(task.latest_task_outcome);
}
export function dashboardSection(title: string, blocks: DashboardBlock[] = [], count = 1): DashboardSection {
  const columns: DashboardColumn[] = Array.from({ length: count }, () => ({ id: dashboardId(), width: 12 / count, blocks: [] }));
  blocks.forEach((block, index) => columns[index % count].blocks.push(block));
  return { id: dashboardId(), title, columns };
}
export function blankDashboard(): DashboardDraft {
  return { name: 'My dashboard', definition: { version: 1, template: 'blank', description: '', timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
    scope: { include_archived: true }, appearance: { width: 'wide', density: 'comfortable' }, metrics: [], sections: [dashboardSection('Overview')] } };
}
export function operationsDashboard(): DashboardDraft {
  const draft = blankDashboard(); draft.name = 'Operational overview';
  const operations: DashboardOperation[] = ['agents', 'active_runs', 'templates', 'runs', 'completed_runs', 'tokens'];
  const accents = ['blue', 'amber', 'violet', 'neutral', 'green', 'cyan'] as const;
  const icons = ['bot', 'activity', 'layers', 'clock', 'check', 'coins'] as const;
  draft.definition.template = 'operations';
  draft.definition.description = 'Your agents, execution activity, and recently completed work.';
  draft.definition.sections = [dashboardSection('', operations.map((operation, i) => ({ id: dashboardId(), type: 'operation', operation, accent: accents[i], icon: icons[i] })), 3),
    dashboardSection('Execution health', [{ id: dashboardId(), type: 'operation', operation: 'failed_runs', accent: 'red' }, { id: dashboardId(), type: 'operation', operation: 'failures' }], 2),
    dashboardSection('', [{ id: dashboardId(), type: 'operation', operation: 'completed_tasks' }]),
    dashboardSection('', [{ id: dashboardId(), type: 'operation', operation: 'links' }])];
  return draft;
}
export function dashboardBlocks(page: DashboardDocument) { return page.sections.flatMap(section => section.columns.flatMap(column => column.blocks)); }
export function findDashboardBlock(page: DashboardDocument, id: string) { return dashboardBlocks(page).find(block => block.id === id); }
export function updateDashboardBlock(page: DashboardDocument, id: string, update: (block: DashboardBlock) => DashboardBlock): DashboardDocument {
  return { ...page, sections: page.sections.map(section => ({ ...section, columns: section.columns.map(column => ({ ...column, blocks: column.blocks.map(block => block.id === id ? update(block) : block) })) })) };
}
export function removeDashboardBlock(page: DashboardDocument, id: string): DashboardDocument {
  const next = { ...page, sections: page.sections.map(section => ({ ...section, columns: section.columns.map(column => ({ ...column, blocks: column.blocks.filter(block => block.id !== id) })) })) };
  const used = new Set(dashboardBlocks(next).flatMap(block => block.type === 'metric' ? [block.binding_id] : block.type === 'comparison' ? block.binding_ids : []));
  return { ...next, metrics: next.metrics.filter(metric => used.has(metric.id)) };
}
/** Moves use stable identities; empty columns are valid drop targets. */
export function moveDashboardBlock(page: DashboardDocument, id: string, targetColumnId: string, beforeId?: string): DashboardDocument {
  const block = findDashboardBlock(page, id);
  if (!block || beforeId === id || !page.sections.some(section => section.columns.some(column => column.id === targetColumnId))) return page;
  const next = structuredClone(page);
  for (const section of next.sections) for (const column of section.columns) column.blocks = column.blocks.filter(item => item.id !== id);
  const target = next.sections.flatMap(section => section.columns).find(column => column.id === targetColumnId)!;
  const at = beforeId ? target.blocks.findIndex(item => item.id === beforeId) : target.blocks.length;
  target.blocks.splice(at < 0 ? target.blocks.length : at, 0, block);
  return next;
}
export function resizeDashboardColumns(page: DashboardDocument, sectionId: string, columnIndex: number, width: number): DashboardDocument {
  const next = structuredClone(page); const columns = next.sections.find(section => section.id === sectionId)?.columns;
  if (!columns?.[columnIndex + 1]) return page;
  const total = columns[columnIndex].width + columns[columnIndex + 1].width;
  columns[columnIndex].width = Math.max(1, Math.min(total - 1, Math.round(width)));
  columns[columnIndex + 1].width = total - columns[columnIndex].width;
  return next;
}
export function setDashboardColumns(page: DashboardDocument, sectionId: string, count: number): DashboardDocument {
  return { ...page, sections: page.sections.map(section => section.id === sectionId ? { ...section, columns: dashboardSection('', section.columns.flatMap(column => column.blocks), count).columns } : section) };
}
/** Formatting only; preserve source decimal strings and do not coerce them to a float. */
export function formatDashboardValue(value: Scalar | undefined, unit?: string, precision = 2): string {
  if (value == null) return '—';
  const raw = typeof value === 'object' ? value.decimal : String(value);
  const match = /^(-?)(\d+)(?:\.(\d+))?$/.exec(raw);
  if (!match) return typeof value === 'number' && Number.isFinite(value) ? new Intl.NumberFormat(undefined, { maximumFractionDigits: precision }).format(value) : '—';
  const places = Math.max(0, Math.min(6, precision));
  let integer = match[2], fraction = match[3] ?? '';
  if (unit === 'percent') { fraction = fraction.padEnd(2, '0'); integer += fraction.slice(0, 2); fraction = fraction.slice(2); }
  const kept = fraction.padEnd(places + 1, '0');
  let digits = BigInt(integer + kept.slice(0, places));
  if (Number(kept[places]) >= 5) digits += BigInt(1);
  const text = digits.toString().padStart(places + 1, '0');
  const whole = (places ? text.slice(0, -places) : text).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const tail = places ? text.slice(-places).replace(/0+$/, '') : '';
  return `${match[1] && digits !== BigInt(0) ? '-' : ''}${whole}${tail ? `.${tail}` : ''}${unit === 'percent' ? '%' : ''}`;
}
/** Compare exact group keys only when dimensions, scope and time semantics agree. */
export function dashboardComparisonIssue(results: MetricsResult[]): string | null {
  if (!results.length) return null;
  const signature = (result: MetricsResult) => JSON.stringify({ grain: result.definition?.grain, time: result.definition?.time_basis, group: result.definition?.group_by, bucket: result.definition?.bucket, attribution: result.definition?.attribution, scope: result.scope });
  if (results.some(result => !result.definition?.group_by?.length && !result.definition?.bucket)) return 'Choose metrics with a saved breakdown to compare groups.';
  if (results.some(result => signature(result) !== signature(results[0]))) return 'These metrics use different groups, scopes, or time bases. Inspect them separately.';
  return null;
}
