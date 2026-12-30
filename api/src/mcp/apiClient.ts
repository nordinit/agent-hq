import type { EnvironmentSetup } from '../lib/environmentSetup';
import { taskRecurrenceMetadata, type TaskRecurrenceMetadata } from '../domains/tasks/recurrence';
import { agentRunHeaders, runIdentitySourceFromEnv, type AgentRunIdentity } from '../lib/agentRunIdentity';
/**
 * Agent HQ MCP Server — API Client
 *
 * Thin wrapper around the Agent HQ REST API.
 * All MCP tool implementations call through here.
 * Never accesses the database directly.
 */

import { isBackendSystemOutcome } from '../lib/systemOutcomes';

type RecordLike = Record<string, unknown>;

export class AgentHqApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly body: unknown,
  ) {
    super(message);
    this.name = 'AgentHqApiError';
  }
}

function apiErrorMessage(data: unknown, fallback: string): string {
  if (data && typeof data === 'object') {
    const record = data as Record<string, unknown>;
    const message = record.error ?? record.message;
    if (typeof message === 'string' && message.length > 0) return message;
  }
  return fallback;
}

export interface AgentHqProjectSummary {
  id: number;
  name: string;
  description: string | null;
  agent_count: number;
  created_at: string | null;
}

export interface AgentHqProjectFile {
  id: number;
  filename: string;
  original_name: string;
  mime_type: string;
  size_bytes: number;
  created_at: string | null;
  uploaded_by: string | null;
  updated_at: string | null;
  updated_by: string | null;
  current_version: number;
  current_version_id: number | null;
  file_path?: string | null;
  /** The folder the file sits in ('' = top level of its project or workflow folder). */
  folder: string;
  /** folder/name, unique within the project's or workflow's files (ignoring case). */
  path: string;
  workflow_id: number | null;
  /** Set when an upload reused a name already in that folder and added a version instead. */
  new_version?: boolean;
}

export interface AgentHqWorkflowFile extends AgentHqProjectFile {
  tenant_id: number;
  project_id: number;
  workflow_id: number;
  scope: 'workflow';
}

export type AgentHqFileListOptions = { folder?: string; recursive?: boolean; path?: string };
export type AgentHqFileMove = { name?: string; folder?: string; workflow_id?: number | null };

function fileQuery(options: AgentHqFileListOptions = {}): string {
  const qs = new URLSearchParams();
  if (options.path !== undefined) qs.set('path', options.path);
  if (options.folder !== undefined) qs.set('folder', options.folder);
  if (options.recursive) qs.set('recursive', 'true');
  return qs.toString() ? `?${qs.toString()}` : '';
}

/** "notes/q1/plan.md" as an upload: the folder part goes in the folder field. */
function uploadForm(data: { filename: string; content_base64: string; mime_type?: string; uploaded_by?: string; folder?: string }): FormData {
  const form = new FormData();
  const bytes = Uint8Array.from(Buffer.from(data.content_base64, 'base64'));
  const segments = data.filename.split('/').filter(Boolean);
  const name = segments.pop() ?? data.filename;
  const folder = [data.folder ?? '', ...segments].filter(Boolean).join('/');
  form.append('file', new Blob([bytes], { type: data.mime_type ?? 'application/octet-stream' }), name);
  form.append('name', name);
  if (folder) form.append('folder', folder);
  if (data.uploaded_by) form.append('uploaded_by', data.uploaded_by);
  return form;
}

export interface AgentHqProjectFileVersion {
  id: number;
  tenant_id: number;
  project_id: number;
  file_id: number;
  version_number: number;
  filename: string;
  original_name: string;
  mime_type: string;
  size_bytes: number;
  created_by: string | null;
  created_at: string | null;
  change_source: string | null;
}

export interface AgentHqWorkflowFileVersion extends AgentHqProjectFileVersion {
  workflow_id: number;
  scope: 'workflow';
}

export interface AgentHqProjectFileDownload {
  metadata: AgentHqProjectFile;
  content_base64: string;
  encoding: 'base64';
  text: string | null;
}

export interface AgentHqWorkflowFileDownload {
  metadata: AgentHqWorkflowFile;
  content_base64: string;
  encoding: 'base64';
  text: string | null;
}

export interface AgentHqWorkflowSummary {
  id: number;
  project_id: number;
  project_name: string | null;
  name: string;
  goal: string | null;
  status: string | null;
  task_count: number;
  tasks_done: number;
  total_story_points: number;
  done_story_points: number;
  remaining_story_points: number;
  created_at: string | null;
  started_at: string | null;
  ended_at: string | null;
}

export interface AgentHqTaskSummary extends TaskRecurrenceMetadata {
  id: number;
  title: string;
  status: string | null;
  priority: string | null;
  task_type: string | null;
  story_points: number | null;
  project_id: number | null;
  workflow_id: number | null;
  workflow_name: string | null;
  agent_id: number | null;
  agent_name: string | null;
  active_instance_id: number | null;
  updated_at: string | null;
  custom_fields: Record<string, unknown>;
  resolved_custom_field_schema: Record<string, unknown>;
  resolved_workflow_type: string | null;
  blockers: Array<{ id: number; title: string; status: string | null }>;
  blocking: Array<{ id: number; title: string; status: string | null }>;
}

export interface AgentHqProjectTaskSearchSummary extends TaskRecurrenceMetadata {
  id: number;
  title: string;
  status: string | null;
  task_type: string | null;
  project_id: number | null;
  workflow_id: number | null;
  workflow_name: string | null;
  agent_id: number | null;
  agent_name: string | null;
  active_instance_id: number | null;
  updated_at: string | null;
  matched_custom_fields: Record<string, unknown>;
}

export interface AgentHqProjectTaskSearchResponse {
  tasks: AgentHqProjectTaskSearchSummary[];
  total: number | null;
  hasMore: boolean | null;
  limit: number | null;
  offset: number | null;
  project_id: number | null;
}

export interface AgentHqTaskDetail extends AgentHqTaskSummary {
  description: string | null;
  latest_run_stage: string | null;
  latest_run_outcome: string | null;
  blocker_reason: string | null;
  integrity_state: string | null;
  integrity_warnings: string[];
  changed_files: string[];
}

export interface AgentHqTaskHistoryEntry {
  id: number;
  field: string | null;
  old_value: string | null;
  new_value: string | null;
  changed_by: string | null;
  created_at: string | null;
}

export type AgentHqTaskContextMode = 'summary' | 'full';

export interface AgentHqTaskContextOptions {
  includeNotes?: boolean;
  includeHistory?: boolean;
  includeRuns?: boolean;
  includeLease?: boolean;
  recentNotesLimit?: number;
  recentHistoryLimit?: number;
  recentRunsLimit?: number;
  recentExternalEventsLimit?: number;
  timelineLimit?: number;
  sinceTimestamp?: string;
  sinceNoteId?: number;
  sinceHistoryId?: number;
  includeNoisyEvents?: boolean;
}

export interface AgentHqTaskContextResponse extends RecordLike {
  task_id?: number;
  mode?: AgentHqTaskContextMode;
  server_summary?: string;
}

export interface AgentHqLifecycleCheckIn {
  stage: 'start' | 'progress' | 'blocker' | 'heartbeat';
  summary?: string;
  session_key?: string;
  blocker_reason?: string;
  meaningful_output?: boolean;
  details?: Record<string, unknown>;
}

export type AgentHqRecurringTaskOverlapPolicy = 'skip_if_active' | 'create_anyway';

export interface AgentHqRecurringTaskSeriesInput {
  project_id: number;
  workflow_id?: number;

  title_template: string;
  description_template?: string;
  task_type: string;
  priority: 'low' | 'medium' | 'high';
  story_points: number;
  status_on_create: string;
  schedule_expression: string;
  timezone: string;
  enabled?: boolean | number;
  overlap_policy?: AgentHqRecurringTaskOverlapPolicy;
  agent_id?: number | null;
  changed_by?: string;
}

export interface AgentHqRecurringTaskSeriesFilters {
  project_id?: number;
  workflow_id?: number;

  enabled?: boolean;
  next_run_from?: string;
  next_run_to?: string;
  limit?: number;
  offset?: number;
}

function asRecord(value: unknown): RecordLike {
  return value && typeof value === 'object' ? (value as RecordLike) : {};
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function asNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value)
    ? value
    : typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))
      ? Number(value)
      : null;
}

function asString(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function asStringArray(value: unknown): string[] {
  return asArray(value).map((item) => (typeof item === 'string' ? item : String(item))).filter(Boolean);
}

function isTextMimeType(mimeType: string | null): boolean {
  const normalized = (mimeType ?? '').toLowerCase();
  return normalized.startsWith('text/')
    || normalized.includes('json')
    || normalized.includes('xml')
    || normalized.includes('yaml')
    || normalized.includes('csv')
    || normalized === 'application/javascript'
    || normalized === 'application/typescript';
}

function appendQuery(path: string, params: Record<string, unknown> = {}): string {
  const qs = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === '') continue;
    qs.set(key, String(value));
  }
  const query = qs.toString();
  return query ? `${path}?${query}` : path;
}

function tenantSelectorQuery(input: Record<string, unknown> = {}): Record<string, unknown> {
  return input.tenant_id === undefined || input.tenant_id === null || input.tenant_id === ''
    ? {}
    : { tenant_id: input.tenant_id };
}

function omitTenantSelector<T extends Record<string, unknown>>(input: T): Omit<T, 'tenant_id'> {
  const { tenant_id: _tenantId, ...rest } = input;
  return rest;
}

function shapeTaskRef(value: unknown): { id: number; title: string; status: string | null } | null {
  const row = asRecord(value);
  const id = asNumber(row.id);
  const title = asString(row.title);
  if (id === null || title === null) return null;
  return {
    id,
    title,
    status: asString(row.status),
  };
}

