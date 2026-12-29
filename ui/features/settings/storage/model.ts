export type Category = 'sessions' | 'workspaces' | 'releases' | 'backups';
export type Policy = {
  failedHours: number;
  successDays: number;
  includeSuccessful: boolean;
  exampleCount: number;
  workspaceHours: number;
  releaseDays: number;
  previewGiB: number;
  warningGiB: number;
  criticalGiB: number;
  externalPercent: number;
  nightly: boolean;
  time: string;
  timeZone: string;
};
export type Revision = { revision: number; policy: Policy };
export type Root = {
  category: Category;
  state: string;
  volume?: string;
  capacity?: number;
  free?: number;
  external?: boolean;
  bytes: number;
  reviewBytes: number;
  count: number;
  skipped: number;
};
export type Summary = {
  roots: Root[];
  targets: Record<string, string | null>;
  reasons: Record<string, { count: number; bytes: number }>;
  itemCount: number;
};
export type Job = {
  id: number;
  kind: 'scan' | 'preview';
  actor: string;
  revision: number;
  status: string;
  error: string | null;
  started_at: string;
  finished_at: string | null;
  cancel_requested: boolean;
  summary?: Summary;
  draft: Policy | null;
};
export type Item = {
  identity: string;
  category: Category;
  modified: number;
  reason: string;
  review: boolean;
  bytes: number;
  reviewBytes: number;
  generated?: number;
  linked?: boolean;
  revision?: string;
  agentId?: number;
  instanceId?: number;
  taskId?: number;
  failure?: string;
};
type Retry = {
  hold: string | null;
  agentId: number;
  instanceId: number;
  count: number;
  code: string;
  nextAt: number | null;
  providerUntil: number | null;
};
export type Overview = {
  latest: Job | null;
  previous: Job | null;
  active: Job | null;
  tasks: {
    id: number;
    status: string;
    workflow_id: number | null;
    dispatch_retry: Retry;
    paused_at: string | null;
    active_instance_id: number | null;
  }[];
  retries: number[];
};
export type History = {
  jobs: Job[];
  revisions: { revision: number; actor: string; created_at: string }[];
  next: number | null;
};
export const labels: Record<Category, string> = {
  sessions: 'Claude sessions',
  workspaces: 'Workspaces',
  releases: 'Releases',
  backups: 'Backups',
};
export const reasons: Record<string, string> = {
  age_eligible: 'Review for archival',
  generated_review: 'Review generated files only',
  shared: 'Shared session',
  deployment: 'Live, startup or rollback target',
  active: 'Active run or task',
  mixed: 'Mixed outcomes',
  example: 'Incident example',
  incomplete: 'Incomplete inventory',
  success_disabled: 'Successful sessions excluded',
  referenced: 'Chat or active session',
  pending_review: 'Pending task decision',
  paused: 'Operator paused',
  leased: 'Workspace lock present',
  recent: 'Within retention window',
  preview_cap: 'Exceeds preview budget',
  unmatched: 'Unmatched or unclassified',
  release_unverified: 'Deployment history unverified',
  backup_unverified: 'Restore unverified',
  nonterminal: 'Task still open',
  source: 'Source and artifacts',
};
export function bytes(n: number) {
  const unit = Math.min(4, Math.floor(Math.log(Math.max(1, Math.abs(n))) / Math.log(1024)));
  return (
    (n / 1024 ** unit).toLocaleString('en-US', { maximumFractionDigits: 2 }) +
    ' ' +
    ['B', 'KiB', 'MiB', 'GiB', 'TiB'][unit]
  );
}
export function volumeWarning(root: Root, p: Policy) {
  if (root.free == null || !root.capacity) return '';
  if (root.external) return (root.free / root.capacity) * 100 < p.externalPercent ? 'Low space' : '';
  if (root.free < p.criticalGiB * 1024 ** 3) return 'Critical';
  return root.free < p.warningGiB * 1024 ** 3 ? 'Low space' : '';
}