export function shapeProjectSummary(value: unknown): AgentHqProjectSummary {
  const row = asRecord(value);
  return {
    id: asNumber(row.id) ?? 0,
    name: asString(row.name) ?? 'Untitled project',
    description: asString(row.description),
    agent_count: asNumber(row.agent_count) ?? 0,
    created_at: asString(row.created_at),
  };
}

export function shapeProjectFile(value: unknown): AgentHqProjectFile {
  const row = asRecord(value);
  const currentVersion = asNumber(row.current_version) ?? 1;
  return {
    id: asNumber(row.id) ?? 0,
    filename: asString(row.filename) ?? '',
    original_name: asString(row.original_name) ?? asString(row.filename) ?? '',
    mime_type: asString(row.mime_type) ?? 'application/octet-stream',
    size_bytes: asNumber(row.size_bytes) ?? 0,
    created_at: asString(row.created_at),
    uploaded_by: asString(row.uploaded_by),
    updated_at: asString(row.updated_at) ?? asString(row.created_at),
    updated_by: asString(row.updated_by) ?? asString(row.uploaded_by),
    current_version: currentVersion,
    current_version_id: asNumber(row.current_version_id),
    file_path: asString(row.file_path),
    folder: asString(row.folder) ?? '',
    path: asString(row.path) ?? (asString(row.original_name) ?? ''),
    workflow_id: asNumber(row.workflow_id),
    ...(row.new_version === true ? { new_version: true } : {}),
  };
}

export function shapeProjectFileVersion(value: unknown): AgentHqProjectFileVersion {
  const row = asRecord(value);
  return {
    id: asNumber(row.id) ?? 0,
    tenant_id: asNumber(row.tenant_id) ?? 0,
    project_id: asNumber(row.project_id) ?? 0,
    file_id: asNumber(row.file_id) ?? 0,
    version_number: asNumber(row.version_number) ?? 0,
    filename: asString(row.filename) ?? '',
    original_name: asString(row.original_name) ?? asString(row.filename) ?? '',
    mime_type: asString(row.mime_type) ?? 'application/octet-stream',
    size_bytes: asNumber(row.size_bytes) ?? 0,
    created_by: asString(row.created_by),
    created_at: asString(row.created_at),
    change_source: asString(row.change_source),
  };
}

export function shapeWorkflowFile(value: unknown): AgentHqWorkflowFile {
  const row = asRecord(value);
  return {
    ...shapeProjectFile(row),
    tenant_id: asNumber(row.tenant_id) ?? 0,
    project_id: asNumber(row.project_id) ?? 0,
    workflow_id: asNumber(row.workflow_id) ?? 0,
    scope: 'workflow',
  };
}

export function shapeWorkflowFileVersion(value: unknown): AgentHqWorkflowFileVersion {
  const row = asRecord(value);
  return {
    ...shapeProjectFileVersion(row),
    workflow_id: asNumber(row.workflow_id) ?? 0,
    scope: 'workflow',
  };
}

export function shapeWorkflowSummary(value: unknown): AgentHqWorkflowSummary {
  const row = asRecord(value);
  return {
    id: asNumber(row.id) ?? 0,
    project_id: asNumber(row.project_id) ?? 0,
    project_name: asString(row.project_name),
    name: asString(row.name) ?? 'Untitled workflow',
    goal: asString(row.goal),
    status: asString(row.status),
    task_count: asNumber(row.task_count) ?? 0,
    tasks_done: asNumber(row.tasks_done) ?? 0,
    total_story_points: asNumber(row.total_story_points) ?? 0,
    done_story_points: asNumber(row.done_story_points) ?? 0,
    remaining_story_points: asNumber(row.remaining_story_points) ?? 0,
    created_at: asString(row.created_at),
    started_at: asString(row.started_at),
    ended_at: asString(row.ended_at),
  };
}

export function shapeTaskSummary(value: unknown): AgentHqTaskSummary {
  const row = asRecord(value);
  return {
    ...taskRecurrenceMetadata(row),
    id: asNumber(row.id) ?? 0,
    title: asString(row.title) ?? 'Untitled task',
    status: asString(row.status),
    priority: asString(row.priority),
    task_type: asString(row.task_type),
    story_points: asNumber(row.story_points),
    project_id: asNumber(row.project_id),
    workflow_id: asNumber(row.workflow_id),
    workflow_name: asString(row.workflow_name),
    agent_id: asNumber(row.agent_id),
    agent_name: asString(row.agent_name),
    active_instance_id: asNumber(row.active_instance_id),
    updated_at: asString(row.updated_at),
    custom_fields: asRecord(row.custom_fields),
    resolved_custom_field_schema: asRecord(row.resolved_custom_field_schema),
    resolved_workflow_type: asString(row.resolved_workflow_type),
    blockers: asArray(row.blockers).map(shapeTaskRef).filter((item): item is NonNullable<typeof item> => item !== null),
    blocking: asArray(row.blocking).map(shapeTaskRef).filter((item): item is NonNullable<typeof item> => item !== null),
  };
}

export function shapeProjectTaskSearchSummary(value: unknown): AgentHqProjectTaskSearchSummary {
  const row = asRecord(value);
  return {
    ...taskRecurrenceMetadata(row),
    id: asNumber(row.id) ?? 0,
    title: asString(row.title) ?? 'Untitled task',
    status: asString(row.status),
    task_type: asString(row.task_type),
    project_id: asNumber(row.project_id),
    workflow_id: asNumber(row.workflow_id),
    workflow_name: asString(row.workflow_name),
    agent_id: asNumber(row.agent_id),
    agent_name: asString(row.agent_name),
    active_instance_id: asNumber(row.active_instance_id),
    updated_at: asString(row.updated_at),
    matched_custom_fields: asRecord(row.matched_custom_fields),
  };
}

function shapeProjectTaskSearchResponse(value: unknown): AgentHqProjectTaskSearchResponse {
  const body = asRecord(value);
  return {
    tasks: asArray(body.tasks).map(shapeProjectTaskSearchSummary),
    total: asNumber(body.total),
    hasMore: typeof body.hasMore === 'boolean' ? body.hasMore : null,
    limit: asNumber(body.limit),
    offset: asNumber(body.offset),
    project_id: asNumber(body.project_id),
  };
}

export function shapeTaskDetail(value: unknown): AgentHqTaskDetail {
  const row = asRecord(value);
  const summary = shapeTaskSummary(row);
  return {
    ...summary,
    description: asString(row.description),
    latest_run_stage: asString(row.latest_run_stage),
    latest_run_outcome: asString(row.latest_run_outcome),
    blocker_reason: asString(row.blocker_reason),
    integrity_state: asString(row.integrity_state),
    integrity_warnings: asStringArray(row.integrity_warnings),
    changed_files: asStringArray(row.changed_files),
  };
}

export function shapeTaskHistoryEntry(value: unknown): AgentHqTaskHistoryEntry {
  const row = asRecord(value);
  return {
    id: asNumber(row.id) ?? 0,
    field: asString(row.field),
    old_value: asString(row.old_value),
    new_value: asString(row.new_value),
    changed_by: asString(row.changed_by),
    created_at: asString(row.created_at),
  };
}

export const VALID_TASK_PRIORITIES = ['low', 'medium', 'high'] as const;
export const VALID_TASK_STORY_POINTS = [1, 2, 3, 5, 8, 13, 21] as const;
// Legacy/default seed list only. Workflow-specific task types are resolved from
// workflow definition config and must not be treated as a global enum.
export const VALID_TASK_TYPES = [
  'frontend',
  'backend',
  'fullstack',
  'qa',
  'design',
  'marketing',
  'pm',
  'pm_analysis',
  'pm_operational',
  'ops',
  'data',
  'adhoc',
  'other',
] as const;

export class AgentHqApiClient {
  private readonly runIdentity: () => AgentRunIdentity | null;

  constructor(
    private readonly baseUrl: string,
    private readonly apiKey?: string | null,
    runIdentity: AgentRunIdentity | null | (() => AgentRunIdentity | null) = runIdentitySourceFromEnv(process.env),
  ) {
    this.runIdentity = typeof runIdentity === 'function' ? runIdentity : () => runIdentity;
  }

  private async request<T>(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<T> {
    const url = `${this.baseUrl}${path}`;
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'x-agent-hq-mcp-client': 'agent-hq-mcp',
      ...agentRunHeaders(this.runIdentity()),
    };
    if (this.apiKey) headers.Authorization = `Bearer ${this.apiKey}`;
    const opts: RequestInit = {
      method,
      headers,
    };
    if (body !== undefined) {
      opts.body = JSON.stringify(body);
    }

    const res = await fetch(url, opts);
    const text = await res.text();

    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch {
      throw new Error(`Agent HQ API returned non-JSON response (${res.status}): ${text.slice(0, 200)}`);
    }

    if (!res.ok) {
      throw new AgentHqApiError(apiErrorMessage(data, `HTTP ${res.status}`), res.status, data);
    }

    return data as T;
  }

  /** Metrics tools use the exact REST contract consumed by the reporting UI. */
  metricsGet(path: string, params: Record<string, unknown> = {}): Promise<unknown> {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) if (value !== undefined && value !== null) query.set(key, String(value));
    return this.request('GET', `/api/v1/metrics${path}${query.size ? `?${query}` : ''}`);
  }

  metricsWrite(method: 'POST' | 'PUT' | 'DELETE', path: string, body?: unknown): Promise<unknown> {
    return this.request(method, `/api/v1/metrics${path}`, body);
  }

  private async requestMultipart<T>(
    method: string,
    path: string,
    body: FormData,
  ): Promise<T> {
    const url = `${this.baseUrl}${path}`;
    const headers: Record<string, string> = {
      'x-agent-hq-mcp-client': 'agent-hq-mcp',
      ...agentRunHeaders(this.runIdentity()),
    };
    if (this.apiKey) headers.Authorization = `Bearer ${this.apiKey}`;

    const res = await fetch(url, { method, headers, body });
    const text = await res.text();

    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch {
      throw new Error(`Agent HQ API returned non-JSON response (${res.status}): ${text.slice(0, 200)}`);
    }

    if (!res.ok) {
      throw new AgentHqApiError(apiErrorMessage(data, `HTTP ${res.status}`), res.status, data);
    }

    return data as T;
  }

  private async requestArrayBuffer(
    path: string,
  ): Promise<{ bytes: Buffer; contentType: string | null }> {
    const url = `${this.baseUrl}${path}`;
    const headers: Record<string, string> = {
      'x-agent-hq-mcp-client': 'agent-hq-mcp',
      ...agentRunHeaders(this.runIdentity()),
    };
    if (this.apiKey) headers.Authorization = `Bearer ${this.apiKey}`;

    const res = await fetch(url, { method: 'GET', headers });
    const contentType = res.headers.get('content-type');
    if (!res.ok) {
      const text = await res.text();
      let data: unknown;
      try {
        data = JSON.parse(text);
      } catch {
        throw new Error(`Agent HQ API returned HTTP ${res.status}: ${text.slice(0, 200)}`);
      }
      throw new AgentHqApiError(apiErrorMessage(data, `HTTP ${res.status}`), res.status, data);
    }

    return {
      bytes: Buffer.from(await res.arrayBuffer()),
      contentType,
    };
  }

  apiRequest(method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, body?: unknown) {
    if (!path.startsWith('/api/v1/')) {
      throw new Error('path must start with /api/v1/');
    }
    return this.request<unknown>(method, path, body);
  }

  listProjects() {
    return this.request<unknown[]>('GET', '/api/v1/projects').then((rows) => rows.map(shapeProjectSummary));
  }

  getProject(id: number) {
    return this.request<unknown>('GET', `/api/v1/projects/${id}`).then(shapeProjectSummary);
  }

  createProject(data: {
    name: string;
    description?: string;
    context_md?: string;
    repo_path?: string | null;
    repo_url?: string | null;
    repo_access_mode?: 'worktree' | 'clone' | null;
  }) {
    return this.request<unknown>('POST', '/api/v1/projects', data);
  }

  updateProject(id: number, data: {
    name?: string;
    description?: string;
    context_md?: string;
    repo_path?: string | null;
    repo_url?: string | null;
    repo_access_mode?: 'worktree' | 'clone' | null;
  }) {
    return this.request<unknown>('PUT', `/api/v1/projects/${id}`, data);
  }

  deleteProject(id: number, force?: boolean) {
    const qs = new URLSearchParams();
    if (force) qs.set('force', 'true');
    return this.request<unknown>('DELETE', `/api/v1/projects/${id}${qs.toString() ? `?${qs.toString()}` : ''}`);
  }

  listProjectFiles(projectId: number, options: AgentHqFileListOptions = {}) {
    return this.request<unknown[]>('GET', `/api/v1/projects/${projectId}/files${fileQuery(options)}`).then((rows) => rows.map(shapeProjectFile));
  }

  /** The file at folder/name in the project's own files. */
  async findProjectFile(projectId: number, path: string) {
    const [file] = await this.listProjectFiles(projectId, { path });
    if (!file) throw new Error(`No project file at "${path}"`);
    return file;
  }

  moveProjectFile(projectId: number, fileId: number, move: AgentHqFileMove) {
    return this.request<unknown>('PATCH', `/api/v1/projects/${projectId}/files/${fileId}`, move).then(shapeProjectFile);
  }

  getProjectFile(projectId: number, fileId: number) {
    return this.request<unknown>('GET', `/api/v1/projects/${projectId}/files/${fileId}`).then(shapeProjectFile);
  }

  listProjectFileVersions(projectId: number, fileId: number) {
    return this.request<unknown[]>('GET', `/api/v1/projects/${projectId}/files/${fileId}/versions`).then((rows) => rows.map(shapeProjectFileVersion));
  }

  async downloadProjectFile(projectId: number, fileId: number, includeText = true): Promise<AgentHqProjectFileDownload> {
    const metadata = await this.getProjectFile(projectId, fileId);
    const { bytes, contentType } = await this.requestArrayBuffer(`/api/v1/projects/${projectId}/files/${fileId}/download`);
    const mimeType = metadata.mime_type || contentType;
    return {
      metadata,
      content_base64: bytes.toString('base64'),
      encoding: 'base64',
      text: includeText && isTextMimeType(mimeType) ? bytes.toString('utf8') : null,
    };
  }

  uploadProjectFile(projectId: number, data: {
    filename: string;
    content_base64: string;
    mime_type?: string;
    uploaded_by?: string;
    folder?: string;
  }) {
    return this.requestMultipart<unknown>('POST', `/api/v1/projects/${projectId}/files`, uploadForm(data)).then(shapeProjectFile);
  }

  replaceProjectFile(projectId: number, fileId: number, data: {
    filename: string;
    content_base64: string;
    mime_type?: string;
    uploaded_by?: string;
  }) {
    const form = new FormData();
    const bytes = Uint8Array.from(Buffer.from(data.content_base64, 'base64'));
    form.append('file', new Blob([bytes], { type: data.mime_type ?? 'application/octet-stream' }), data.filename);
    if (data.uploaded_by) form.append('uploaded_by', data.uploaded_by);
    return this.requestMultipart<unknown>('PUT', `/api/v1/projects/${projectId}/files/${fileId}`, form).then(shapeProjectFile);
  }

  deleteProjectFile(projectId: number, fileId: number) {
    return this.request<unknown>('DELETE', `/api/v1/projects/${projectId}/files/${fileId}`);
  }

  listWorkflowFiles(projectId: number, workflowId: number, options: AgentHqFileListOptions = {}) {
    return this.request<unknown[]>('GET', `/api/v1/projects/${projectId}/workflows/${workflowId}/files${fileQuery(options)}`).then((rows) => rows.map(shapeWorkflowFile));
  }

  /** The file at folder/name in the workflow's folder. */
  async findWorkflowFile(projectId: number, workflowId: number, path: string) {
    const [file] = await this.listWorkflowFiles(projectId, workflowId, { path });
    if (!file) throw new Error(`No workflow file at "${path}"`);
    return file;
  }

  moveWorkflowFile(projectId: number, workflowId: number, fileId: number, move: AgentHqFileMove) {
    return this.request<unknown>('PATCH', `/api/v1/projects/${projectId}/workflows/${workflowId}/files/${fileId}`, move).then(shapeProjectFile);
  }

  getWorkflowFile(projectId: number, workflowId: number, fileId: number) {
    return this.request<unknown>('GET', `/api/v1/projects/${projectId}/workflows/${workflowId}/files/${fileId}`).then(shapeWorkflowFile);
  }

  listWorkflowFileVersions(projectId: number, workflowId: number, fileId: number) {
    return this.request<unknown[]>('GET', `/api/v1/projects/${projectId}/workflows/${workflowId}/files/${fileId}/versions`).then((rows) => rows.map(shapeWorkflowFileVersion));
  }

  async downloadWorkflowFile(projectId: number, workflowId: number, fileId: number, includeText = true): Promise<AgentHqWorkflowFileDownload> {
    const metadata = await this.getWorkflowFile(projectId, workflowId, fileId);
    const { bytes, contentType } = await this.requestArrayBuffer(`/api/v1/projects/${projectId}/workflows/${workflowId}/files/${fileId}/download`);
    const mimeType = metadata.mime_type || contentType;
    return {
      metadata,
      content_base64: bytes.toString('base64'),
      encoding: 'base64',
      text: includeText && isTextMimeType(mimeType) ? bytes.toString('utf8') : null,
    };
  }

  uploadWorkflowFile(projectId: number, workflowId: number, data: {
    filename: string;
    content_base64: string;
    mime_type?: string;
    uploaded_by?: string;
    folder?: string;
  }) {
    return this.requestMultipart<unknown>('POST', `/api/v1/projects/${projectId}/workflows/${workflowId}/files`, uploadForm(data)).then(shapeWorkflowFile);
  }

  replaceWorkflowFile(projectId: number, workflowId: number, fileId: number, data: {
    filename: string;
    content_base64: string;
    mime_type?: string;
    uploaded_by?: string;
  }) {
    const form = new FormData();
    const bytes = Uint8Array.from(Buffer.from(data.content_base64, 'base64'));
    form.append('file', new Blob([bytes], { type: data.mime_type ?? 'application/octet-stream' }), data.filename);
    if (data.uploaded_by) form.append('uploaded_by', data.uploaded_by);
    return this.requestMultipart<unknown>('PUT', `/api/v1/projects/${projectId}/workflows/${workflowId}/files/${fileId}`, form).then(shapeWorkflowFile);
  }

  deleteWorkflowFile(projectId: number, workflowId: number, fileId: number) {
    return this.request<unknown>('DELETE', `/api/v1/projects/${projectId}/workflows/${workflowId}/files/${fileId}`);
  }

  listWorkflows(params: { project_id?: number; include_closed?: boolean } = {}) {
    const qs = new URLSearchParams();
    if (params.project_id !== undefined) qs.set('project_id', String(params.project_id));
    if (params.include_closed) qs.set('include_closed', 'true');
    const q = qs.toString();
    return this.request<unknown[]>('GET', `/api/v1/workflows${q ? `?${q}` : ''}`).then((rows) => rows.map(shapeWorkflowSummary));
  }

  getWorkflow(id: number) {
    return this.request<unknown>('GET', `/api/v1/workflows/${id}`).then(shapeWorkflowSummary);
  }

  updateWorkflow(id: number, data: Record<string, unknown>) {
    return this.request<unknown>('PUT', `/api/v1/workflows/${id}`, data);
  }

  deleteWorkflow(id: number) {
    return this.request<unknown>('DELETE', `/api/v1/workflows/${id}`);
  }

  // Completing and closing are their own endpoints rather than a status field write on
  // updateWorkflow: both stamp ended_at, and completing also stands down the workflow's agents.
  // A PUT that only sets status = 'complete' produces a workflow that reads as finished but
  // never ended. Returned rows are the raw workflow record, so they are not run through
  // shapeWorkflowSummary — that shape would report task_count 0 for metrics it was never given.
  completeWorkflow(id: number, data: Record<string, unknown> = {}) {
    return this.request<unknown>('POST', `/api/v1/workflows/${id}/complete`, data);
  }

  closeWorkflow(id: number, data: Record<string, unknown> = {}) {
    return this.request<unknown>('POST', `/api/v1/workflows/${id}/close`, data);
  }

  listTasks(params: {
    project_id?: number;
    workflow_id?: number;
    status?: string;
    limit?: number;
    offset?: number;
  } = {}) {
    const qs = new URLSearchParams();
    if (params.project_id !== undefined) qs.set('project_id', String(params.project_id));
    if (params.workflow_id !== undefined) qs.set('workflow_id', String(params.workflow_id));
    if (params.status) qs.set('status', params.status);
    qs.set('limit', String(Math.min(params.limit ?? 50, 100)));
    qs.set('view','summary');
    qs.set('offset', String(params.offset ?? 0));
    return this.request<unknown>('GET', `/api/v1/tasks?${qs.toString()}`).then((payload) => {
      const body = asRecord(payload);
      const tasks = Array.isArray(payload) ? payload : asArray(body.tasks);
      return {
        tasks: tasks.map(shapeTaskSummary),
        total: asNumber(body.total),
        hasMore: typeof body.hasMore === 'boolean' ? body.hasMore : null,
        limit: asNumber(body.limit),
        offset: asNumber(body.offset),
      };
    });
  }

  searchProjectTasks(params: {
    workflow_id?: number;

    statuses?: string[];
    status?: string;
    active_only?: boolean;
    nonterminal_only?: boolean;
    task_type?: string;
    custom_fields?: Record<string, unknown>;
    limit?: number;
    offset?: number;
  } = {}) {
    return this.request<unknown>('POST', '/api/v1/tasks/project-search', params).then(shapeProjectTaskSearchResponse);
  }

  getEffectiveAccess() {
    return this.request<import('./accessView').McpEffectiveAccess>('GET', '/api/v1/mcp/access');
  }

  getTask(id: number) {
    return this.request<unknown>('GET', `/api/v1/tasks/${id}`).then(shapeTaskDetail);
  }

  getTaskContext(id: number, mode: AgentHqTaskContextMode = 'summary', options: AgentHqTaskContextOptions = {}) {
    const qs = new URLSearchParams();
    qs.set('mode', mode);

    const boolFields: Array<keyof Pick<AgentHqTaskContextOptions, 'includeNotes' | 'includeHistory' | 'includeRuns' | 'includeLease' | 'includeNoisyEvents'>> = [
      'includeNotes',
      'includeHistory',
      'includeRuns',
      'includeLease',
      'includeNoisyEvents',
    ];
    for (const key of boolFields) {
      const value = options[key];
      if (typeof value === 'boolean') qs.set(key, value ? 'true' : 'false');
    }

    const numberFields: Array<keyof Pick<AgentHqTaskContextOptions, 'recentNotesLimit' | 'recentHistoryLimit' | 'recentRunsLimit' | 'recentExternalEventsLimit' | 'timelineLimit' | 'sinceNoteId' | 'sinceHistoryId'>> = [
      'recentNotesLimit',
      'recentHistoryLimit',
      'recentRunsLimit',
      'recentExternalEventsLimit',
      'timelineLimit',
      'sinceNoteId',
      'sinceHistoryId',
    ];
    for (const key of numberFields) {
      const value = options[key];
      if (typeof value === 'number' && Number.isFinite(value)) qs.set(key, String(Math.trunc(value)));
    }

    if (options.sinceTimestamp) qs.set('sinceTimestamp', options.sinceTimestamp);

    return this.request<AgentHqTaskContextResponse>('GET', `/api/v1/tasks/${id}/context?${qs.toString()}`);
  }

  deleteTask(id: number, deletedBy?: string) {
    const qs = new URLSearchParams();
    if (deletedBy) qs.set('deleted_by', deletedBy);
    return this.request<unknown>('DELETE', `/api/v1/tasks/${id}${qs.toString() ? `?${qs.toString()}` : ''}`);
  }

  getTaskNotes(id: number) {
    return this.request<unknown[]>('GET', `/api/v1/tasks/${id}/notes`);
  }

  getTaskHistory(id: number) {
    return this.request<unknown[]>('GET', `/api/v1/tasks/${id}/history`).then((rows) => rows.map(shapeTaskHistoryEntry));
  }

  getTaskInstances(id: number) {
    return this.request<unknown[]>('GET', `/api/v1/tasks/${id}/instances`);
  }

  getTaskActiveOwner(id: number) {
    return this.request<unknown>('GET', `/api/v1/tasks/${id}/active-owner`);
  }

  getTaskRelationshipTypes(id: number) {
    return this.request<unknown>('GET', `/api/v1/tasks/${id}/relationship-types`);
  }

  listTaskRelationships(id: number) {
    return this.request<unknown>('GET', `/api/v1/tasks/${id}/relationships`);
  }

  createTaskRelationship(id: number, data: {
    target_task_id: number;
    relationship_type_key: string;
    metadata?: Record<string, unknown>;
    created_by?: string;
  }) {
    return this.request<unknown>('POST', `/api/v1/tasks/${id}/relationships`, {
      target_task_id: data.target_task_id,
      relationship_type_key: data.relationship_type_key,
      metadata: data.metadata,
      created_by: data.created_by ?? 'Agent HQ MCP',
    });
  }

  deleteTaskRelationship(id: number, relationshipId: number) {
    return this.request<unknown>('DELETE', `/api/v1/tasks/${id}/relationships/${relationshipId}`);
  }

  createTask(data: {
    title: string;
    project_id: number;
    description?: string;
    workflow_id: number;
    status?: string;
    priority?: string;
    task_type?: string;
    story_points?: number | null;
    on_duplicate?: 'error' | 'reuse';
    custom_fields?: Record<string, unknown>;
    agent_id?: number | null;
    blockers?: number[];
    changed_by?: string;
    dry_run?: boolean;
  }) {
    if (data.dry_run) {
      return Promise.resolve({
        dry_run: true,
        preview: {
          method: 'POST',
          path: '/api/v1/tasks',
          body: {
            title: data.title,
            project_id: data.project_id,
            description: data.description ?? '',
            workflow_id: data.workflow_id,
            ...(data.status === undefined ? {} : { status: data.status }),
            priority: data.priority ?? 'medium',
            task_type: data.task_type ?? 'backend',
            story_points: data.story_points ?? null,
            on_duplicate: data.on_duplicate ?? 'error',
            custom_fields: data.custom_fields ?? {},
            agent_id: data.agent_id ?? null,
            blockers: data.blockers ?? [],
            changed_by: data.changed_by ?? 'Agent HQ',
          },
        },
      });
    }
    return this.request<unknown>('POST', '/api/v1/tasks', {
      title: data.title,
      project_id: data.project_id,
      description: data.description,
      workflow_id: data.workflow_id,
      status: data.status,
      priority: data.priority,
      task_type: data.task_type,
      story_points: data.story_points,
      on_duplicate: data.on_duplicate,
      custom_fields: data.custom_fields,
      agent_id: data.agent_id,
      blockers: data.blockers,
      changed_by: data.changed_by ?? 'Agent HQ',
    });
  }

  updateTask(
    id: number,
    data: {
      title?: string;
      description?: string;
      priority?: string;
      workflow_id?: number;
      task_type?: string;
      story_points?: number | null;
      custom_fields?: Record<string, unknown>;
      agent_id?: number | null;
      changed_by?: string;
      dry_run?: boolean;
    },
  ) {
    if (data.dry_run) {
      return Promise.resolve({
        dry_run: true,
        preview: {
          method: 'PUT',
          path: `/api/v1/tasks/${id}`,
          body: {
            ...data,
            changed_by: data.changed_by ?? 'Agent HQ',
          },
        },
      });
    }
    return this.request<unknown>('PUT', `/api/v1/tasks/${id}`, {
      ...data,
      changed_by: data.changed_by ?? 'Agent HQ',
    });
  }


  requestDecision(taskId: number, request: Record<string, unknown>) {
    return this.request<unknown>('POST', `/api/v1/decisions/task/${taskId}`, request);
  }

  listTaskDecisions(taskId: number, query: {status?: string; limit?: number; offset?: number}) {
    return this.request<unknown>('GET', appendQuery(`/api/v1/decisions/task/${taskId}`, query));
  }

  addTaskNote(id: number, content: string) {
    return this.request<unknown>('POST', `/api/v1/tasks/${id}/notes`, {
      content,
      source: 'mcp',
    });
  }

  startInstance(id: number, data: {
    summary?: string;
    session_key?: string;
    notes?: string;
  } = {}) {
    return this.request<unknown>('PUT', `/api/v1/instances/${id}/start`, data);
  }

  checkInInstance(id: number, data: AgentHqLifecycleCheckIn) {
    return this.request<unknown>('POST', `/api/v1/instances/${id}/check-in`, data);
  }

  recordReviewEvidence(id: number, data: {
    review_branch: string;
    review_commit: string;
    review_url?: string;
    summary?: string;
  }) {
    return this.request<unknown>('PUT', `/api/v1/tasks/${id}/review-evidence`, data);
  }

  recordQaEvidence(id: number, data: {
    qa_verified_commit: string;
    qa_tested_url?: string;
    notes?: string;
  }) {
    return this.request<unknown>('PUT', `/api/v1/tasks/${id}/qa-evidence`, data);
  }

  recordDeployEvidence(id: number, data: {
    merged_commit?: string;
    deployed_commit: string;
    deploy_target: string;
    deployed_at?: string;
    summary?: string;
  }) {
    return this.request<unknown>('PUT', `/api/v1/tasks/${id}/deploy-evidence`, data);
  }

  recordLiveVerification(id: number, data: {
    live_verified_by: string;
    live_verified_at?: string;
    summary?: string;
  }) {
    return this.request<unknown>('PUT', `/api/v1/tasks/${id}/live-verification`, data);
  }

  postTaskOutcome(id: number, data: {
    outcome: string;
    summary?: string;
    payload?: Record<string, unknown>;
    dry_run?: boolean;
    changed_by?: string;
    instance_id?: number;
    blocker_reason?: string;
    failure_detail?: string;
  }) {
    return this.request<unknown>('POST', `/api/v1/tasks/${id}/outcome`, data);
  }

  listRecurringTaskSeries(params: AgentHqRecurringTaskSeriesFilters = {}) {
    return this.request<unknown>('GET', appendQuery('/api/v1/recurring-task-series', { ...params }));
  }

  getRecurringTaskSeries(id: number, limit?: number) {
    return this.request<unknown>('GET', appendQuery(`/api/v1/recurring-task-series/${id}`, { limit }));
  }

  getRecurringTaskSeriesHistory(id: number, limit?: number) {
    return this.request<unknown>('GET', appendQuery(`/api/v1/recurring-task-series/${id}/history`, { limit }));
  }

  createRecurringTaskSeries(data: AgentHqRecurringTaskSeriesInput) {
    return this.request<unknown>('POST', '/api/v1/recurring-task-series', data);
  }

  updateRecurringTaskSeries(id: number, data: Partial<AgentHqRecurringTaskSeriesInput>) {
    return this.request<unknown>('PUT', `/api/v1/recurring-task-series/${id}`, data);
  }

  enableRecurringTaskSeries(id: number, changedBy?: string) {
    return this.request<unknown>('POST', `/api/v1/recurring-task-series/${id}/enable`, {
      changed_by: changedBy ?? 'Agent HQ MCP',
    });
  }

  disableRecurringTaskSeries(id: number, changedBy?: string) {
    return this.request<unknown>('POST', `/api/v1/recurring-task-series/${id}/disable`, {
      changed_by: changedBy ?? 'Agent HQ MCP',
    });
  }

  runRecurringTaskSeriesNow(id: number, changedBy?: string) {
    return this.request<unknown>('POST', `/api/v1/recurring-task-series/${id}/run-now`, {
      changed_by: changedBy ?? 'Agent HQ MCP',
    });
  }

  addBlocker(taskId: number, blockedByTaskId: number, dryRun?: boolean) {
    if (dryRun) {
      return Promise.resolve({
        dry_run: true,
        deprecation_warning: 'agent_hq_add_blocker is legacy compatibility. Prefer agent_hq_get_task_relationship_types plus agent_hq_create_task_relationship with a configured dispatch-blocking relationship type.',
        preview: {
          method: 'POST',
          path: `/api/v1/tasks/${taskId}/blockers`,
          body: { blocker_id: blockedByTaskId },
        },
      });
    }
    return this.request<unknown>('POST', `/api/v1/tasks/${taskId}/blockers`, {
      blocker_id: blockedByTaskId,
    });
  }

  removeBlocker(taskId: number, blockerId: number) {
    return this.request<unknown>('DELETE', `/api/v1/tasks/${taskId}/blockers/${blockerId}`);
  }

  createWorkflow(data: {
    project_id: number;
    name: string;
    goal?: string;
    workflow_type?: string;
    source_workflow_id?: number;
    status?: 'planning' | 'active' | 'paused' | 'complete' | 'closed';
    length_kind?: 'time' | 'runs';
    length_value?: string;
    started_at?: string | null;
    environment_setup?: EnvironmentSetup;
    repo_access_mode?: 'worktree' | 'clone' | null;
    repo_path?: string | null;
    repo_url?: string | null;
    dry_run?: boolean;
  }) {
    if (data.dry_run) {
      return Promise.resolve({
        dry_run: true,
        preview: {
          method: 'POST',
          path: '/api/v1/workflows',
          body: {
            project_id: data.project_id,
            name: data.name,
            goal: data.goal ?? '',
            workflow_type: data.workflow_type,
            source_workflow_id: data.source_workflow_id,
            status: data.status ?? 'planning',
            length_kind: data.length_kind ?? 'time',
            length_value: data.length_value ?? '',
            started_at: data.started_at ?? null,
            environment_setup: data.environment_setup,
            repo_access_mode: data.repo_access_mode ?? null,
            repo_path: data.repo_path ?? null,
            repo_url: data.repo_url ?? null,
          },
        },
      });
    }
    return this.request<unknown>('POST', '/api/v1/workflows', data);
  }

  private async resolveConfiguredOutcomeForStatus(taskId: number, targetStatus: string): Promise<string | null> {
    let task: AgentHqTaskDetail;
    try {
      task = await this.getTask(taskId);
    } catch {
      return null;
    }

    if (!task.status || task.project_id == null || task.workflow_id == null) return null;

    let payload: unknown;
    try {
      payload = await this.listRoutingTransitions({ project_id: task.project_id, workflow_id: task.workflow_id });
    } catch {
      return null;
    }

    const transitions = asArray(asRecord(payload).transitions)
      .map(asRecord)
      .filter((transition) => {
        const enabled = transition.enabled;
        return asString(transition.from_status) === task.status
          && asString(transition.to_status) === targetStatus
          && asString(transition.outcome)
          // Agent HQ posts runtime_failed itself; a move never stands in for it.
          && !isBackendSystemOutcome(asString(transition.outcome) ?? '')
          && (enabled === undefined || enabled === null || enabled === true || enabled === 1 || enabled === '1')
          && (asString(transition.task_type) == null || asString(transition.task_type) === task.task_type);
      })
      .sort((left, right) => {
        const leftSpecific = asString(left.task_type) ? 1 : 0;
        const rightSpecific = asString(right.task_type) ? 1 : 0;
        if (leftSpecific !== rightSpecific) return rightSpecific - leftSpecific;
        return (asNumber(right.priority) ?? 0) - (asNumber(left.priority) ?? 0);
      });

    return asString(transitions[0]?.outcome);
  }

  async moveTask(
    id: number,
    data: {
      status: string;
      summary?: string;
      changed_by?: string;
      payload?: Record<string, unknown>;
      failure_detail?: string;
      dry_run?: boolean;
    },
  ) {
    // Compatibility bridge for status-targeted MCP moves.
    // The canonical backend truth is still outcome-driven. These aliases only
    // cover the legacy/default lifecycle statuses, while workflow-type workflows
    // may expose different configured outcome keys.
    const statusToOutcome: Record<string, string> = {
      review: 'completed_for_review',
      dev_deploy_queued: 'dev_deploy_queued',
      qa_pass: 'qa_pass',
      deployed: 'deployed_live',
      done: 'live_verified',
    };

    const outcome = await this.resolveConfiguredOutcomeForStatus(id, data.status)
      ?? statusToOutcome[data.status];
    if (outcome) {
      const body = {
        outcome,
        summary: data.summary,
        changed_by: data.changed_by ?? 'Agent HQ',
        payload: data.payload,
        failure_detail: data.failure_detail,
      };
      if (data.dry_run) {
        return Promise.resolve({
          dry_run: true,
          preview: {
            method: 'POST',
            path: `/api/v1/tasks/${id}/outcome`,
            body,
          },
        });
      }
      return this.request<unknown>('POST', `/api/v1/tasks/${id}/outcome`, body);
    }

    const body = {
      status: data.status,
      changed_by: data.changed_by ?? 'Agent HQ',
    };
    if (data.dry_run) {
      return Promise.resolve({
        dry_run: true,
        preview: {
          method: 'PUT',
          path: `/api/v1/tasks/${id}`,
          body,
        },
      });
    }
    return this.request<unknown>('PUT', `/api/v1/tasks/${id}`, body);
  }

  listAgents(params: { project_id?: number } = {}) {
    const qs = new URLSearchParams();
    if (params.project_id !== undefined) qs.set('project_id', String(params.project_id));
    const q = qs.toString();
    return this.request<unknown[]>('GET', `/api/v1/agents${q ? `?${q}` : ''}`);
  }

  getAgentResolution(id: number, workflowId?: number) {
    return this.request<unknown>('GET', `/api/v1/agents/${id}/resolution${workflowId ? `?workflow_id=${workflowId}` : ''}`);
  }

  listUsers() { return this.request<unknown>('GET',`/api/v1/people/users`); }
  getUser(id:number) { return this.request<unknown>('GET',`/api/v1/people/users/${id}`); }
  createUser(body:Record<string,unknown>) { return this.request<unknown>('POST',`/api/v1/people/users`,body); }
  updateUser(id:number,body:Record<string,unknown>) { return this.request<unknown>('PUT',`/api/v1/people/users/${id}`,body); }
  deleteUser(id:number) { return this.request<unknown>('DELETE',`/api/v1/people/users/${id}`); }
  listPeopleRoles() { return this.request<unknown>('GET',`/api/v1/people/roles`); }
  createPeopleRole(body:Record<string,unknown>) { return this.request<unknown>('POST',`/api/v1/people/roles`,body); }
  updatePeopleRole(id:number,body:Record<string,unknown>) { return this.request<unknown>('PUT',`/api/v1/people/roles/${id}`,body); }
  deletePeopleRole(id:number) { return this.request<unknown>('DELETE',`/api/v1/people/roles/${id}`); }
  listPeopleAssignments() { return this.request<unknown>('GET',`/api/v1/people/assignments`); }
  assignPeopleRole(body:Record<string,unknown>) { return this.request<unknown>('POST',`/api/v1/people/assignments`,body); }
  removePeopleAssignment(id:number) { return this.request<unknown>('DELETE',`/api/v1/people/assignments/${id}`); }

  getAgent(id: number) {
    return this.request<unknown>('GET', `/api/v1/agents/${id}`);
  }

  createAgent(data: Record<string, unknown>) {
    return this.request<unknown>('POST', '/api/v1/agents', data);
  }

  provisionFullAgent(data: Record<string, unknown>) {
    return this.request<unknown>('POST', '/api/v1/agents/provision-full', data);
  }

  updateAgent(id: number, data: Record<string, unknown>) {
    return this.request<unknown>('PUT', `/api/v1/agents/${id}`, data);
  }

  deleteAgent(id: number) {
    return this.request<unknown>('DELETE', `/api/v1/agents/${id}`);
  }

  getAgentJobInstructions(id: number) {
    return this.request<unknown>('GET', `/api/v1/agents/${id}/job-instructions`);
  }

  getAgentDocs(id: number) {
    return this.request<unknown>('GET', `/api/v1/agents/${id}/docs`);
  }

  syncAgentMcp(id: number, workingDirectory?: string) {
    return this.request<unknown>('POST', `/api/v1/agents/${id}/mcp/sync`, workingDirectory ? { working_directory: workingDirectory } : {});
  }

  listTools() {
    return this.request<unknown[]>('GET', '/api/v1/tools');
  }

  getTool(id: number) {
    return this.request<unknown>('GET', `/api/v1/tools/${id}`);
  }

  createTool(data: Record<string, unknown>) {
    return this.request<unknown>('POST', '/api/v1/tools', data);
  }

  updateTool(id: number, data: Record<string, unknown>) {
    return this.request<unknown>('PUT', `/api/v1/tools/${id}`, data);
  }

  deleteTool(id: number) {
    return this.request<unknown>('DELETE', `/api/v1/tools/${id}`);
  }

  testTool(id: number, input: Record<string, unknown>) {
    return this.request<unknown>('POST', `/api/v1/tools/${id}/test`, { input });
  }

  listAgentTools(agentId: number) {
    return this.request<unknown[]>('GET', `/api/v1/agents/${agentId}/tools`);
  }

  assignToolToAgent(agentId: number, toolId: number, overrides?: Record<string, unknown>, enabled?: boolean) {
    return this.request<unknown>('POST', `/api/v1/agents/${agentId}/tools`, {
      tool_id: toolId,
      ...(overrides ? { overrides } : {}),
      ...(enabled !== undefined ? { enabled } : {}),
    });
  }

  removeToolFromAgent(agentId: number, toolId: number) {
    return this.request<unknown>('DELETE', `/api/v1/agents/${agentId}/tools/${toolId}`);
  }

  listSkills() {
    return this.request<unknown[]>('GET', '/api/v1/skills');
  }

  listAgentSkills(agentId: number) {
    return this.request<unknown>('GET', `/api/v1/agents/${agentId}/skills`);
  }

  assignSkillToAgent(agentId: number, input: { skill_name?: string; skill_id?: number }) {
    return this.request<unknown>('POST', `/api/v1/agents/${agentId}/skills`, input);
  }

  removeSkillFromAgent(agentId: number, skillIdentifier: string | number | { skill_name?: string; skill_id?: number | string }) {
    if (typeof skillIdentifier === 'object' && skillIdentifier !== null) {
      const identifier = skillIdentifier.skill_name ?? skillIdentifier.skill_id ?? '';
      return this.request<unknown>('DELETE', `/api/v1/agents/${agentId}/skills/${encodeURIComponent(String(identifier))}`, skillIdentifier);
    }
    return this.request<unknown>('DELETE', `/api/v1/agents/${agentId}/skills/${encodeURIComponent(String(skillIdentifier))}`);
  }

  getSkill(name: string) {
    return this.request<unknown>('GET', `/api/v1/skills/${encodeURIComponent(name)}`);
  }

  createSkill(data: { name: string; description?: string; content?: string }) {
    return this.request<unknown>('POST', '/api/v1/skills', data);
  }

  updateSkill(name: string, content: string) {
    return this.request<unknown>('PUT', `/api/v1/skills/${encodeURIComponent(name)}`, { content });
  }

  deleteSkill(name: string) {
    return this.request<unknown>('DELETE', `/api/v1/skills/${encodeURIComponent(name)}`);
  }

  // ── Teams ──────────────────────────────────────────────────────────────────

  listTeams() {
    return this.request<unknown[]>('GET', '/api/v1/teams');
  }

  getTeam(id: number) {
    return this.request<unknown>('GET', `/api/v1/teams/${id}`);
  }

  createTeam(data: Record<string, unknown>) {
    return this.request<unknown>('POST', '/api/v1/teams', data);
  }

  updateTeam(id: number, data: Record<string, unknown>) {
    return this.request<unknown>('PATCH', `/api/v1/teams/${id}`, data);
  }

  deleteTeam(id: number) {
    return this.request<unknown>('DELETE', `/api/v1/teams/${id}`);
  }

  listTeamMembers(teamId: number) {
    return this.request<unknown[]>('GET', `/api/v1/teams/${teamId}/members`);
  }

  addTeamMember(teamId: number, data: Record<string, unknown>) {
    return this.request<unknown>('POST', `/api/v1/teams/${teamId}/members`, data);
  }

  updateTeamMember(teamId: number, agentId: number, data: Record<string, unknown>) {
    return this.request<unknown>('PATCH', `/api/v1/teams/${teamId}/members/${agentId}`, data);
  }

  removeTeamMember(teamId: number, agentId: number) {
    return this.request<unknown>('DELETE', `/api/v1/teams/${teamId}/members/${agentId}`);
  }

  listTeamTools(teamId: number) {
    return this.request<unknown[]>('GET', `/api/v1/teams/${teamId}/tools`);
  }

  assignToolToTeam(teamId: number, toolId: number, overrides?: Record<string, unknown>, enabled?: boolean) {
    return this.request<unknown>('POST', `/api/v1/teams/${teamId}/tools`, {
      tool_id: toolId,
      ...(overrides ? { overrides } : {}),
      ...(enabled !== undefined ? { enabled } : {}),
    });
  }

  removeToolFromTeam(teamId: number, toolId: number) {
    return this.request<unknown>('DELETE', `/api/v1/teams/${teamId}/tools/${toolId}`);
  }

  listTeamMcpServers(teamId: number) {
    return this.request<unknown[]>('GET', `/api/v1/teams/${teamId}/mcp-servers`);
  }

  assignMcpServerToTeam(teamId: number, mcpServerId: number, overrides?: Record<string, unknown>, enabled?: boolean) {
    return this.request<unknown>('POST', `/api/v1/teams/${teamId}/mcp-servers`, {
      mcp_server_id: mcpServerId,
      ...(overrides ? { overrides } : {}),
      ...(enabled !== undefined ? { enabled } : {}),
    });
  }

  removeMcpServerFromTeam(teamId: number, mcpServerId: number) {
    return this.request<unknown>('DELETE', `/api/v1/teams/${teamId}/mcp-servers/${mcpServerId}`);
  }

  listTeamRoutingRules(teamId: number) {
    return this.request<unknown[]>('GET', `/api/v1/teams/${teamId}/routing-rules`);
  }

  createTeamRoutingRule(teamId: number, data: Record<string, unknown>) {
    return this.request<unknown>('POST', `/api/v1/teams/${teamId}/routing-rules`, data);
  }

  deleteTeamRoutingRule(teamId: number, ruleId: number) {
    return this.request<unknown>('DELETE', `/api/v1/teams/${teamId}/routing-rules/${ruleId}`);
  }

  previewTeamContext(teamId: number, agentId: number) {
    return this.request<unknown>('GET', `/api/v1/teams/${teamId}/context-preview?agent_id=${agentId}`);
  }

  listAgentTeams(agentId: number) {
    return this.request<unknown[]>('GET', `/api/v1/agents/${agentId}/teams`);
  }

  getAgentEffectiveCapabilities(agentId: number) {
    return this.request<unknown>('GET', `/api/v1/agents/${agentId}/effective-capabilities`);
  }

  setWorkflowTeam(workflowId: number, teamId: number | null) {
    return this.request<unknown>('PUT', `/api/v1/workflows/${workflowId}/team`, { team_id: teamId });
  }

  applyWorkflowTeamRouting(workflowId: number, dryRun?: boolean) {
    const query = dryRun ? '?dry_run=1' : '';
    return this.request<unknown>('POST', `/api/v1/workflows/${workflowId}/team/apply-routing${query}`, {});
  }

  listMcpServers() {
    return this.request<unknown[]>('GET', '/api/v1/mcp-servers');
  }

  getMcpServer(id: number) {
    return this.request<unknown>('GET', `/api/v1/mcp-servers/${id}`);
  }

  createMcpServer(data: Record<string, unknown>) {
    return this.request<unknown>('POST', '/api/v1/mcp-servers', data);
  }

  updateMcpServer(id: number, data: Record<string, unknown>) {
    return this.request<unknown>('PUT', `/api/v1/mcp-servers/${id}`, data);
  }

  deleteMcpServer(id: number) {
    return this.request<unknown>('DELETE', `/api/v1/mcp-servers/${id}`);
  }

  listAgentMcpServers(agentId: number) {
    return this.request<unknown[]>('GET', `/api/v1/agents/${agentId}/mcp-servers`);
  }

  assignMcpServerToAgent(agentId: number, mcpServerId: number, overrides?: Record<string, unknown>, enabled?: boolean) {
    return this.request<unknown>('POST', `/api/v1/agents/${agentId}/mcp-servers`, {
      mcp_server_id: mcpServerId,
      ...(overrides ? { overrides } : {}),
      ...(enabled !== undefined ? { enabled } : {}),
    });
  }

  removeMcpServerFromAgent(agentId: number, mcpServerId: number) {
    return this.request<unknown>('DELETE', `/api/v1/agents/${agentId}/mcp-servers/${mcpServerId}`);
  }

  getAgentMcpCapabilityPolicy(agentId: number) {
    return this.request<unknown>('GET', `/api/v1/agents/${agentId}/mcp-permissions`);
  }

  createAgentMcpCapabilityPolicy(agentId: number, enabledCapabilities: string[],expectedRevision?:string) {
    return this.request<unknown>('POST', `/api/v1/agents/${agentId}/mcp-permissions`, {
      enabled_capabilities: enabledCapabilities,...(expectedRevision?{expected_revision:expectedRevision}:{}),
    });
  }

  updateAgentMcpCapabilityPolicy(agentId: number, enabledCapabilities: string[],expectedRevision?:string) {
    return this.request<unknown>('PUT', `/api/v1/agents/${agentId}/mcp-permissions`, {
      enabled_capabilities: enabledCapabilities,...(expectedRevision?{expected_revision:expectedRevision}:{}),
    });
  }

  deleteAgentMcpCapabilityPolicy(agentId: number) {
    return this.request<unknown>('DELETE', `/api/v1/agents/${agentId}/mcp-permissions`);
  }

  // ── Routing graph and traces ───────────────────────────────────────────────
  // The derived state machine and its analyses, so an agent reasons over the same
  // representation the canvas draws rather than re-deriving one from raw rows.

  getRoutingGraph(params: { tenant_id?: number; project_id?: number; workflow_id?: number; workflow_type?: string; task_type?: string | null } = {}) {
    return this.request<unknown>('GET', appendQuery('/api/v1/routing/graph', params));
  }

  traceRouting(params: { tenant_id?: number; project_id?: number; workflow_id?: number; workflow_type?: string; task_type?: string | null; from_status: string; outcome: string }) {
    return this.request<unknown>('GET', appendQuery('/api/v1/routing/trace', params));
  }

  traceTaskPath(taskId: number) {
    return this.request<unknown>('GET', `/api/v1/tasks/${taskId}/trace`);
  }

  previewRoutingChange(body: {
    tenant_id?: number;
    project_id?: number;
    workflow_type?: string;
    workflow_id?: number;
    operations: Array<{ entity: string; action: string; payload: Record<string, unknown> }>;
  }) {
    return this.request<unknown>('POST', '/api/v1/routing/preview', body);
  }

  getRoutingAudit(params: {
    tenant_id?: number;
    project_id?: number;
    workflow_id?: number;
    workflow_type?: string;
    entity_table?: string;
    limit?: number;
  } = {}) {
    return this.request<unknown>('GET', appendQuery('/api/v1/routing/audit', params));
  }

  listRoutingRules(params: { tenant_id?: number; project_id?: number; workflow_id?: number; workflow_type?: string; scope?: string; status?: string; task_type?: string | null } = {}) {
    return this.request<unknown>('GET', appendQuery('/api/v1/routing/rules', params));
  }

  listAssignmentRules(params: { tenant_id?: number; project_id?: number; workflow_id?: number; workflow_type?: string; scope?: string; status?: string; task_type?: string | null } = {}) {
    return this.request<unknown>('GET', appendQuery('/api/v1/routing/assignment-rules', params));
  }

  getRoutingRule(ruleId: number, params: { tenant_id?: number; project_id?: number; workflow_id?: number; workflow_type?: string; scope?: string; status?: string; task_type?: string | null } = {}) {
    return this.request<unknown>('GET', appendQuery(`/api/v1/routing/rules/${ruleId}`, params));
  }

  getAssignmentRule(ruleId: number, params: { tenant_id?: number; project_id?: number; workflow_id?: number; workflow_type?: string; scope?: string; status?: string; task_type?: string | null } = {}) {
    return this.request<unknown>('GET', appendQuery(`/api/v1/routing/assignment-rules/${ruleId}`, params));
  }

  createRoutingRule(data: Record<string, unknown>) {
    return this.request<unknown>('POST', appendQuery('/api/v1/routing/rules', tenantSelectorQuery(data)), omitTenantSelector(data));
  }

  createAssignmentRule(data: Record<string, unknown>) {
    return this.request<unknown>('POST', appendQuery('/api/v1/routing/assignment-rules', tenantSelectorQuery(data)), omitTenantSelector(data));
  }

  updateRoutingRule(ruleId: number, data: Record<string, unknown>) {
    return this.request<unknown>('PUT', appendQuery(`/api/v1/routing/rules/${ruleId}`, tenantSelectorQuery(data)), omitTenantSelector(data));
  }

  updateAssignmentRule(ruleId: number, data: Record<string, unknown>) {
    return this.request<unknown>('PUT', appendQuery(`/api/v1/routing/assignment-rules/${ruleId}`, tenantSelectorQuery(data)), omitTenantSelector(data));
  }

  deleteRoutingRule(ruleId: number, params: { tenant_id?: number; project_id?: number; workflow_id?: number; workflow_type?: string; scope?: string; status?: string; task_type?: string | null; dry_run?: boolean } = {}) {
    return this.request<unknown>('DELETE', appendQuery(`/api/v1/routing/rules/${ruleId}`, params));
  }

  deleteAssignmentRule(ruleId: number, params: { tenant_id?: number; project_id?: number; workflow_id?: number; workflow_type?: string; scope?: string; status?: string; task_type?: string | null; dry_run?: boolean } = {}) {
    return this.request<unknown>('DELETE', appendQuery(`/api/v1/routing/assignment-rules/${ruleId}`, params));
  }

  listWorkflowEventMappings(params: { tenant_id?: number; project_id?: number; source?: string; event_name?: string; task_type?: string } = {}) {
    return this.request<unknown>('GET', appendQuery('/api/v1/routing/workflow-event-mappings', params));
  }

  getWorkflowEventMapping(mappingId: number, params: { tenant_id?: number } = {}) {
    return this.request<unknown>('GET', appendQuery(`/api/v1/routing/workflow-event-mappings/${mappingId}`, params));
  }

  createWorkflowEventMapping(data: Record<string, unknown>) {
    return this.request<unknown>('POST', appendQuery('/api/v1/routing/workflow-event-mappings', tenantSelectorQuery(data)), omitTenantSelector(data));
  }

  updateWorkflowEventMapping(mappingId: number, data: Record<string, unknown>) {
    return this.request<unknown>('PUT', appendQuery(`/api/v1/routing/workflow-event-mappings/${mappingId}`, tenantSelectorQuery(data)), omitTenantSelector(data));
  }

  deleteWorkflowEventMapping(mappingId: number, params: { tenant_id?: number; dry_run?: boolean } = {}) {
    return this.request<unknown>('DELETE', appendQuery(`/api/v1/routing/workflow-event-mappings/${mappingId}`, params));
  }

  listExternalTaskEventReceipts(params: { task_id?: number; source?: string; event?: string; processing_state?: string; limit?: number; offset?: number } = {}) {
    return this.request<unknown>('GET', appendQuery('/api/v1/external/task-events/receipts', params));
  }

  getExternalTaskEventReceipt(receiptId: number) {
    return this.request<unknown>('GET', `/api/v1/external/task-events/receipts/${receiptId}`);
  }

  getAgentDispatchContract(params: { workflow_type?: string; workflow_type_key?: string } = {}) {
    return this.request<unknown>('GET', appendQuery('/api/v1/routing/agent-contract', params));
  }

  updateAgentDispatchContract(data: { workflow_type?: string; workflow_type_key?: string; content: string }) {
    return this.request<unknown>('PUT', '/api/v1/routing/agent-contract', data);
  }

  listRoutingTransitions(params: { tenant_id?: number; workflow_id?: number; project_id?: number; workflow_type?: string } = {}) {
    return this.request<unknown>('GET', appendQuery('/api/v1/routing/transitions', {
      ...(params.tenant_id !== undefined ? { tenant_id: params.tenant_id } : {}),
      workflow_id: params.workflow_id,
      project_id: params.project_id,
      workflow_type: params.workflow_type,
    }));
  }

  getRoutingTransition(transitionId: number, params: { tenant_id?: number; workflow_id?: number; project_id?: number; workflow_type?: string } = {}) {
    return this.request<unknown>('GET', appendQuery(`/api/v1/routing/transitions/${transitionId}`, {
      ...(params.tenant_id !== undefined ? { tenant_id: params.tenant_id } : {}),
      workflow_id: params.workflow_id,
      project_id: params.project_id,
      workflow_type: params.workflow_type,
    }));
  }

  createRoutingTransition(data: Record<string, unknown>) {
    return this.request<unknown>('POST', appendQuery('/api/v1/routing/transitions', tenantSelectorQuery(data)), omitTenantSelector(data));
  }

  updateRoutingTransition(transitionId: number, data: Record<string, unknown>) {
    return this.request<unknown>('PUT', appendQuery(`/api/v1/routing/transitions/${transitionId}`, tenantSelectorQuery(data)), omitTenantSelector(data));
  }

  deleteRoutingTransition(transitionId: number, data?: { tenant_id?: number; workflow_id?: number; project_id?: number; workflow_type?: string; dry_run?: boolean }) {
    return this.request<unknown>('DELETE', appendQuery(`/api/v1/routing/transitions/${transitionId}`, {
      ...(data?.tenant_id !== undefined ? { tenant_id: data.tenant_id } : {}),
      workflow_id: data?.workflow_id,
      project_id: data?.project_id,
      workflow_type: data?.workflow_type,
      dry_run: data?.dry_run,
    }));
  }

  listWorkflowTypes(params: { tenant_id?: number; project_id?: number } = {}) {
    return this.request<unknown[]>('GET', appendQuery('/api/v1/workflows/types/list', params));
  }

  getWorkflowType(key: string, params: { tenant_id?: number; project_id?: number } = {}) {
    return this.request<unknown>('GET', appendQuery(`/api/v1/workflows/types/${encodeURIComponent(key)}`, params));
  }

  createWorkflowType(data: Record<string, unknown>) {
    return this.request<unknown>('POST', '/api/v1/workflows/types', data);
  }

  updateWorkflowType(key: string, data: Record<string, unknown>) {
    return this.request<unknown>('PUT', `/api/v1/workflows/types/${encodeURIComponent(key)}`, data);
  }

  deleteWorkflowType(key: string, params: { tenant_id?: number; project_id?: number } = {}) {
    return this.request<unknown>('DELETE', appendQuery(`/api/v1/workflows/types/${encodeURIComponent(key)}`, params));
  }

  listWorkflowTypeTaskTypes(workflowTypeKey: string, params: { tenant_id?: number } = {}) {
    return this.request<unknown>('GET', appendQuery(`/api/v1/workflows/types/${encodeURIComponent(workflowTypeKey)}/task-types`, params));
  }

  updateWorkflowTypeTaskTypes(workflowTypeKey: string, taskTypes: string[]) {
    return this.request<unknown>('PUT', `/api/v1/workflows/types/${encodeURIComponent(workflowTypeKey)}/task-types`, { task_types: taskTypes });
  }

  listTaskFieldSchemas(workflowTypeKey: string, params: { tenant_id?: number } = {}) {
    return this.request<unknown>('GET', appendQuery(`/api/v1/workflows/types/${encodeURIComponent(workflowTypeKey)}/field-schemas`, params));
  }

  getTaskFieldSchema(workflowTypeKey: string, schemaId: number, params: { tenant_id?: number } = {}) {
    return this.request<unknown>('GET', appendQuery(`/api/v1/workflows/types/${encodeURIComponent(workflowTypeKey)}/field-schemas/${schemaId}`, params));
  }

  createTaskFieldSchema(workflowTypeKey: string, data: Record<string, unknown>) {
    return this.request<unknown>('POST', `/api/v1/workflows/types/${encodeURIComponent(workflowTypeKey)}/field-schemas`, data);
  }

  updateTaskFieldSchema(workflowTypeKey: string, schemaId: number, data: Record<string, unknown>) {
    return this.request<unknown>('PUT', `/api/v1/workflows/types/${encodeURIComponent(workflowTypeKey)}/field-schemas/${schemaId}`, data);
  }

  deleteTaskFieldSchema(workflowTypeKey: string, schemaId: number) {
    return this.request<unknown>('DELETE', `/api/v1/workflows/types/${encodeURIComponent(workflowTypeKey)}/field-schemas/${schemaId}`);
  }

  getWorkflowConfig(params: { tenant_id?: number; project_id?: number } = {}) {
    return this.request<unknown>('GET', appendQuery('/api/v1/workflows/config', params));
  }

  getWorkflowMetadata(params: { tenant_id?: number; workflow_id?: number; workflow_type?: string; task_type?: string } = {}) {
    return this.request<unknown>('GET', appendQuery('/api/v1/workflows/workflow-metadata', params));
  }

  listTransitionRequirementFields(params: { tenant_id?: number; workflow_id?: number; workflow_type?: string; task_type?: string } = {}) {
    return this.request<unknown>('GET', appendQuery('/api/v1/routing/transition-requirement-fields', params));
  }

  listWorkflowTypeStatuses(workflowTypeKey: string, params: { tenant_id?: number } = {}) {
    return this.request<unknown>('GET', appendQuery(`/api/v1/workflows/types/${encodeURIComponent(workflowTypeKey)}/statuses`, params));
  }

  getWorkflowTypeStatus(workflowTypeKey: string, statusKey: string, params: { tenant_id?: number } = {}) {
    return this.request<unknown>('GET', appendQuery(`/api/v1/workflows/types/${encodeURIComponent(workflowTypeKey)}/statuses/${encodeURIComponent(statusKey)}`, params));
  }

  createWorkflowTypeStatus(workflowTypeKey: string, data: Record<string, unknown>) {
    return this.request<unknown>('POST', `/api/v1/workflows/types/${encodeURIComponent(workflowTypeKey)}/statuses`, data);
  }

  updateWorkflowTypeStatus(workflowTypeKey: string, statusKey: string, data: Record<string, unknown>) {
    return this.request<unknown>('PUT', `/api/v1/workflows/types/${encodeURIComponent(workflowTypeKey)}/statuses/${encodeURIComponent(statusKey)}`, data);
  }

  deleteWorkflowTypeStatus(workflowTypeKey: string, statusKey: string) {
    return this.request<unknown>('DELETE', `/api/v1/workflows/types/${encodeURIComponent(workflowTypeKey)}/statuses/${encodeURIComponent(statusKey)}`);
  }

  listWorkflowTypeOutcomes(workflowTypeKey: string, params: { tenant_id?: number } = {}) {
    return this.request<unknown>('GET', appendQuery(`/api/v1/workflows/types/${encodeURIComponent(workflowTypeKey)}/outcomes`, params));
  }

  getWorkflowTypeOutcome(workflowTypeKey: string, outcomeId: number, params: { tenant_id?: number } = {}) {
    return this.request<unknown>('GET', appendQuery(`/api/v1/workflows/types/${encodeURIComponent(workflowTypeKey)}/outcomes/${outcomeId}`, params));
  }

  createWorkflowTypeOutcome(workflowTypeKey: string, data: Record<string, unknown>) {
    return this.request<unknown>('POST', `/api/v1/workflows/types/${encodeURIComponent(workflowTypeKey)}/outcomes`, data);
  }

  updateWorkflowTypeOutcome(workflowTypeKey: string, outcomeId: number, data: Record<string, unknown>) {
    return this.request<unknown>('PUT', `/api/v1/workflows/types/${encodeURIComponent(workflowTypeKey)}/outcomes/${outcomeId}`, data);
  }

  deleteWorkflowTypeOutcome(workflowTypeKey: string, outcomeId: number) {
    return this.request<unknown>('DELETE', `/api/v1/workflows/types/${encodeURIComponent(workflowTypeKey)}/outcomes/${outcomeId}`);
  }

  listWorkflowTypeRelationshipTypes(workflowTypeKey: string, params: { tenant_id?: number } = {}) {
    return this.request<unknown>('GET', appendQuery(`/api/v1/workflows/types/${encodeURIComponent(workflowTypeKey)}/relationship-types`, params));
  }

  getWorkflowTypeRelationshipType(workflowTypeKey: string, relationshipTypeId: number, params: { tenant_id?: number } = {}) {
    return this.request<unknown>('GET', appendQuery(`/api/v1/workflows/types/${encodeURIComponent(workflowTypeKey)}/relationship-types/${relationshipTypeId}`, params));
  }

  createWorkflowTypeRelationshipType(workflowTypeKey: string, data: Record<string, unknown>) {
    return this.request<unknown>('POST', `/api/v1/workflows/types/${encodeURIComponent(workflowTypeKey)}/relationship-types`, data);
  }

  updateWorkflowTypeRelationshipType(workflowTypeKey: string, relationshipTypeId: number, data: Record<string, unknown>) {
    return this.request<unknown>('PUT', `/api/v1/workflows/types/${encodeURIComponent(workflowTypeKey)}/relationship-types/${relationshipTypeId}`, data);
  }

  deleteWorkflowTypeRelationshipType(workflowTypeKey: string, relationshipTypeId: number) {
    return this.request<unknown>('DELETE', `/api/v1/workflows/types/${encodeURIComponent(workflowTypeKey)}/relationship-types/${relationshipTypeId}`);
  }

  listTransitionRequirements(params: { tenant_id?: number; task_id?: number; workflow_id?: number; project_id?: number; workflow_type?: string; task_type?: string; outcome?: string } = {}) {
    return this.request<unknown>('GET', appendQuery('/api/v1/routing/transition-requirements', params));
  }

  createTransitionRequirement(data: Record<string, unknown>) {
    return this.request<unknown>('POST', appendQuery('/api/v1/routing/transition-requirements', tenantSelectorQuery(data)), omitTenantSelector(data));
  }

  updateTransitionRequirement(requirementId: number, data: Record<string, unknown>) {
    return this.request<unknown>('PUT', appendQuery(`/api/v1/routing/transition-requirements/${requirementId}`, tenantSelectorQuery(data)), omitTenantSelector(data));
  }

  deleteTransitionRequirement(requirementId: number, params: { tenant_id?: number; workflow_id?: number; project_id?: number; workflow_type?: string; dry_run?: boolean } = {}) {
    return this.request<unknown>('DELETE', appendQuery(`/api/v1/routing/transition-requirements/${requirementId}`, params));
  }

  listModelRoutingRules(params?: { project_id?: number; workflow_id?: number; workflow_type?: string }) {
    const qs = new URLSearchParams();
    if (params?.project_id) qs.set('project_id', String(params.project_id));
    if (params?.workflow_id) qs.set('workflow_id', String(params.workflow_id));
    if (params?.workflow_type) qs.set('workflow_type', params.workflow_type);
    return this.request<unknown[]>('GET', `/api/v1/model-routing${qs.toString() ? `?${qs.toString()}` : ''}`);
  }

  listStoryPointRoutingRules() {
    return this.request<unknown[]>('GET', '/api/v1/story-point-routing');
  }

  getModelRoutingRule(id: number) {
    return this.request<unknown>('GET', `/api/v1/model-routing/${id}`);
  }

  getStoryPointRoutingRule(id: number) {
    return this.request<unknown>('GET', `/api/v1/story-point-routing/${id}`);
  }

  createModelRoutingRule(data: Record<string, unknown>) {
    return this.request<unknown>('POST', '/api/v1/model-routing', data);
  }

  createStoryPointRoutingRule(data: Record<string, unknown>) {
    return this.request<unknown>('POST', '/api/v1/story-point-routing', data);
  }

  updateModelRoutingRule(id: number, data: Record<string, unknown>) {
    return this.request<unknown>('PUT', `/api/v1/model-routing/${id}`, data);
  }

  updateStoryPointRoutingRule(id: number, data: Record<string, unknown>) {
    return this.request<unknown>('PUT', `/api/v1/story-point-routing/${id}`, data);
  }

  deleteModelRoutingRule(id: number) {
    return this.request<unknown>('DELETE', `/api/v1/model-routing/${id}`);
  }

  deleteStoryPointRoutingRule(id: number) {
    return this.request<unknown>('DELETE', `/api/v1/story-point-routing/${id}`);
  }
}
