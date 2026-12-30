import { tenantDelegableCapabilities } from '../domains/people/tenantOperator';
import { randomUUID } from 'node:crypto';
import { getAgentResolution } from '../domains/agents/resolution';
import { agentProjectsColumn, changeProjectMembership } from '../domains/agents/projectMemberships';
import { getAgentMcpRecovery, retryMcpRecovery } from '../lib/mcpRecovery';
import { describeToolAccess } from '../mcp/accessView';
import { Router, Request, Response } from 'express';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { getDb } from '../db/client';
import { generateClaudeMd, OPENCLAW_SKILLS_PATH } from '../services/dispatcher';
import { OPENCLAW_CONFIG_PATH, buildAgentHqWorkspacePath } from '../config';
import {
  normalizeRepoConfig,
  resolveRepoConfig,
  validateRepoConfig,
} from '../lib/repoConfig';
import {
  buildCanonicalAgentMainSessionKey,
  normalizeAgentRoleLabel,
  parseAgentSessionKey,
  resolveRuntimeAgentSlug,
  slugifySessionKeyPart,
} from '../lib/sessionKeys';
import { PathTraversalError, resolveWorkspaceProvider } from '../lib/workspaceProvider';
import { checkRuntimeConfigHostPaths, checkWorkspacePath, isDeletableOpenClawWorkspace } from '../lib/hostPathPolicy';
import { getAgentRoutingConfig, updateAgentRoutingConfig } from '../domains/routing/config';
import {
  defaultAgentModelForProvider,
  getConnectedProviderSlugs,
  resolveSchemaSafePreferredProvider,
  shouldSkipProviderValidationForRuntime,
  validateAgentProviderConnection,
  validateAgentProviderSelection,
} from '../domains/agents/providerSelection';
import {
  parseRuntimeConfigObject,
  validateAgentRuntimeConfig,
  type AgentRuntimeConfigPayload,
  type AgentRuntimeType,
} from '../domains/agents/runtimeConfig';
import { getSkillMaterializationAdapter } from '../runtimes/skillMaterialization';
import { cleanupOpenClawGlobalMcpForAgent, syncAssignedMcpForAgent } from '../runtimes/mcpMaterialization';
import { redactSensitiveRuntimeText } from '../runtimes/sensitiveText';
import { resolveRuntime, type RuntimeAuthProfileSyncResult } from '../runtimes';
import { isValidTaskType } from '../lib/taskTypes';
import { ensureOpenClawGatewayAvailable, requireOpenClawOutput, runOpenClawSync } from '../lib/openclawCli';
import { syncAvailableOAuthProfilesToAuthFile } from '../lib/openclawOAuthProfiles';
import {
  agentMcpPolicyRevision,
  getAgentMcpPermissionPolicy,
  getAgentMcpServerToolAllowlists,
  replaceAgentMcpPermissionPolicy,
  replaceAgentMcpServerToolAllowlist,
  resetAgentMcpPermissionPolicy,
} from '../lib/mcpApiAuth';
import { resolveTenantIdFromRequest } from '../lib/tenantContext';
import { tableExists as sharedTableExists, columnExists as sharedColumnExists, tableColumns as sharedTableColumns, indexExists as sharedIndexExists } from "../db/introspection";

import { requireNumericId } from '../lib/routeParams';
import { OperatorApproval } from '../domains/execution/operatorApproval';
import { ExecutionDenied, requirePublishedProfile } from '../domains/execution/authority';
import { DEFAULT_RUN_MAX_DURATION_SECONDS } from '../domains/runs/runLimits';

const router = Router();
// Rejects a non-numeric :id with a 404 before it reaches the database. Must be per-router:
// app.param() does not fire for a param declared on a mounted sub-router.
router.param('id', requireNumericId);
function validateExternalAgentFields(body: Record<string, unknown>, create: boolean): string | null {
  const allowed = ['name', 'role', 'project_id', 'enabled', 'oauth_selectable'];
  if (create) allowed.push('agent_kind');
  const unsupported = Object.keys(body).filter(key => !allowed.includes(key));
  if (unsupported.length) return `Unsupported external identity fields: ${unsupported.join(', ')}`;
  if (body.oauth_selectable !== undefined && typeof body.oauth_selectable !== 'boolean') return 'oauth_selectable must be boolean';
  if (body.name !== undefined && (typeof body.name !== 'string' || !body.name.trim())) return 'A name is required';
  if (body.role !== undefined && typeof body.role !== 'string') return 'role must be text';
  if (body.enabled !== undefined && ![true, false, 0, 1].includes(body.enabled as boolean)) return 'Invalid enabled state';
  return null;
}

const MAX_AGENT_MODEL_LENGTH = 200;

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function normalizeAgentModelInput(value: unknown, field = 'model'): { ok: true; value: string | null | undefined } | { ok: false; error: string } {
  if (value === undefined) return { ok: true, value: undefined };
  if (value === null) return { ok: true, value: null };
  if (typeof value !== 'string') return { ok: false, error: `${field} must be a string or null` };
  const model = value.trim();
  if (!model) return { ok: false, error: `${field} must not be empty` };
  if (model.length > MAX_AGENT_MODEL_LENGTH) {
    return { ok: false, error: `${field} must be ${MAX_AGENT_MODEL_LENGTH} characters or fewer` };
  }
  if (/[\u0000-\u001F\u007F]/.test(model)) {
    return { ok: false, error: `${field} must not contain control characters` };
  }
  return { ok: true, value: model };
}

function ensureOpenClawCodexRuntime(entry: Record<string, unknown>, model: string | null | undefined, provider: string | null | undefined): void {
  if (provider !== 'openai-codex' || !model) return;

  const models = isRecord(entry.models) ? entry.models : {};
  const modelConfig = isRecord(models[model]) ? models[model] as Record<string, unknown> : {};
  const agentRuntime = isRecord(modelConfig.agentRuntime) ? modelConfig.agentRuntime : {};
  modelConfig.agentRuntime = { ...agentRuntime, id: 'codex' };
  models[model] = modelConfig;
  entry.models = models;
}

type AgentReferenceCheck = {
  table: string;
  column: string;
  label: string;
  historical: boolean;
};

type AgentReferenceCount = AgentReferenceCheck & {
  count: number;
};

const AGENT_REFERENCE_CHECKS: AgentReferenceCheck[] = [
  { table: 'tasks', column: 'agent_id', label: 'assigned tasks', historical: true },
  { table: 'tasks', column: 'review_owner_agent_id', label: 'review owner tasks', historical: true },
  { table: 'job_instances', column: 'agent_id', label: 'job instances', historical: true },
  { table: 'sessions', column: 'agent_id', label: 'captured sessions', historical: true },
  { table: 'task_events', column: 'agent_id', label: 'task events', historical: true },
  { table: 'dispatch_log', column: 'agent_id', label: 'dispatch log entries', historical: true },
  { table: 'task_outcome_metrics', column: 'agent_id', label: 'task outcome metrics', historical: true },
  { table: 'logs', column: 'agent_id', label: 'logs', historical: true },
  { table: 'chat_messages', column: 'agent_id', label: 'chat messages', historical: true },
  { table: 'chat_attachments', column: 'agent_id', label: 'chat attachments', historical: true },
  { table: 'canonical_chat_sessions', column: 'agent_id', label: 'canonical chat sessions', historical: true },
  { table: 'security_events', column: 'agent_id', label: 'security events', historical: true },
  { table: 'workflow_task_routing_rules', column: 'agent_id', label: 'routing rules', historical: false },
  { table: 'agent_tool_assignments', column: 'agent_id', label: 'tool assignments', historical: false },
  { table: 'agent_mcp_assignments', column: 'agent_id', label: 'MCP assignments', historical: false },
];

function makeStableSkillId(name: string): number {
  let hash = 0;
  for (const ch of name) hash = ((hash * 31) + ch.charCodeAt(0)) | 0;
  return Math.abs(hash) || 1;
}

function resolveSkillNameInput(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

async function tableHasColumn(db: ReturnType<typeof getDb>, table: string, column: string): Promise<boolean> {
    return await sharedColumnExists(db, table, column);
}

function getStoredJobInstructions(agent: Record<string, unknown>): string {
  return (agent.job_instructions as string | null | undefined) ?? '';
}

function getRequestedJobInstructions(body: Record<string, unknown>): string | undefined {
  if (!Object.prototype.hasOwnProperty.call(body, 'job_instructions')) {
    return undefined;
  }
  const value = body.job_instructions;
  return typeof value === 'string' ? value : value == null ? '' : String(value);
}

function getLegacyJobInstructionsFieldError(body: Record<string, unknown>): string | null {
  if (Object.prototype.hasOwnProperty.call(body, 'pre_instructions')) {
    return 'pre_instructions has been renamed to job_instructions';
  }
  return null;
}

async function countAgentReferences(db: ReturnType<typeof getDb>, agentId: number): Promise<AgentReferenceCount[]> {
  const counts: AgentReferenceCount[] = [];
  for (const check of AGENT_REFERENCE_CHECKS) {
    if (!await tableHasColumn(db, check.table, check.column)) continue;
    const row = await db.get(`SELECT COUNT(*) AS n FROM ${check.table} WHERE ${check.column} = ?`, agentId) as { n: number };
    counts.push({ ...check, count: Number(row.n ?? 0) });
  }
  return counts;
}

function buildArchivedSessionKey(agentId: number, existingSessionKey: unknown): string {
  const existing = typeof existingSessionKey === 'string' && existingSessionKey.trim()
    ? existingSessionKey.trim()
    : `agent:${agentId}`;
  return existing.startsWith(`deleted:${agentId}:`) ? existing : `deleted:${agentId}:${existing}`;
}

async function archiveAgentForDeletion(db: ReturnType<typeof getDb>, agent: Record<string, unknown>, referenceCounts: AgentReferenceCount[]): Promise<void> {
  const agentId = Number(agent.id);
  const archivedSessionKey = buildArchivedSessionKey(agentId, agent.session_key);
  await db.withTransaction(async (db) => {
    if (await tableHasColumn(db, 'agent_tool_assignments', 'agent_id')) {
      await db.run('DELETE FROM agent_tool_assignments WHERE agent_id = ?', agentId);
    }
    if (await tableHasColumn(db, 'agent_mcp_assignments', 'agent_id')) {
      await db.run('DELETE FROM agent_mcp_assignments WHERE agent_id = ?', agentId);
    }
    if (await tableHasColumn(db, 'workflow_task_routing_rules', 'agent_id')) {
      await db.run('DELETE FROM workflow_task_routing_rules WHERE agent_id = ?', agentId);
    }
    await db.run(`
      UPDATE agents
      SET enabled = 0,
          status = 'idle',
          openclaw_agent_id = NULL,
          session_key = ?,
          deleted_at = COALESCE(deleted_at, to_char(now() AT TIME ZONE 'utc', 'YYYY-MM-DD HH24:MI:SS'))
      WHERE id = ?
    `, archivedSessionKey, agentId);
  });

  const historicalSummary = referenceCounts
    .filter((entry) => entry.historical && entry.count > 0)
    .map((entry) => `${entry.label}: ${entry.count}`)
    .join(', ');
  console.log(`[agents] Archived agent #${agentId} instead of hard delete; preserved historical references${historicalSummary ? ` (${historicalSummary})` : ''}`);
}

async function cleanupAgentGlobalMcpBeforeDeletion(db: ReturnType<typeof getDb>, agentId: number): Promise<void> {
  const result = await cleanupOpenClawGlobalMcpForAgent({ db, agentId });
  if (!result.ok) {
    throw new Error(result.error ?? `OpenClaw MCP global cleanup failed for agent #${agentId}`);
  }
  if (result.path) {
    console.log(`[agents] Cleaned Agent HQ-managed OpenClaw MCP entries for deleted agent #${agentId} in ${result.path}`);
  }
}

export interface AgentDeletionResult {
  /** True when historical records kept the agent row, so it was soft-deleted instead. */
  archived: boolean;
  dependency_counts: AgentReferenceCount[];
}

/**
 * Deletes an idle agent and everything Agent HQ provisioned for it: its OpenClaw MCP entries,
 * its OpenClaw agent and its workspace. An agent that historical tasks, runs, chat or audit rows
 * still reference is soft-deleted instead of hard-deleted. Callers check that the agent is idle.
 */
export async function deleteAgentWithCleanup(db: ReturnType<typeof getDb>, agent: Record<string, unknown>): Promise<AgentDeletionResult> {
  const id = Number(agent.id);
  if (agent.agent_kind !== 'external' && agent.agent_kind !== 'integration') await cleanupAgentGlobalMcpBeforeDeletion(db, id);

  // OpenClaw native cleanup (if provisioned)
  if (agent.agent_kind !== 'external' && agent.agent_kind !== 'integration' && agent.openclaw_agent_id) {
    const result = runOpenClawSync(
      ['agents', 'delete', '--force', agent.openclaw_agent_id as string],
      { stdio: 'pipe' },
    );
    if (result.status !== 0) {
      console.warn(`[agents] openclaw agents delete ${agent.openclaw_agent_id}: ${(result.stderr ?? '').toString().trim()}`);
    } else {
      console.log(`[agents] Deleted OpenClaw agent: ${agent.openclaw_agent_id}`);
    }
  }

  // Workspace cleanup — only delete a real ~/.openclaw/workspace-* directory
  const workspacePath = agent.workspace_path as string;
  if (agent.agent_kind !== 'external' && agent.agent_kind !== 'integration' && workspacePath && isDeletableOpenClawWorkspace(workspacePath) && fs.existsSync(workspacePath)) {
    fs.rmSync(workspacePath, { recursive: true, force: true });
    console.log(`[agents] Removed workspace: ${workspacePath}`);
  }

  const referenceCounts = await countAgentReferences(db, id);
  const nonZeroReferences = referenceCounts.filter((entry) => entry.count > 0);
  if (nonZeroReferences.some((entry) => entry.historical)) {
    await archiveAgentForDeletion(db, agent, referenceCounts);
    return { archived: true, dependency_counts: nonZeroReferences };
  }

  await db.run('DELETE FROM agents WHERE id = ?', id);
  return { archived: false, dependency_counts: nonZeroReferences };
}

async function getProjectName(projectId: number | null | undefined): Promise<string | null> {
  if (!projectId) return null;
  const db = getDb();
  if (!await tableHasColumn(db, 'projects', 'name')) return null;
  const row = await db.get('SELECT name FROM projects WHERE id = ?', projectId) as { name: string | null } | undefined;
  return row?.name?.trim() || null;
}

const AGENT_REPO_FIELDS = ['repo_path', 'repo_url', 'repo_access_mode'] as const;

function rejectAgentRepoPayload(body: Record<string, unknown>): { ok: true } | { ok: false; status: number; error: string; code: string; rejected_fields: string[] } {
  const rejectedFields = AGENT_REPO_FIELDS.filter((field) => Object.prototype.hasOwnProperty.call(body, field));
  if (rejectedFields.length === 0) return { ok: true };

  return {
    ok: false,
    status: 400,
    error: 'Repository configuration is workflow-owned. Agent create/update flows no longer accept repo_path, repo_url, or repo_access_mode. Update the workflow instead.',
    code: 'agent_repo_fields_not_supported',
    rejected_fields: rejectedFields,
  };
}

async function selectAgentWithProject(db: ReturnType<typeof getDb>, id: number | string, includeDeleted = false): Promise<Record<string, unknown> | undefined> {
  const hasProjectsTable = await tableHasColumn(db, 'projects', 'id');
  // Array.prototype.every is SYNCHRONOUS: an async callback returns a Promise, which is
  // always truthy, so `.every(async ...)` unconditionally returns true and the check never
  // runs. Resolve first, then reduce.
  const hasProjectRepoColumns = (await Promise.all(
    ['repo_path', 'repo_url', 'repo_access_mode'].map((column) => tableHasColumn(db, 'projects', column)),
  )).every(Boolean);
  const hasDeletedAt = await tableHasColumn(db, 'agents', 'deleted_at');
  return await db.get(`
    SELECT a.*, ${agentProjectsColumn},
      ARRAY(SELECT DISTINCT c.client_name FROM mcp_oauth_grants g JOIN mcp_oauth_clients c ON c.client_id = g.client_id
        WHERE g.agent_id = a.id AND g.revoked_at IS NULL AND g.superseded_at IS NULL AND c.disabled_at IS NULL ORDER BY c.client_name) AS connected_clients,
      (SELECT MAX(k.last_used_at) FROM mcp_api_keys k WHERE k.agent_id = a.id) AS last_authenticated_at,
      EXISTS (SELECT 1 FROM mcp_api_keys k WHERE k.agent_id = a.id AND k.oauth_grant_id IS NULL
        AND k.enabled = 1 AND k.revoked_at IS NULL AND (k.expires_at IS NULL OR k.expires_at::timestamptz > now())) AS has_active_api_key,
      ${hasProjectsTable ? 'p.name AS project_name,' : 'NULL AS project_name,'}
      ${hasProjectRepoColumns ? 'p.repo_path AS project_repo_path, p.repo_url AS project_repo_url, p.repo_access_mode AS project_repo_access_mode' : 'NULL AS project_repo_path, NULL AS project_repo_url, NULL AS project_repo_access_mode'}
    FROM agents a
    ${hasProjectsTable ? 'LEFT JOIN projects p ON p.id = a.project_id' : ''}
    WHERE a.id = ?
      ${hasDeletedAt ? 'AND (? = 1 OR a.deleted_at IS NULL)' : ''}
  `, ...(hasDeletedAt ? [id, includeDeleted ? 1 : 0] : [id])) as Record<string, unknown> | undefined;
}

async function selectAgentWithProjectForTenant(db: ReturnType<typeof getDb>, id: number | string, tenantId: number, includeDeleted = false): Promise<Record<string, unknown> | undefined> {
  const agent = await selectAgentWithProject(db, id, includeDeleted);
  if (!agent) return undefined;
  return Number(agent.tenant_id) === tenantId ? agent : undefined;
}

async function requireAgentVisibleForTenant(db: ReturnType<typeof getDb>, agentId: number | string, tenantId: number): Promise<boolean> {
  return Boolean(await db.get(`SELECT id FROM agents WHERE id = ? AND tenant_id = ?`, agentId, tenantId));
}

async function buildDefaultAgentSessionKey(params: {
  name: string;
  role?: string | null;
  projectId?: number | null;
  systemRole?: string | null;
}): Promise<string> {
  const projectName = await getProjectName(params.projectId ?? null);
  const db = getDb();
  let candidate = buildCanonicalAgentMainSessionKey({
    projectName,
    projectSlug: slugifySessionKeyPart(projectName, 'unassigned'),
    agentName: params.name,
    role: params.role ?? null,
  });

  if (!await db.get('SELECT id FROM agents WHERE session_key = ? LIMIT 1', candidate)) {
    return candidate;
  }

  const baseAgentSlug = slugifySessionKeyPart(params.name, 'agent');
  for (let suffix = 2; suffix < 1000; suffix += 1) {
    candidate = buildCanonicalAgentMainSessionKey({
      projectName,
      projectSlug: slugifySessionKeyPart(projectName, 'unassigned'),
      agentNameSlug: `${baseAgentSlug}-${suffix}`,
      role: params.role ?? null,
    });
    if (!await db.get('SELECT id FROM agents WHERE session_key = ? LIMIT 1', candidate)) {
      return candidate;
    }
  }

  return candidate;
}

type ProvisionPhaseStatus = 'created' | 'updated' | 'reused' | 'skipped' | 'synced' | 'verified' | 'failed';

interface ProvisionPhaseReport {
  ok: boolean;
  status: ProvisionPhaseStatus;
  details?: Record<string, unknown>;
  warnings?: string[];
  error?: string;
}

interface ProvisionFullRequest {
  name: string;
  role?: string | null;
  session_key?: string;
  workspace_path?: string;
  repo_path?: string | null;
  repo_url?: string | null;
  repo_access_mode?: 'worktree' | 'clone' | null;
  status?: string;
  runtime_type?: string;
  runtime_config?: AgentRuntimeConfigPayload;
  project_id?: number | null;
  preferred_provider?: string | null;
  provider_connection_id?: number | null;
  model?: string | null;
  system_role?: string | null;
  hooks_url?: string | null;
  hooks_auth_header?: string | null;
  os_user?: string | null;
  enabled?: number | boolean;
  github_identity_id?: number | null;
  /** Legacy compatibility column; no longer active agent configuration. */
  job_title?: string;
  job_instructions?: string | null;
  skill_names?: string[];
  timeout_seconds?: number | null;
  startup_grace_seconds?: number | null;
  heartbeat_stale_seconds?: number | null;
  stall_threshold_min?: number;
  max_retries?: number;
  sort_rules?: string[];
  openclaw_agent_id?: string;
  routing_rules?: Array<{
    workflow_id?: number | null;
    task_type: string;
    status: string;
    priority?: number;
  }>;
  tool_ids?: number[];
  mcp_server_ids?: number[];
  restart_gateway?: boolean;
}

interface AgentInsertParams {
  tenantId: number | null;
  name: string;
  role: string;
  sessionKey: string;
  workspacePath: string;
  repoPath: string | null;
  repoUrl: string | null;
  repoAccessMode: 'worktree' | 'clone' | null;
  status: string;
  openclawAgentId: string | null;
  runtimeType: string;
  runtimeConfig: AgentRuntimeConfigPayload;
  projectId: number | null;
  preferredProvider: string;
  providerConnectionId: number | null;
  model: string | null;
  systemRole: string | null;
  hooksUrl: string | null;
  hooksAuthHeader: string | null;
  osUser: string | null;
  enabled: number;
  githubIdentityId: number | null;
  /** Legacy compatibility column; new agent configuration stores this blank. */
  jobTitle: string;
  jobInstructions: string;
  skillNames: string[];
  timeoutSeconds: number;
  startupGraceSeconds: number | null;
  heartbeatStaleSeconds: number | null;
  stallThresholdMin: number;
  maxRetries: number;
  sortRules: string[];
}

interface WorkspaceScaffoldResult {
  workspacePath: string;
  memoryDir: string;
  docsWritten: string[];
}

interface OpenClawRegistrationResult {
  slug: string;
  workspacePath: string;
  agentDirPath: string;
  added: boolean;
  updated: boolean;
  gatewayRestarted: boolean;
  authProvidersSynced: string[];
}

function normalizeJsonArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

async function syncStoredProviderAuthProfiles(agentDirPath: string): Promise<string[]> {
  return await syncAvailableOAuthProfilesToAuthFile(agentDirPath);
}

/**
 * Runtimes that spawn a local process and therefore need a cwd. `webhook` is
 * excluded: it calls out to a remote endpoint and never chdirs.
 */
const RUNTIMES_WITH_DEFAULT_WORKSPACE = new Set(['openclaw', 'claude-code', 'codex', 'hermes']);

function buildDefaultWorkspacePath(slug: string): string {
  return buildAgentHqWorkspacePath(slug);
}

/**
 * OpenClaw's per-agent CONFIG dir (auth profiles, agent registration) — distinct
 * from the workspace and genuinely owned by OpenClaw, so it stays under ~/.openclaw.
 */
function buildDefaultAgentDirPath(slug: string): string {
  return path.join(os.homedir(), '.openclaw', 'agents', slug, 'agent');
}

function buildProvisionedDocTemplates(params: {
  name: string;
  role: string;
  projectName: string | null;
  sessionKey: string;
  runtimeSlug: string;
}): Record<string, string> {
  const projectLine = params.projectName ? `- **Project:** ${params.projectName}` : '- **Project:** Unassigned';
  return {
    'SOUL.md': `# SOUL.md — ${params.name}\n\nYou are ${params.name}${params.role ? `, ${params.role}` : ''}.\n\n## Core Principles\n- Be direct and useful.\n- Push back on weak assumptions.\n- Prefer concrete evidence over vague confidence.\n- Leave the workspace cleaner than you found it.\n`,
    'IDENTITY.md': `# IDENTITY.md — ${params.name}\n\n- **Name:** ${params.name}\n- **Role:** ${params.role || 'Agent'}\n${projectLine}\n- **Session Key:** ${params.sessionKey}\n- **Runtime Slug:** ${params.runtimeSlug}\n`,
    'USER.md': '# USER.md\n\nDocument the human/operator context this agent should learn over time.\n',
    'MEMORY.md': `# MEMORY.md — ${params.name}\n\nPersistent notes and durable context for future sessions.\n`,
    'TOOLS.md': `# TOOLS.md — ${params.name}\n\nEnvironment notes, operational shortcuts, and workspace-specific constraints.\n`,
    'HEARTBEAT.md': `# HEARTBEAT.md — ${params.name}\n\nWeekly reflection, execution notes, and operating cadence live here.\n`,
    'LESSONS.md': `# LESSONS.md — ${params.name}\n\nCapture failures, recoveries, and durable lessons worth reusing.\n`,
  };
}

function ensureWorkspaceScaffold(params: {
  name: string;
  role: string;
  projectName: string | null;
  sessionKey: string;
  runtimeSlug: string;
  workspacePath: string;
}): WorkspaceScaffoldResult {
  fs.mkdirSync(params.workspacePath, { recursive: true });
  const memoryDir = path.join(params.workspacePath, 'memory');
  fs.mkdirSync(memoryDir, { recursive: true });

  const docs = buildProvisionedDocTemplates(params);
  const docsWritten: string[] = [];
  for (const [filename, content] of Object.entries(docs)) {
    const target = path.join(params.workspacePath, filename);
    if (!fs.existsSync(target)) {
      fs.writeFileSync(target, content, 'utf-8');
      docsWritten.push(filename);
    }
  }

  const canonicalAgentsPath = path.join(os.homedir(), '.openclaw', 'workspace', 'AGENTS.md');
  const agentsTarget = path.join(params.workspacePath, 'AGENTS.md');
  if (!fs.existsSync(agentsTarget)) {
    if (fs.existsSync(canonicalAgentsPath)) {
      fs.copyFileSync(canonicalAgentsPath, agentsTarget);
    } else {
      fs.writeFileSync(agentsTarget, `# AGENTS.md — ${params.name}\n\n1. Read SOUL.md\n2. Read IDENTITY.md\n3. Check MEMORY.md and LESSONS.md\n4. Execute the current assignment\n`, 'utf-8');
    }
    docsWritten.push('AGENTS.md');
  }

  return {
    workspacePath: params.workspacePath,
    memoryDir,
    docsWritten,
  };
}

function readOpenclawJsonOrDefault(): Record<string, unknown> {
  if (!fs.existsSync(resolveOpenClawJsonPath())) {
    return { agents: { list: [] } };
  }
  return readOpenclawJson();
}

async function ensureOpenClawRegistration(params: {
  slug: string;
  workspacePath: string;
  model: string | null;
  restartGateway: boolean;
}): Promise<OpenClawRegistrationResult> {
  const config = readOpenclawJsonOrDefault();
  const agentsConfig = (config.agents as Record<string, unknown> | undefined) ?? {};
  const list = (agentsConfig.list as Array<Record<string, unknown>> | undefined) ?? [];
  const agentDirPath = buildDefaultAgentDirPath(params.slug);
  fs.mkdirSync(agentDirPath, { recursive: true });
  const authProvidersSynced = await syncStoredProviderAuthProfiles(agentDirPath);

  let added = false;
  let updated = false;
  const existing = list.find((entry) => entry.id === params.slug);
  if (existing) {
    existing.name = params.slug;
    existing.workspace = params.workspacePath;
    existing.agentDir = agentDirPath;
    if (params.model) existing.model = { primary: params.model };
    updated = true;
  } else {
    list.push({
      id: params.slug,
      name: params.slug,
      workspace: params.workspacePath,
      agentDir: agentDirPath,
      ...(params.model ? { model: { primary: params.model } } : {}),
    });
    added = true;
  }
  agentsConfig.list = list;
  config.agents = agentsConfig;
  writeOpenclawJson(config);

  let gatewayRestarted = false;
  if (params.restartGateway) {
    const gateway = ensureOpenClawGatewayAvailable();
    if (!gateway.ok) {
      throw new Error(gateway.message);
    }
    gatewayRestarted = true;
  }

  return {
    slug: params.slug,
    workspacePath: params.workspacePath,
    agentDirPath,
    added,
    updated,
    gatewayRestarted,
    authProvidersSynced,
  };
}

async function insertProvisionedAgent(db: ReturnType<typeof getDb>, params: AgentInsertParams): Promise<number> {
  const columns = [
    'tenant_id',
    'name', 'role', 'session_key', 'workspace_path', 'repo_path', 'repo_url', 'repo_access_mode', 'status', 'openclaw_agent_id',
    'runtime_type', 'runtime_config', 'project_id', 'preferred_provider', 'model', 'system_role', 'provider_connection_id',
    'hooks_url', 'hooks_auth_header', 'os_user', 'enabled', 'github_identity_id', 'job_title',
    'job_instructions', 'skill_names', 'timeout_seconds', 'startup_grace_seconds', 'heartbeat_stale_seconds',
    'stall_threshold_min', 'max_retries', 'sort_rules',
  ];

  const values: unknown[] = [
    params.tenantId,
    params.name,
    params.role,
    params.sessionKey,
    params.workspacePath,
    params.repoPath,
    params.repoUrl ?? null,
    params.repoAccessMode ?? (params.repoPath ? 'worktree' : null),
    params.status,
    params.openclawAgentId,
    params.runtimeType,
    params.runtimeConfig ? JSON.stringify(params.runtimeConfig) : null,
    params.projectId,
    params.preferredProvider,
    params.model,
    params.systemRole,
    params.providerConnectionId,
    params.hooksUrl,
    params.hooksAuthHeader,
    params.osUser,
    params.enabled,
    params.githubIdentityId,
    params.jobTitle,
    params.jobInstructions,
  ];
  values.push(
    JSON.stringify(params.skillNames),
    params.timeoutSeconds,
    params.startupGraceSeconds,
    params.heartbeatStaleSeconds,
    params.stallThresholdMin,
    params.maxRetries,
    JSON.stringify(params.sortRules),
  );

  if (!await tableHasColumn(db, 'agents', 'provider_connection_id')) {
    const index = columns.indexOf('provider_connection_id');
    if (index >= 0) {
      columns.splice(index, 1);
      values.splice(index, 1);
    }
  }

  const placeholders = columns.map(() => '?').join(', ');
  const result = await db.run(`INSERT INTO agents (${columns.join(', ')}) VALUES (${placeholders})`, ...values);
  return Number(result.lastInsertId);
}

function validateRoutingRules(routingRules: ProvisionFullRequest['routing_rules']): string[] {
  const errors: string[] = [];
  for (const rule of routingRules ?? []) {
    if (!rule.task_type || !rule.status) {
      errors.push('Each routing rule requires task_type and status');
      continue;
    }
    if (rule.workflow_id !== undefined && rule.workflow_id !== null && (!Number.isInteger(rule.workflow_id) || rule.workflow_id <= 0)) {
      errors.push(`Invalid workflow_id "${String(rule.workflow_id)}"`);
    }
    if (!isValidTaskType(rule.task_type)) {
      errors.push(`Invalid task_type "${rule.task_type}"`);
    }
  }
  return errors;
}

// GET /api/v1/agents
// Supports optional ?project_id=N filter.
// Each agent carries its home project (agents.project_id, with project_name) and
// project_ids, every project it belongs to (agent_project_memberships).
// ?project_id lists the agents that are members of that project.
router.get('/', async (req: Request, res: Response) => {
  try {
    const db = getDb();
    const tenantId = await resolveTenantIdFromRequest(db, req);
    const projectId = req.query.project_id !== undefined ? Number(req.query.project_id) : null;
    const includeDeleted = req.query.include_deleted === '1' || req.query.include_deleted === 'true';

    const hasProjectsTable = await tableHasColumn(db, 'projects', 'id');
    // See the note in selectAgentWithProject: `.every(async ...)` is always true.
    const hasProjectRepoColumns = (await Promise.all(
      ['repo_path', 'repo_url', 'repo_access_mode'].map((column) => tableHasColumn(db, 'projects', column)),
    )).every(Boolean);
    const hasDeletedAt = await tableHasColumn(db, 'agents', 'deleted_at');

    // Task #594: agents table is the canonical entity.
    const baseQuery = `
      SELECT a.*, ${agentProjectsColumn},
        ${hasProjectsTable ? 'p.name                     AS project_name,' : 'NULL                       AS project_name,'}
        ${hasProjectRepoColumns ? 'p.repo_path                AS project_repo_path,\n        p.repo_url                 AS project_repo_url,\n        p.repo_access_mode         AS project_repo_access_mode' : 'NULL                        AS project_repo_path,\n        NULL                        AS project_repo_url,\n        NULL                        AS project_repo_access_mode'}
      FROM agents a
      ${hasProjectsTable ? 'LEFT JOIN projects p ON p.id = a.project_id' : ''}
    `;

    const visibleFilter = "a.agent_kind <> 'integration'" + (hasDeletedAt && !includeDeleted ? ' AND a.deleted_at IS NULL' : '');

    let agents: unknown[];
    if (projectId !== null) {
      const whereClause = [hasProjectsTable ? 'EXISTS (SELECT 1 FROM agent_project_memberships m WHERE m.agent_id = a.id AND m.project_id = ?)' : '1 = 0', visibleFilter, 'a.tenant_id = ?'].filter(Boolean).join(' AND ');
      agents = await db.all(`${baseQuery} WHERE ${whereClause} ORDER BY a.created_at ASC`, projectId, tenantId);
    } else {
      // Agents of archived projects leave the all-projects list.
      const archivedFilter = hasProjectsTable && req.query.include_archived !== 'true'
        ? `(a.project_id IS NULL OR EXISTS (SELECT 1 FROM agent_project_memberships m JOIN projects ap ON ap.id = m.project_id WHERE m.agent_id = a.id AND ap.archived_at IS NULL))`
        : '';
      const whereClause = [visibleFilter, archivedFilter, 'a.tenant_id = ?'].filter(Boolean).join(' AND ');
      agents = await db.all(`${baseQuery} WHERE ${whereClause} ORDER BY a.created_at ASC`, tenantId);
    }

    const recoveries = await db.all<{ agent_id: number }>(`SELECT r.* FROM agent_mcp_recovery r
      JOIN agents a ON a.id = r.agent_id WHERE a.tenant_id = ? AND r.resolved_at IS NULL ORDER BY r.started_at DESC`, tenantId);
    const recoveryByAgent = new Map(recoveries.map(r => [r.agent_id, r]));
    res.json(parseAgents(agents).map(agent => ({ ...agent, runtime_recovery: recoveryByAgent.get(Number(agent.id)) ?? null })));
  } catch (err) {
    res.status(500).json({ error: String(err) });
  }
});

// GET /api/v1/agents/local-mlx/status — MUST be before /:id wildcard
// Proxies a health check to the local MLX server so the browser avoids CORS issues.
router.get('/local-mlx/status', async (_req: Request, res: Response) => {
  res.set('Cache-Control', 'no-store');
  try {
    const result = await new Promise<{ online: boolean; model?: string }>((resolve) => {
      const options = { hostname: '127.0.0.1', port: 8090, path: '/v1/models', method: 'GET', timeout: 8000 };
      const http = require('http');
      const request = http.request(options, (r: any) => {
        let body = '';
        r.on('data', (chunk: Buffer) => { body += chunk.toString(); });
        r.on('end', () => {
          try {
            const json = JSON.parse(body);
            resolve({ online: true, model: json?.data?.[0]?.id ?? null });
          } catch {
            resolve({ online: r.statusCode === 200 });
          }
        });
      });
      request.on('error', () => resolve({ online: false }));
      request.on('timeout', () => { request.destroy(); resolve({ online: false }); });
      request.end();
    });
    res.json(result);
  } catch {
    res.json({ online: false });
  }
});

// POST /api/v1/agents/provision-full
// Atomic end-to-end OpenClaw agent provisioning with structured phase reporting.
router.post('/provision-full', async (req: Request, res: Response) => {
  const db = getDb();
  const body = req.body as ProvisionFullRequest;
  const report: Record<string, ProvisionPhaseReport> = {};

  try {
    if (!body.name?.trim()) {
      return res.status(400).json({
        ok: false,
        report: {
          validation: { ok: false, status: 'failed', error: 'name is required' },
        },
      });
    }

    if (req.body.agent_kind === 'external') return res.status(400).json({ error: 'Create external identities through the agent directory' });
    const runtimeType = body.runtime_type ?? 'openclaw';
    if (runtimeType !== 'openclaw' && runtimeType !== 'hermes') {
      return res.status(400).json({
        ok: false,
        report: {
          validation: { ok: false, status: 'failed', error: 'provision-full currently supports runtime_type=openclaw or hermes' },
        },
      });
    }

    const runtimeConfigValidationError = validateAgentRuntimeConfig(runtimeType, body.runtime_config ?? null)
      ?? checkRuntimeConfigHostPaths(runtimeType, body.runtime_config ?? null);
    if (runtimeConfigValidationError) {
      return res.status(400).json({
        ok: false,
        report: {
          validation: { ok: false, status: 'failed', error: runtimeConfigValidationError },
        },
      });
    }

    const routingErrors = validateRoutingRules(body.routing_rules);
    if (routingErrors.length > 0) {
      return res.status(400).json({
        ok: false,
        report: {
          validation: { ok: false, status: 'failed', error: routingErrors.join('; ') },
        },
      });
    }

    const tenantId = await resolveTenantIdFromRequest(db, req);
    const projectId = body.project_id ?? null;
    const projectName = await getProjectName(projectId);
    const projectTenant = projectId == null ? null : await db.get(`SELECT id FROM projects WHERE id = ? AND tenant_id = ?`, projectId, tenantId);
    if (projectId && (!projectName || !projectTenant)) {
      return res.status(404).json({
        ok: false,
        report: {
          validation: { ok: false, status: 'failed', error: `project_id ${projectId} not found` },
        },
      });
    }

    // system_role belongs to starter provisioning; the REST API never sets one.
    const resolvedSystemRole = null;
    const resolvedRole = normalizeAgentRoleLabel(body.role ?? '', 'Agent');
    const runtimeSlug = body.openclaw_agent_id?.trim() || toSlug(body.name);
    const openclawAgentId = runtimeType === 'openclaw' ? runtimeSlug : null;
    const sessionKey = body.session_key || await buildDefaultAgentSessionKey({
          name: body.name,
          role: resolvedRole,
          projectId,
          systemRole: resolvedSystemRole,
        });
    const requestedWorkspace = body.workspace_path ? checkWorkspacePath(body.workspace_path) : null;
    if (requestedWorkspace && !requestedWorkspace.ok) {
      return res.status(400).json({
        ok: false,
        report: {
          validation: { ok: false, status: 'failed', error: requestedWorkspace.error },
        },
      });
    }
    const workspacePath = requestedWorkspace?.path || buildDefaultWorkspacePath(runtimeSlug);
    const repoPayloadCheck = rejectAgentRepoPayload(body as unknown as Record<string, unknown>);
    if (!repoPayloadCheck.ok) {
      return res.status(repoPayloadCheck.status).json({
        ok: false,
        code: repoPayloadCheck.code,
        rejected_fields: repoPayloadCheck.rejected_fields,
        report: {
          validation: { ok: false, status: 'failed', error: repoPayloadCheck.error },
        },
      });
    }
    const connectedProviders = await getConnectedProviderSlugs(tenantId);
    const modelInput = normalizeAgentModelInput(body.model);
    if (!modelInput.ok) {
      return res.status(400).json({
        ok: false,
        report: {
          validation: { ok: false, status: 'failed', error: modelInput.error },
        },
      });
    }
    const preferredProvider = runtimeType === 'hermes'
      ? (body.preferred_provider ?? resolveSchemaSafePreferredProvider(connectedProviders))
      : (body.preferred_provider ?? (connectedProviders.includes('openai') ? 'openai' : connectedProviders[0] ?? 'openai'));
    const resolvedModel = runtimeType === 'hermes'
      ? (modelInput.value ?? null)
      : (modelInput.value ?? defaultAgentModelForProvider(preferredProvider));
    if (!shouldSkipProviderValidationForRuntime(runtimeType, body.preferred_provider)) {
      const providerValidationError = await validateAgentProviderSelection(tenantId, preferredProvider, resolvedModel);
      if (providerValidationError) {
        return res.status(400).json({
          ok: false,
          report: {
            validation: { ok: false, status: 'failed', error: providerValidationError },
          },
        });
      }
    }
    const connectionValidationError = await validateAgentProviderConnection(
          tenantId,
          runtimeType,
          preferredProvider,
          body.provider_connection_id,
        );
    if (connectionValidationError) {
      return res.status(400).json({
        ok: false,
        report: { validation: { ok: false, status: 'failed', error: connectionValidationError } },
      });
    }

    const duplicateName = await db.get('SELECT id FROM agents WHERE lower(name) = lower(?) AND deleted_at IS NULL LIMIT 1', body.name) as { id: number } | undefined;
    if (duplicateName) {
      return res.status(409).json({
        ok: false,
        report: {
          validation: { ok: false, status: 'failed', error: `agent name "${body.name}" already exists` },
        },
      });
    }

    if (openclawAgentId) {
      const duplicateSlug = await db.get('SELECT id FROM agents WHERE openclaw_agent_id = ? AND deleted_at IS NULL LIMIT 1', openclawAgentId) as { id: number } | undefined;
      if (duplicateSlug) {
        return res.status(409).json({
          ok: false,
          report: {
            validation: { ok: false, status: 'failed', error: `openclaw_agent_id "${openclawAgentId}" already exists` },
          },
        });
      }
    }

    const duplicateSession = await db.get('SELECT id FROM agents WHERE session_key = ? AND deleted_at IS NULL LIMIT 1', sessionKey) as { id: number } | undefined;
    if (duplicateSession) {
      return res.status(409).json({
        ok: false,
        report: {
          validation: { ok: false, status: 'failed', error: `session_key "${sessionKey}" already exists` },
        },
      });
    }

    const toolIds = Array.isArray(body.tool_ids) ? body.tool_ids.map(Number).filter(id => Number.isFinite(id)) : [];
    const mcpServerIds = Array.isArray(body.mcp_server_ids) ? body.mcp_server_ids.map(Number).filter(id => Number.isFinite(id)) : [];
    for (const toolId of toolIds) {
      const row = await db.get('SELECT id FROM tools WHERE id = ? AND tenant_id = ? AND enabled = 1', toolId, tenantId);
      if (!row) {
        return res.status(404).json({
          ok: false,
          report: {
            validation: { ok: false, status: 'failed', error: `tool_id ${toolId} not found or disabled` },
          },
        });
      }
    }
    for (const mcpServerId of mcpServerIds) {
      const row = await db.get('SELECT id FROM mcp_servers WHERE id = ? AND tenant_id = ? AND enabled = 1', mcpServerId, tenantId);
      if (!row) {
        return res.status(404).json({
          ok: false,
          report: {
            validation: { ok: false, status: 'failed', error: `mcp_server_id ${mcpServerId} not found or disabled` },
          },
        });
      }
    }

    report.validation = {
      ok: true,
      status: 'verified',
      details: {
        runtime_type: runtimeType,
        project_id: projectId,
        session_key: sessionKey,
        runtime_slug: runtimeSlug,
      },
    };

    const openclawJsonPath = resolveOpenClawJsonPath();
    const openclawJsonExisted = fs.existsSync(openclawJsonPath);
    const openclawJsonBackup = openclawJsonExisted ? fs.readFileSync(openclawJsonPath, 'utf-8') : null;
    const workspaceExisted = fs.existsSync(workspacePath);
    const agentDirPath = buildDefaultAgentDirPath(runtimeSlug);
    const agentDirExisted = fs.existsSync(agentDirPath);
    let agentId: number | null = null;
    let createdRoutingRuleIds: number[] = [];
    let createdToolAssignmentIds: number[] = [];
    let createdMcpAssignmentIds: number[] = [];
    let workspaceResult: WorkspaceScaffoldResult | null = null;
    let openclawResult: OpenClawRegistrationResult | null = null;
    let runtimeAuthResult: RuntimeAuthProfileSyncResult | null = null;
    const legacyJobInstructionsError = getLegacyJobInstructionsFieldError(body as unknown as Record<string, unknown>);
    if (legacyJobInstructionsError) {
      return res.status(400).json({ error: legacyJobInstructionsError, field: 'job_instructions' });
    }
    const requestedJobInstructions = getRequestedJobInstructions(body as unknown as Record<string, unknown>) ?? '';

    try {
      await db.withTransaction(async (db) => {
        agentId = await insertProvisionedAgent(db, {
                tenantId,
                name: body.name,
                role: resolvedRole,
                sessionKey,
                workspacePath,
                repoPath: null,
                repoUrl: null,
                repoAccessMode: null,
                status: body.status ?? 'idle',
                openclawAgentId,
                runtimeType,
                runtimeConfig: body.runtime_config ?? null,
                projectId,
                preferredProvider,
                providerConnectionId: body.provider_connection_id ?? null,
                model: resolvedModel,
                systemRole: resolvedSystemRole,
                hooksUrl: body.hooks_url ?? null,
                hooksAuthHeader: body.hooks_auth_header ?? null,
                osUser: body.os_user ?? null,
                enabled: body.enabled === undefined ? 1 : (body.enabled ? 1 : 0),
                githubIdentityId: body.github_identity_id ?? null,
                jobTitle: '',
                jobInstructions: requestedJobInstructions,
                skillNames: normalizeJsonArray(body.skill_names),
                timeoutSeconds: body.timeout_seconds ?? DEFAULT_RUN_MAX_DURATION_SECONDS,
                startupGraceSeconds: body.startup_grace_seconds ?? null,
                heartbeatStaleSeconds: body.heartbeat_stale_seconds ?? null,
                stallThresholdMin: body.stall_threshold_min ?? 30,
                maxRetries: body.max_retries ?? 3,
                sortRules: normalizeJsonArray(body.sort_rules),
              });
        report.agent = {
          ok: true,
          status: 'created',
          details: { agent_id: agentId, runtime_slug: runtimeSlug, session_key: sessionKey },
        };

        workspaceResult = ensureWorkspaceScaffold({
          name: body.name,
          role: resolvedRole,
          projectName,
          sessionKey,
          runtimeSlug,
          workspacePath,
        });
        report.workspace = {
          ok: true,
          status: workspaceExisted ? 'updated' : 'created',
          details: {
            workspace_path: workspaceResult.workspacePath,
            memory_dir: workspaceResult.memoryDir,
            docs_written: workspaceResult.docsWritten,
          },
        };

        if (runtimeType === 'openclaw') {
          openclawResult = await ensureOpenClawRegistration({
                    slug: runtimeSlug,
                    workspacePath,
                    model: resolvedModel,
                    restartGateway: body.restart_gateway === true,
                  });
          report.openclaw = {
            ok: true,
            status: openclawResult.added ? 'created' : 'updated',
            details: {
              openclaw_agent_id: openclawResult.slug,
              agent_dir: openclawResult.agentDirPath,
              gateway_restarted: openclawResult.gatewayRestarted,
              auth_providers_synced: openclawResult.authProvidersSynced,
              openclaw_auth_providers_synced: openclawResult.authProvidersSynced,
            },
          };
        } else {
          fs.mkdirSync(agentDirPath, { recursive: true });
          report.openclaw = {
            ok: true,
            status: 'skipped',
            details: {
              reason: `${runtimeType} agents are not registered as OpenClaw native agents`,
            },
          };
          report.runtime = {
            ok: true,
            status: agentDirExisted ? 'reused' : 'created',
            details: {
              runtime_type: runtimeType,
              agent_dir: agentDirPath,
            },
          };
        }

        const routedWorkflowIds = new Set<number>();
        const workflowRoutingSql = `
          INSERT INTO workflow_task_routing_rules (tenant_id, workflow_id, task_type, status, agent_id, priority)
          VALUES (?, ?, ?, ?, ?, ?)
        `;
        const activeProjectWorkflowIds = body.project_id == null
          ? []
          : (await db.all(`
              SELECT id
              FROM workflows
              WHERE project_id = ?
                AND status IN ('planning', 'active', 'paused')
            `, body.project_id)).map((row: any) => Number(row.id));
        for (const rule of body.routing_rules ?? []) {
          const targetWorkflowIds = rule.workflow_id != null
            ? [Number(rule.workflow_id)]
            : activeProjectWorkflowIds;
          if (targetWorkflowIds.length === 0) {
            throw new Error('routing_rules entries must include workflow_id or the agent project must have at least one non-closed workflow');
          }
          for (const workflowId of targetWorkflowIds) {
            const result = await db.run(workflowRoutingSql, tenantId, workflowId, rule.task_type, rule.status, agentId, rule.priority ?? 0);
            createdRoutingRuleIds.push(Number(result.lastInsertId));
            routedWorkflowIds.add(workflowId);
          }
        }
        report.routing = {
          ok: true,
          status: createdRoutingRuleIds.length > 0 ? 'created' : 'skipped',
          details: { rule_ids: createdRoutingRuleIds },
        };

        const toolSql = `
          INSERT INTO agent_tool_assignments (agent_id, tool_id, overrides, enabled)
          VALUES (?, ?, '{}', 1)
        `;
        for (const toolId of toolIds) {
          const result = await db.run(toolSql, agentId, toolId);
          createdToolAssignmentIds.push(Number(result.lastInsertId));
        }

        const mcpSql = `
          INSERT INTO agent_mcp_assignments (agent_id, mcp_server_id, overrides, enabled)
          VALUES (?, ?, '{}', 1)
        `;
        for (const mcpServerId of mcpServerIds) {
          const result = await db.run(mcpSql, agentId, mcpServerId);
          createdMcpAssignmentIds.push(Number(result.lastInsertId));
        }

        const adapter = getSkillMaterializationAdapter(runtimeType);
        const skillResult = adapter.materialize({
          workingDirectory: workspacePath,
          skillNames: normalizeJsonArray(body.skill_names),
          skillsBasePath: OPENCLAW_SKILLS_PATH,
          hooksUrl: body.hooks_url ?? null,
          runtimeConfig: (body.runtime_config as Record<string, unknown> | null | undefined) ?? null,
          db,
          tenantId,
        });
        if (!(await skillResult).ok) {
          throw new Error((await skillResult).error ?? `${runtimeType} skill materialization failed`);
        }

        // Provisioning with the operator token approves the new agent's runtime profile and binds
        // the approved revisions of the workflows, tools and MCP servers it was given. Provisioning
        // with an MCP key leaves all of it for review. Neither grants execution authority: the
        // agent still needs an explicit host.execute grant.
        const approval = (await OperatorApproval.begin(req, db, tenantId)).markCreated({ agents: [agentId!] });
        const subject = { kind: 'agent' as const, id: agentId! };
        for (const workflowId of routedWorkflowIds) approval.assign(subject, 'workflow_setup', workflowId);
        for (const toolId of toolIds) approval.assign(subject, 'tool', Number(toolId));
        for (const mcpServerId of mcpServerIds) approval.assign(subject, 'mcp_server', Number(mcpServerId));
        const approvalResult = await approval.finish();
        const mcpResult = {count:0,path:null,warnings:['MCP activation is held for executable publication, binding and explicit execution grants.']};

        report.capabilities = {
          ok: true,
          status: (createdToolAssignmentIds.length > 0 || createdMcpAssignmentIds.length > 0 || normalizeJsonArray(body.skill_names).length > 0) ? 'created' : 'skipped',
          details: {
            skill_names: normalizeJsonArray(body.skill_names),
            skill_materialization_count: (await skillResult).count,
            mcp_materialization_count: mcpResult.count,
            mcp_materialization_path: mcpResult.path ?? null,
            execution_held_for_approval: !approval.active,
            approved_revisions: approvalResult.approved.map(({ kind, id, revision_id }) => ({ kind, id, revision_id })),
            tool_assignment_ids: createdToolAssignmentIds,
            mcp_assignment_ids: createdMcpAssignmentIds,
          },
          warnings: [...(await skillResult).warnings, ...mcpResult.warnings],
        };
      });
    } catch (err) {
      if (!workspaceExisted && fs.existsSync(workspacePath)) {
        fs.rmSync(workspacePath, { recursive: true, force: true });
      }
      if (!agentDirExisted && fs.existsSync(agentDirPath)) {
        fs.rmSync(agentDirPath, { recursive: true, force: true });
      }
      if (openclawJsonBackup !== null) {
        fs.writeFileSync(openclawJsonPath, openclawJsonBackup, 'utf-8');
      } else if (!openclawJsonExisted && fs.existsSync(openclawJsonPath)) {
        fs.rmSync(openclawJsonPath, { force: true });
      }
      report.provision = {
        ok: false,
        status: 'failed',
        error: err instanceof Error ? err.message : String(err),
      };
      return res.status(500).json({
        ok: false,
        agent_id: agentId,
        report,
      });
    }

    runtimeAuthResult = await resolveRuntime({
      runtime_type: runtimeType,
      runtime_config: body.runtime_config ?? null,
    }).prepareAuthProfiles({
      agentSlug: runtimeSlug,
      agentId,
      tenantId,
      preferredProvider,
      providerConnectionId: body.provider_connection_id ?? null,
      runtimeConfig: body.runtime_config ?? null,
    });
    report.auth = {
      ok: runtimeAuthResult.ok,
      status: runtimeAuthResult.status,
      ...(runtimeAuthResult.error ? { error: runtimeAuthResult.error } : {}),
      details: {
        providers_synced: runtimeAuthResult.providersSynced,
        runtime_auth_providers_synced: runtimeAuthResult.runtimeAuthProvidersSynced,
        openclaw_auth_providers_synced: runtimeAuthResult.openclawAuthProvidersSynced,
        runtime_auth_path: runtimeAuthResult.runtimeAuthPath ?? null,
        openclaw_auth_path: runtimeAuthResult.openclawAuthPath ?? null,
        source: runtimeAuthResult.source ?? null,
        refreshed: runtimeAuthResult.refreshed ?? false,
        ...(runtimeAuthResult.details ?? {}),
      },
    };
    if (!runtimeAuthResult.ok) {
      report.provision = {
        ok: false,
        status: 'failed',
        error: runtimeAuthResult.error ?? `${runtimeType} runtime auth profile preparation failed`,
      };
      return res.status(500).json({
        ok: false,
        agent_id: agentId,
        report,
      });
    }

    const agent = await selectAgentWithProject(db, Number(agentId), true);

    let openclawRegistered = false;
    try {
      const config = readOpenclawJsonOrDefault();
      const agentsCfg = (config.agents as Record<string, unknown> | undefined) ?? {};
      const list = (agentsCfg.list as Array<Record<string, unknown>> | undefined) ?? [];
      openclawRegistered = list.some(entry => entry.id === runtimeSlug);
    } catch {
      openclawRegistered = false;
    }

    const requiredWorkspaceDocs = ['SOUL.md', 'AGENTS.md', 'IDENTITY.md', 'USER.md', 'TOOLS.md', 'MEMORY.md', 'LESSONS.md'];
    const workspaceDocsPresent = requiredWorkspaceDocs.every(doc => fs.existsSync(path.join(workspacePath, doc)));
    report.verification = {
      ok: Boolean(
        agent
        && fs.existsSync(workspacePath)
        && workspaceDocsPresent
        && fs.existsSync(path.join(workspacePath, 'memory'))
        && (runtimeType !== 'openclaw' || openclawRegistered),
      ),
      status: 'verified',
      details: {
        agent_id: agentId,
        workspace_exists: fs.existsSync(workspacePath),
        workspace_docs_present: workspaceDocsPresent,
        required_workspace_docs: requiredWorkspaceDocs,
        memory_dir_exists: fs.existsSync(path.join(workspacePath, 'memory')),
        openclaw_registered: openclawRegistered,
        runtime_auth_status: runtimeAuthResult.status,
        runtime_auth_path: runtimeAuthResult.runtimeAuthPath ?? null,
        runtime_auth_providers_synced: runtimeAuthResult.runtimeAuthProvidersSynced,
        openclaw_auth_providers_synced: runtimeAuthResult.openclawAuthProvidersSynced,
        routing_rule_count: createdRoutingRuleIds.length,
        tool_assignment_count: createdToolAssignmentIds.length,
        mcp_assignment_count: createdMcpAssignmentIds.length,
      },
    };

    return res.status(201).json({
      ok: true,
      agent: agent ? parseAgentRuntimeConfig(agent) : null,
      created_resource_ids: {
        agent_id: agentId,
        routing_rule_ids: createdRoutingRuleIds,
        tool_assignment_ids: createdToolAssignmentIds,
        mcp_assignment_ids: createdMcpAssignmentIds,
      },
      report,
    });
  } catch (err) {
    report.provision = {
      ok: false,
      status: 'failed',
      error: err instanceof Error ? err.message : String(err),
    };
    return res.status(500).json({ ok: false, report });
  }
});

router.post('/:id/mcp-permissions/preview', async (req: Request, res: Response) => {
  try {
    const db = getDb();
    const tenantId = await resolveTenantIdFromRequest(db, req);
    const agentId = Number(req.params.id);
    if (!Number.isInteger(agentId) || agentId <= 0) return res.status(400).json({ error: 'Invalid agent id' });
    if (!await requireAgentVisibleForTenant(db, agentId, tenantId)) return res.status(404).json({ error: 'Agent not found' });
    const keys = await db.all(`SELECT DISTINCT role AS key_role FROM mcp_api_keys WHERE agent_id = ? AND enabled = 1
      AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at::timestamptz > now())`, agentId) as Array<{ key_role: string }>;
    const keyRoles = keys.length ? [...new Set(keys.map(key => key.key_role))].sort() : ['scoped'];
    const keyRole = req.body?.key_role ?? (keyRoles.includes('scoped') ? 'scoped' : keyRoles[0]);
    if (!keyRoles.includes(keyRole) || !['scoped', 'admin', 'super_admin'].includes(keyRole)) {
      return res.status(400).json({ error: 'key_role must identify a live key role for this identity' });
    }
    const policy = await getAgentMcpPermissionPolicy(db, agentId, keyRole);
    const draft = req.body?.enabled_capabilities;
    const validKeys = new Set(policy.capabilities.map(capability => capability.key));
    if (draft !== undefined && (!Array.isArray(draft) || draft.some(key => typeof key !== 'string' || !validKeys.has(key)))) {
      return res.status(400).json({ error: 'enabled_capabilities must contain known capability keys' });
    }
    const enabled = draft ?? policy.capabilities.filter(capability => capability.enabled).map(capability => capability.key);
    const tools = describeToolAccess(enabled);
    res.setHeader('Cache-Control', 'no-store');
    return res.json({ agent_id: agentId, key_role: keyRole, key_roles: keyRoles, draft: draft !== undefined,
      policy_mode: draft !== undefined ? 'explicit' : policy.policy_mode, default_policy: policy.default_policy,
      available_count: tools.filter(tool => tool.available).length, tools });
  } catch (error) { return res.status(500).json({ error: error instanceof Error ? error.message : String(error) }); }
});

router.get('/:id/mcp-permissions', async (req: Request, res: Response) => {
  try {
    const db = getDb();
    const tenantId = await resolveTenantIdFromRequest(db, req);
    const agentId = Number(req.params.id);
    if (!Number.isInteger(agentId) || agentId <= 0) {
      return res.status(400).json({ error: 'Invalid agent id' });
    }
    if (!await requireAgentVisibleForTenant(db, agentId, tenantId)) return res.status(404).json({ error: 'Agent not found' });
    const policy=await getAgentMcpPermissionPolicy(db,agentId);
    return res.json({...policy,revision:agentMcpPolicyRevision(policy),
      ...(req.person && {editable_capabilities:[...tenantDelegableCapabilities]})});
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (message.includes('not found')) return res.status(404).json({ error: message });
    return res.status(500).json({ error: message });
  }
});

async function replaceAgentMcpPermissionsHandler(req: Request, res: Response) {
  try {
    const db = getDb();
    const tenantId = await resolveTenantIdFromRequest(db, req);
    const agentId = Number(req.params.id);
    if (!Number.isInteger(agentId) || agentId <= 0) {
      return res.status(400).json({ error: 'Invalid agent id' });
    }
    if (!await requireAgentVisibleForTenant(db, agentId, tenantId)) return res.status(404).json({ error: 'Agent not found' });

    const body = req.body as { enabled_capabilities?: unknown; expected_revision?: unknown };
    if (!Array.isArray(body.enabled_capabilities) || !body.enabled_capabilities.every((value) => typeof value === 'string')) {
      return res.status(400).json({ error: 'enabled_capabilities must be an array of capability keys' });
    }

    if (body.expected_revision !== undefined && typeof body.expected_revision !== 'string') return res.status(400).json({ error: 'expected_revision must be a string' });
    const actor = req.person ? 'user:' + req.person.id : req.mcpIdentity?.auditActor ?? 'operator';
    const policy = await replaceAgentMcpPermissionPolicy(db, agentId, body.enabled_capabilities, body.expected_revision, actor, !!req.person, !!req.mcpIdentity);
    return res.json({...policy,revision:agentMcpPolicyRevision(policy),
      ...(req.person && {editable_capabilities:[...tenantDelegableCapabilities]})});
  } catch (err) {
    if ((err as {status?:number}).status === 403) return res.status(403).json({error:(err as Error).message});
    if ((err as { status?: number }).status === 409) return res.status(409).json({ error: (err as Error).message });
    const message = err instanceof Error ? err.message : String(err);
    if (message.includes('not found')) return res.status(404).json({ error: message });
    if (message.includes('Unknown Agent HQ MCP capability')) return res.status(400).json({ error: message });
    return res.status(500).json({ error: message });
  }
}

router.post('/:id/mcp-permissions', replaceAgentMcpPermissionsHandler);
router.put('/:id/mcp-permissions', replaceAgentMcpPermissionsHandler);

// Per-agent MCP tool allowlists, one entry per assigned server. Separate from
// capability policies above: capabilities gate Agent HQ's own MCP routes, these
// gate which tools an external MCP server exposes to the agent.
router.get('/:id/mcp-tool-allowlists', async (req: Request, res: Response) => {
  try {
    const db = getDb();
    const tenantId = await resolveTenantIdFromRequest(db, req);
    const agentId = Number(req.params.id);
    if (!Number.isInteger(agentId) || agentId <= 0) {
      return res.status(400).json({ error: 'Invalid agent id' });
    }
    if (!await requireAgentVisibleForTenant(db, agentId, tenantId)) return res.status(404).json({ error: 'Agent not found' });
    return res.json({ agent_id: agentId, servers: await getAgentMcpServerToolAllowlists(db, agentId) });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return res.status(500).json({ error: message });
  }
});

async function replaceAgentMcpToolAllowlistHandler(req: Request, res: Response) {
  try {
    const db = getDb();
    const tenantId = await resolveTenantIdFromRequest(db, req);
    const agentId = Number(req.params.id);
    const mcpServerId = Number(req.params.serverId);
    if (!Number.isInteger(agentId) || agentId <= 0) {
      return res.status(400).json({ error: 'Invalid agent id' });
    }
    if (!Number.isInteger(mcpServerId) || mcpServerId <= 0) {
      return res.status(400).json({ error: 'Invalid MCP server id' });
    }
    if (!await requireAgentVisibleForTenant(db, agentId, tenantId)) return res.status(404).json({ error: 'Agent not found' });

    const body = req.body as { tool_allowlist?: unknown };
    if (!Array.isArray(body.tool_allowlist) || !body.tool_allowlist.every((value) => typeof value === 'string')) {
      return res.status(400).json({ error: 'tool_allowlist must be an array of tool names' });
    }

    const servers = await replaceAgentMcpServerToolAllowlist(db, agentId, mcpServerId, body.tool_allowlist);

    // The gateway checks the persisted allowlist on every invocation. Refreshing
    // discovery/processes is a separate, explicitly authorized host operation.
    return res.json({agent_id:agentId,servers,allowlist_stored:true,enforced_on_next_call:true,
      runtime_published:false,runtime_sync_skipped:'explicit_host_sync_required'});

  } catch (err) {
    const status = (err as Error & { status?: number }).status;
    const message = err instanceof Error ? err.message : String(err);
    if (status) return res.status(status).json({ error: message });
    return res.status(500).json({ error: message });
  }
}

router.post('/:id/mcp-tool-allowlists/:serverId', replaceAgentMcpToolAllowlistHandler);
router.put('/:id/mcp-tool-allowlists/:serverId', replaceAgentMcpToolAllowlistHandler);

router.delete('/:id/mcp-permissions', async (req: Request, res: Response) => {
  try {
    const db = getDb();
    const tenantId = await resolveTenantIdFromRequest(db, req);
    const agentId = Number(req.params.id);
    if (!Number.isInteger(agentId) || agentId <= 0) {
      return res.status(400).json({ error: 'Invalid agent id' });
    }
    if (!await requireAgentVisibleForTenant(db, agentId, tenantId)) return res.status(404).json({ error: 'Agent not found' });
    return res.json(await resetAgentMcpPermissionPolicy(db, agentId, req.mcpIdentity?.auditActor??'operator'));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (message.includes('not found')) return res.status(404).json({ error: message });
    return res.status(500).json({ error: message });
  }
});

// GET /api/v1/agents/:id/resolution — the agent's capability map: which teams, tools, MCP servers,
// skills and MCP permissions it gets, and from where. ?workflow_id resolves it for that workflow.
router.get('/:id/resolution', async (req: Request, res: Response) => {
  try {
    const db = getDb();
    const tenantId = await resolveTenantIdFromRequest(db, req);
    const agentId = Number(req.params.id);
    const workflowId = req.query.workflow_id === undefined ? null : Number(req.query.workflow_id);
    if (!Number.isSafeInteger(agentId) || agentId <= 0 || (workflowId !== null && (!Number.isSafeInteger(workflowId) || workflowId <= 0))) return res.status(400).json({ error: 'Invalid agent or workflow id' });
    res.setHeader('Cache-Control', 'no-store');
    return res.json(await getAgentResolution(db, agentId, tenantId, workflowId));
  } catch (err) {
    return res.status((err as Error & { status?: number }).status ?? 500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

async function changeAgentProject(req: Request, res: Response) {
  if (req.mcpIdentity) return res.status(403).json({ error: 'Project assignment requires an operator' });
  const agentId = Number(req.params.id);
  const projectId = Number(req.params.projectId);
  if (![agentId, projectId].every(id => Number.isSafeInteger(id) && id > 0)) return res.status(400).json({ error: 'Invalid agent or project ID' });
  try {
    const db = getDb();
    const tenantId = await resolveTenantIdFromRequest(db, req);
    const found = await changeProjectMembership(db, tenantId, agentId, projectId, req.method === 'PUT');
    if (!found) return res.status(404).json({ error: 'Agent or project not found' });
    return res.json({ ok: true });
  } catch (err) {
    return res.status(500).json({ error: String(err) });
  }
}

router.put('/:id/projects/:projectId', changeAgentProject);
router.delete('/:id/projects/:projectId', changeAgentProject);

// Dedicated project-scoped read. Never include launch settings or workspace docs.
router.get('/:id/job-instructions', async (req: Request, res: Response) => {
  try {
    const db = getDb();
    const tenantId = await resolveTenantIdFromRequest(db, req);
    const instructions = await db.get(`
      SELECT id AS agent_id, job_instructions, instructions_version, job_instructions_updated_at
      FROM agents WHERE id = ? AND tenant_id = ? AND deleted_at IS NULL
    `, req.params.id, tenantId);
    if (!instructions) return res.status(404).json({ error: 'Agent not found' });
    res.set('Cache-Control', 'private, no-store');
    return res.json(instructions);
  } catch (error) {
    return res.status(500).json({ error: String(error) });
  }
});

router.get('/:id', async (req: Request, res: Response) => {
  try {
    const db = getDb();
    const tenantId = await resolveTenantIdFromRequest(db, req);
    const agent = await selectAgentWithProjectForTenant(
          db,
          req.params.id,
          tenantId,
          req.query.include_deleted === '1' || req.query.include_deleted === 'true',
        );
    if (!agent) return res.status(404).json({ error: 'Agent not found' });
    return res.json({ ...parseAgentRuntimeConfig(agent), runtime_recovery: await getAgentMcpRecovery(db, Number(req.params.id)) });
  } catch (err) {
    return res.status(500).json({ error: String(err) });
  }
});

// POST /api/v1/agents
router.post('/', async (req: Request, res: Response) => {
  try {
    const db = getDb();
    const tenantId = await resolveTenantIdFromRequest(db, req);
    const rawBody = req.body as Record<string, unknown>;
    const legacyJobInstructionsError = getLegacyJobInstructionsFieldError(rawBody);
    if (legacyJobInstructionsError) {
      return res.status(400).json({ error: legacyJobInstructionsError, field: 'job_instructions' });
    }
    const requestedJobInstructions = getRequestedJobInstructions(rawBody) ?? '';
    const {
      name, role, session_key, workspace_path, repo_path, repo_url, repo_access_mode, status, provision_openclaw,
      runtime_type, runtime_config, project_id, preferred_provider, provider_connection_id, model, system_role,
      hooks_url, hooks_auth_header, os_user, enabled, github_identity_id,
      skill_names, timeout_seconds,
      startup_grace_seconds, heartbeat_stale_seconds, stall_threshold_min, max_retries, sort_rules,
    } = req.body as {
      name: string;
      role?: string;
      session_key?: string;
      workspace_path?: string;
      repo_path?: string | null;
      repo_url?: string | null;
      repo_access_mode?: 'worktree' | 'clone' | null;
      status?: string;
      provision_openclaw?: boolean;
      runtime_type?: string;
      runtime_config?: AgentRuntimeConfigPayload;
      project_id?: number | null;
      preferred_provider?: string | null;
      provider_connection_id?: number | null;
      model?: string | null;
      system_role?: string | null;
      hooks_url?: string | null;
      hooks_auth_header?: string | null;
      os_user?: string | null;
      enabled?: number | boolean;
      github_identity_id?: number | null;
      job_instructions?: string | null;
      skill_names?: string[];
      timeout_seconds?: number | null;
      startup_grace_seconds?: number | null;
      heartbeat_stale_seconds?: number | null;
      stall_threshold_min?: number;
      max_retries?: number;
      sort_rules?: string[];
    };
    const resolvedRole = normalizeAgentRoleLabel(role ?? '', 'Agent');

    if (!name) {
      return res.status(400).json({ error: 'name is required' });
    }

    const projectTenant = project_id == null ? null : await db.get(`SELECT id FROM projects WHERE id = ? AND tenant_id = ?`, project_id, tenantId);
    if (project_id && (!await getProjectName(project_id) || !projectTenant)) {
      return res.status(404).json({ error: `project_id ${project_id} not found` });
    }

    if (rawBody.agent_kind !== undefined && !['managed', 'external'].includes(String(rawBody.agent_kind))) {
      return res.status(400).json({ error: 'Unknown agent kind' });
    }
    if (rawBody.agent_kind === 'external') {
      const invalid = validateExternalAgentFields(rawBody, true);
      if (invalid) return res.status(400).json({ error: invalid });
      if (!name.trim() || !projectTenant) return res.status(400).json({ error: 'External identities require a name and project' });
      if (rawBody.oauth_selectable && req.mcpIdentity) return res.status(403).json({ error: 'Only an operator can enable OAuth consent' });
      const key = await buildDefaultAgentSessionKey({ name, role: resolvedRole, projectId: project_id!, systemRole: null });
      const id = await db.withTransaction(async tx => {
        const inserted = await tx.run(`INSERT INTO agents
          (tenant_id, project_id, name, role, session_key, agent_kind, oauth_selectable, runtime_type, preferred_provider, enabled)
          VALUES (?, ?, ?, ?, ?, 'external', ?, NULL, NULL, ?)`,
          tenantId, project_id, name.trim(), resolvedRole, key, rawBody.oauth_selectable === true, enabled === undefined || enabled ? 1 : 0);
        const agentId = Number(inserted.lastInsertId);
        await replaceAgentMcpPermissionPolicy(tx, agentId, [], undefined, req.mcpIdentity?.auditActor ?? 'operator');
        return agentId;
      });
      return res.status(201).json(parseAgentRuntimeConfig((await selectAgentWithProject(db, id))!));
    }
    if (rawBody.oauth_selectable !== undefined) return res.status(400).json({ error: 'OAuth consent requires an external identity' });

    const effectiveRuntimeTypeCreate = runtime_type ?? 'openclaw';
    const runtimeConfigValidationError = validateAgentRuntimeConfig(
      effectiveRuntimeTypeCreate,
      runtime_config ?? null,
    ) ?? checkRuntimeConfigHostPaths(effectiveRuntimeTypeCreate, runtime_config ?? null);
    if (runtimeConfigValidationError) {
      return res.status(400).json({ error: runtimeConfigValidationError });
    }

    const connectedProviders = await getConnectedProviderSlugs(tenantId);
    const schemaSafePreferredProvider = resolveSchemaSafePreferredProvider(connectedProviders);
    const modelInput = normalizeAgentModelInput(model);
    if (!modelInput.ok) {
      return res.status(400).json({ error: modelInput.error });
    }
    // agents.preferred_provider is NOT NULL in the live schema. Hermes agents
    // carry their runtime-specific provider/model inside runtime_config, so when
    // the top-level preferred_provider is omitted keep CRUD schema-safe without
    // forcing disconnected provider validation through an unrelated field.
    const resolvedPreferredProvider = preferred_provider
      ?? schemaSafePreferredProvider;

    const resolvedCreateModel = effectiveRuntimeTypeCreate === 'hermes'
      ? (modelInput.value ?? null)
      : (modelInput.value ?? defaultAgentModelForProvider(resolvedPreferredProvider));
    if (!shouldSkipProviderValidationForRuntime(effectiveRuntimeTypeCreate, preferred_provider)) {
      const providerValidationError = await validateAgentProviderSelection(tenantId, resolvedPreferredProvider, resolvedCreateModel);
      if (providerValidationError) {
        return res.status(400).json({ error: providerValidationError });
      }
    }
    const connectionValidationError = await validateAgentProviderConnection(
          tenantId,
          effectiveRuntimeTypeCreate,
          resolvedPreferredProvider,
          provider_connection_id,
        );
    if (connectionValidationError) {
      return res.status(400).json({ error: connectionValidationError });
    }

    // system_role belongs to starter provisioning; the REST API never sets one.
    const resolvedSystemRole = null;

    // Optionally provision an OpenClaw native agent (only when runtime is openclaw)
    let openclawAgentId: string | null = null;
    let resolvedSessionKey = session_key
      || await buildDefaultAgentSessionKey({
                name,
                role: resolvedRole,
                projectId: project_id ?? null,
                systemRole: resolvedSystemRole,
              });
    let resolvedWorkspacePath = workspace_path ?? '';
    if (resolvedWorkspacePath.trim()) {
      const workspaceCheck = checkWorkspacePath(resolvedWorkspacePath);
      if (!workspaceCheck.ok) return res.status(400).json({ error: workspaceCheck.error, field: 'workspace_path' });
      resolvedWorkspacePath = workspaceCheck.path;
    }

    // Every local-process runtime resolves its cwd as
    // activeRepoRoot -> runtime_config.workingDirectory -> workspaceRoot, and throws
    // when all three are null. The create form only exposes a workspace field for
    // OpenClaw, so agents on the other drivers were saved with workspace_path='' and
    // could not dispatch without a workflow repo. Give each one a stable home under
    // Agent HQ's own data root; a workflow repo or task worktree still outranks it.
    if (RUNTIMES_WITH_DEFAULT_WORKSPACE.has(effectiveRuntimeTypeCreate) && !resolvedWorkspacePath.trim()) {
      resolvedWorkspacePath = buildAgentHqWorkspacePath(req.person ? `tenant-${tenantId}-${randomUUID()}` : name);
      try {
        fs.mkdirSync(resolvedWorkspacePath, { recursive: true });
      } catch (mkdirErr) {
        // Non-fatal: record the path so dispatch is coherent, and let the run
        // surface a real filesystem error rather than failing agent creation.
        console.warn(
          `[agents] could not pre-create ${effectiveRuntimeTypeCreate} workspace ${resolvedWorkspacePath}:`,
          mkdirErr instanceof Error ? mkdirErr.message : String(mkdirErr),
        );
      }
    }

    if (provision_openclaw && effectiveRuntimeTypeCreate === 'openclaw') {
      // Derive a clean agent ID from the name (lowercase, hyphens)
      const agentId = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
      // The workspace default above already produced an Agent HQ-owned path; pass it
      // to `openclaw agents add --workspace` so OpenClaw's own registry agrees with
      // agents.workspace_path. They must match or MCP bundles materialize into the
      // wrong directory (see mcpMaterialization.ts).
      resolvedWorkspacePath = resolvedWorkspacePath.trim() || buildAgentHqWorkspacePath(name);
      // Create workspace dir first
      fs.mkdirSync(resolvedWorkspacePath, { recursive: true });
      try {
        requireOpenClawOutput(
          ['agents', 'add', agentId, '--non-interactive', '--workspace', resolvedWorkspacePath],
          { stdio: 'pipe', timeout: 30000 },
        );
        console.log(`[agents] Provisioned OpenClaw agent: ${agentId}`);
      } catch (provErr) {
        const msg = provErr instanceof Error ? (provErr as NodeJS.ErrnoException & { stderr?: Buffer }).stderr?.toString() ?? provErr.message : String(provErr);
        console.warn(`[agents] openclaw agents add ${agentId}: ${msg}`);
        // Non-fatal — still create the DB record
      }
      openclawAgentId = agentId;
      // Use canonical Agent HQ identity by default; keep the runtime slug separate.
      resolvedSessionKey = session_key || await buildDefaultAgentSessionKey({
              name,
              role: resolvedRole,
              projectId: project_id ?? null,
              systemRole: resolvedSystemRole,
            });
    }

    const repoPayloadCheck = rejectAgentRepoPayload(rawBody);
    if (!repoPayloadCheck.ok) {
      return res.status(repoPayloadCheck.status).json({
        error: repoPayloadCheck.error,
        code: repoPayloadCheck.code,
        rejected_fields: repoPayloadCheck.rejected_fields,
      });
    }

    const createdAgentId = await insertProvisionedAgent(db, {
          tenantId,
          name,
          role: resolvedRole,
          sessionKey: resolvedSessionKey,
          workspacePath: resolvedWorkspacePath,
          repoPath: null,
          repoUrl: null,
          repoAccessMode: null,
          status: status ?? 'idle',
          openclawAgentId,
          runtimeType: effectiveRuntimeTypeCreate,
          runtimeConfig: runtime_config ?? null,
          projectId: project_id ?? null,
          preferredProvider: resolvedPreferredProvider,
          providerConnectionId: provider_connection_id ?? null,
          model: resolvedCreateModel,
          systemRole: resolvedSystemRole,
          hooksUrl: hooks_url ?? null,
          hooksAuthHeader: hooks_auth_header ?? null,
          osUser: os_user ?? null,
          enabled: enabled === undefined ? 1 : (enabled ? 1 : 0),
          githubIdentityId: github_identity_id ?? null,
          jobTitle: '',
          jobInstructions: requestedJobInstructions,
          skillNames: normalizeJsonArray(skill_names),
          timeoutSeconds: timeout_seconds ?? DEFAULT_RUN_MAX_DURATION_SECONDS,
          startupGraceSeconds: startup_grace_seconds ?? null,
          heartbeatStaleSeconds: heartbeat_stale_seconds ?? null,
          stallThresholdMin: stall_threshold_min ?? 30,
          maxRetries: max_retries ?? 3,
          sortRules: normalizeJsonArray(sort_rules),
        });
    // An agent the operator creates starts with an approved runtime profile. It still needs an
    // explicit host.execute grant before it can launch.
    await (await OperatorApproval.begin(req, db, tenantId)).markCreated({ agents: [createdAgentId] }).finish();

    const agent = await selectAgentWithProject(db, createdAgentId, true) as Record<string, unknown>;
    if ((agent.runtime_type as string | null) === 'openclaw' && (agent.workspace_path as string | null)) {
      setImmediate(async () => {
        try {
          const mcpResult = await syncAssignedMcpForAgent({
                      db,
                      agentId: createdAgentId,
                      workingDirectory: agent.workspace_path as string,
                      materializeOpenClawGlobalConfig: true,
                    });
          for (const warn of mcpResult.warnings) console.warn(`[agents.post] ${warn}`);
        } catch (mcpErr) {
          console.warn(
            `[agents.post] MCP materialization failed for agent #${String(createdAgentId)}:`,
            mcpErr instanceof Error ? mcpErr.message : String(mcpErr),
          );
        }
      });
    }
    return res.status(201).json(parseAgentRuntimeConfig(agent));
  } catch (err) {
    const msg = String(err);
    if (msg.includes('UNIQUE')) return res.status(409).json({ error: 'session_key already exists' });
    return res.status(500).json({ error: msg });
  }
});

// PUT /api/v1/agents/:id
router.put('/:id', async (req: Request, res: Response) => {
  try {
    const db = getDb();
    const tenantId = await resolveTenantIdFromRequest(db, req);
    const rawBody = req.body as Record<string, unknown>;
    const legacyJobInstructionsError = getLegacyJobInstructionsFieldError(rawBody);
    if (legacyJobInstructionsError) {
      return res.status(400).json({ error: legacyJobInstructionsError, field: 'job_instructions' });
    }
    const requestedJobInstructions = getRequestedJobInstructions(rawBody);
    const {
      name, role, session_key, workspace_path, repo_path, repo_url, repo_access_mode, status, model,
      runtime_type, runtime_config, hooks_url, hooks_auth_header,
      preferred_provider, provider_connection_id, os_user, enabled, github_identity_id,
      skill_names, timeout_seconds,
      // Watchdog per-agent timeout overrides (T#681)
      startup_grace_seconds, heartbeat_stale_seconds,
      // Routing config fields (T#594/T#596): absorbed from former routing_config_legacy
      stall_threshold_min, max_retries, sort_rules,
      // Project association
      project_id,
      system_role,
    } = req.body as {
      name?: string;
      role?: string;
      session_key?: string;
      workspace_path?: string;
      /**
       * repo_path — absolute path to the git repository used for worktree isolation (T#365).
       * When set, the dispatcher creates an isolated worktree per task under this repo so agents
       * never touch the main checkout. Set to null/empty to disable worktree isolation.
       */
      repo_path?: string | null;
      repo_url?: string | null;
      repo_access_mode?: 'worktree' | 'clone' | null;
      status?: string;
      model?: string | null;
      runtime_type?: string;
      runtime_config?: AgentRuntimeConfigPayload;
      /**
       * Remote Gateway URL. Stored in hooks_url for compatibility with existing records.
       * When null the dispatcher falls back to the host gateway.
       */
      hooks_url?: string | null;
      /**
       * Remote Gateway Auth Header. Stored in hooks_auth_header for compatibility.
       * e.g. "Bearer <token>". When set, dispatcher uses this instead of the global HOOKS_TOKEN.
       */
      hooks_auth_header?: string | null;
      /** preferred_provider — which AI provider to prefer for model routing (default: 'anthropic') */
      preferred_provider?: string | null;
      provider_connection_id?: number | null;
      /** os_user — dedicated macOS OS user for filesystem isolation (e.g. "agent-forge"). Null = no isolation. */
      os_user?: string | null;
      /** enabled — whether this agent is eligible for routing (1 = enabled, 0 = disabled) */
      enabled?: number | boolean;
      /** github_identity_id — FK to github_identities for per-agent GitHub credentials (task #613) */
      github_identity_id?: number | null;
      /** job_instructions — canonical pre-task instructions appended to dispatch payload (T#619/T#407) */
      job_instructions?: string | null;
      /** skill_names — JSON array of skill names (T#619) */
      skill_names?: string[];
      /** timeout_seconds — job timeout in seconds (T#619) */
      timeout_seconds?: number | null;
      /** startup_grace_seconds — watchdog startup grace override per-agent (T#681). NULL = global default. */
      startup_grace_seconds?: number | null;
      /** heartbeat_stale_seconds — watchdog heartbeat stale override per-agent (T#681). NULL = global default. */
      heartbeat_stale_seconds?: number | null;
      /** stall_threshold_min — stall detection threshold in minutes (T#594) */
      stall_threshold_min?: number;
      /** max_retries — max dispatch retry count (T#594) */
      max_retries?: number;
      /** sort_rules — JSON array of sort criteria for candidate selection (T#594) */
      sort_rules?: string[];
      /** project_id — associate agent with a project (T#27) */
      project_id?: number | null;
      /** system_role — reserved built-in role identity */
      system_role?: string | null;
    };

    const agent = await db.get('SELECT * FROM agents WHERE id = ? AND tenant_id = ?', req.params.id, tenantId) as Record<string, unknown> | undefined;
    if (!agent) return res.status(404).json({ error: 'Agent not found' });
    if (project_id !== undefined && project_id !== agent.project_id && await db.get(
      'SELECT 1 FROM agent_additional_projects WHERE agent_id = ? LIMIT 1', agent.id)) {
      return res.status(409).json({ error: 'Change this agent’s memberships from the project roster.' });
    }
    if (rawBody.agent_kind !== undefined) return res.status(400).json({ error: 'Agent kind cannot be changed' });
    if (agent.agent_kind==='integration' && (agent.role==='Webhook' || req.mcpIdentity)) return res.sendStatus(403);
    if ((agent.agent_kind === 'external' || agent.agent_kind === 'integration')) {
      const invalid = validateExternalAgentFields(rawBody, false);
      if (invalid) return res.status(400).json({ error: invalid });
      if (rawBody.oauth_selectable !== undefined && req.mcpIdentity) return res.status(403).json({ error: 'Only an operator can change OAuth consent eligibility' });
      if (project_id !== undefined && (!project_id || !await db.get('SELECT id FROM projects WHERE id = ? AND tenant_id = ?', project_id, tenantId))) {
        return res.status(400).json({ error: 'A project in this tenant is required' });
      }
      await db.run(`UPDATE agents SET name = COALESCE(?, name), role = COALESCE(?, role),
        project_id = COALESCE(?, project_id), enabled = COALESCE(?, enabled), oauth_selectable = COALESCE(?, oauth_selectable)
        WHERE id = ? AND tenant_id = ? AND agent_kind IN ('external','integration')`, name?.trim() ?? null, role?.trim() ?? null,
        project_id ?? null, enabled === undefined ? null : Number(!!enabled), rawBody.oauth_selectable ?? null, agent.id, tenantId);
      return res.json(parseAgentRuntimeConfig((await selectAgentWithProject(db, Number(agent.id), true))!));
    }
    if (rawBody.oauth_selectable !== undefined) return res.status(400).json({ error: 'OAuth consent requires an external identity' });
    const previousProjectId = (agent.project_id as number | null | undefined) ?? null;
    // A changed workspace must satisfy the host path policy. The stored value is accepted as-is
    // so editors that send the whole record back keep working for existing agents.
    let resolvedWorkspacePath = (agent.workspace_path as string | null) ?? null;
    if (workspace_path !== undefined && workspace_path !== null && workspace_path !== agent.workspace_path) {
      if (workspace_path === '') {
        resolvedWorkspacePath = '';
      } else {
        const workspaceCheck = checkWorkspacePath(workspace_path);
        if (!workspaceCheck.ok) return res.status(400).json({ error: workspaceCheck.error, field: 'workspace_path' });
        resolvedWorkspacePath = workspaceCheck.path;
      }
    }
    const resolvedRole = role !== undefined
      ? normalizeAgentRoleLabel(role, 'Agent')
      : String(agent.role ?? '');
    const resolvedProjectId = project_id !== undefined ? project_id : (agent.project_id as number | null | undefined) ?? null;
    const resolvedName = name ?? String(agent.name ?? '');
    const currentSessionKey = String(agent.session_key ?? '');

    const resolvedProjectTenant = resolvedProjectId == null
      ? null
      : await db.get(`SELECT id FROM projects WHERE id = ? AND tenant_id = ?`, resolvedProjectId, tenantId);
    if (resolvedProjectId && (!await getProjectName(resolvedProjectId) || !resolvedProjectTenant)) {
      return res.status(404).json({ error: `project_id ${resolvedProjectId} not found` });
    }

    const effectiveRuntimeType = typeof runtime_type === 'string'
      ? runtime_type
      : (typeof agent.runtime_type === 'string' ? agent.runtime_type : 'openclaw');
    const effectiveRuntimeConfig = runtime_config !== undefined
      ? runtime_config
      : parseRuntimeConfigObject(agent.runtime_config);
    const runtimeConfigValidationError = validateAgentRuntimeConfig(
      effectiveRuntimeType,
      (effectiveRuntimeConfig as AgentRuntimeConfigPayload) ?? null,
    ) ?? checkRuntimeConfigHostPaths(effectiveRuntimeType, effectiveRuntimeConfig, agent.runtime_config);
    if (runtimeConfigValidationError) {
      return res.status(400).json({ error: runtimeConfigValidationError });
    }

    const schemaSafePreferredProvider = resolveSchemaSafePreferredProvider(await getConnectedProviderSlugs(tenantId));
    const existingPreferredProvider = (agent.preferred_provider as string | null | undefined) ?? null;
    const resolvedPreferredProvider = preferred_provider !== undefined
      ? (preferred_provider ?? existingPreferredProvider ?? schemaSafePreferredProvider)
      : (existingPreferredProvider ?? schemaSafePreferredProvider);
    const modelInput = normalizeAgentModelInput(model);
    if (!modelInput.ok) {
      return res.status(400).json({ error: modelInput.error });
    }
    const resolvedModelInput = model !== undefined ? modelInput.value : (agent.model as string | null | undefined);
    const resolvedModel = effectiveRuntimeType === 'hermes'
      ? (resolvedModelInput ?? null)
      : (resolvedModelInput ?? defaultAgentModelForProvider(resolvedPreferredProvider));
    if (!shouldSkipProviderValidationForRuntime(effectiveRuntimeType, preferred_provider)) {
      const providerValidationError = await validateAgentProviderSelection(tenantId, resolvedPreferredProvider, resolvedModel);
      if (providerValidationError) {
        return res.status(400).json({ error: providerValidationError });
      }
    }
    const resolvedProviderConnectionId = provider_connection_id !== undefined
      ? provider_connection_id
      : (agent.provider_connection_id as number | null | undefined) ?? null;
    const connectionValidationError = await validateAgentProviderConnection(
          tenantId,
          effectiveRuntimeType,
          resolvedPreferredProvider,
          resolvedProviderConnectionId,
        );
    if (connectionValidationError) {
      return res.status(400).json({ error: connectionValidationError });
    }

    const repoPayloadCheck = rejectAgentRepoPayload(rawBody);
    if (!repoPayloadCheck.ok) {
      return res.status(repoPayloadCheck.status).json({
        error: repoPayloadCheck.error,
        code: repoPayloadCheck.code,
        rejected_fields: repoPayloadCheck.rejected_fields,
      });
    }

    // Resolve skill_names as JSON
    const resolvedSkillNames = skill_names !== undefined
      ? JSON.stringify(Array.isArray(skill_names) ? skill_names : [])
      : (agent.skill_names as string | null) ?? '[]';

    // Resolve sort_rules as JSON (T#594)
    const resolvedSortRules = sort_rules !== undefined
      ? JSON.stringify(Array.isArray(sort_rules) ? sort_rules : [])
      : (agent.sort_rules as string | null) ?? '[]';

    // system_role belongs to starter provisioning: the REST API can keep it or clear it, never set it.
    const resolvedSystemRole = system_role === undefined
      ? (agent.system_role as string | null) ?? null
      : null;
    const resolvedSessionKey = session_key !== undefined
      ? session_key
      : currentSessionKey;
    const jobInstructionsProvided = requestedJobInstructions !== undefined;
    const resolvedJobInstructions = requestedJobInstructions ?? getStoredJobInstructions(agent);

    const updateClauses = [
      'name = ?',
      'role = ?',
      'session_key = ?',
      'workspace_path = ?',
      'status = ?',
      'model = ?',
      'runtime_type = ?',
      'runtime_config = ?',
      'hooks_url = ?',
      'hooks_auth_header = ?',
      'preferred_provider = ?',
      'provider_connection_id = ?',
      'os_user = ?',
      'enabled = ?',
      'github_identity_id = ?',
      'job_instructions = ?',
      'skill_names = ?',
      'timeout_seconds = ?',
      'startup_grace_seconds = ?',
      'heartbeat_stale_seconds = ?',
      'stall_threshold_min = ?',
      'max_retries = ?',
      'sort_rules = ?',
      ...(project_id === undefined ? [] : ['project_id = ?']),
      'system_role = ?',
      `last_active = to_char(now() AT TIME ZONE 'utc', 'YYYY-MM-DD HH24:MI:SS')`,
    ];
    const updateValues: unknown[] = [
      resolvedName,
      resolvedRole,
      resolvedSessionKey,
      resolvedWorkspacePath,
      status ?? agent.status,
      resolvedModel,
      runtime_type !== undefined ? runtime_type : (agent.runtime_type ?? 'openclaw'),
      runtime_config !== undefined
        ? (runtime_config != null ? JSON.stringify(runtime_config) : null)
        : agent.runtime_config,
      hooks_url !== undefined ? hooks_url : agent.hooks_url,
      hooks_auth_header !== undefined ? hooks_auth_header : (agent.hooks_auth_header ?? null),
      resolvedPreferredProvider,
      resolvedProviderConnectionId,
      os_user !== undefined ? os_user : (agent.os_user ?? null),
      enabled !== undefined ? (enabled ? 1 : 0) : agent.enabled,
      github_identity_id !== undefined ? github_identity_id : (agent.github_identity_id ?? null),
      resolvedJobInstructions,
      resolvedSkillNames,
      timeout_seconds !== undefined ? timeout_seconds : (agent.timeout_seconds as number | null) ?? DEFAULT_RUN_MAX_DURATION_SECONDS,
      startup_grace_seconds !== undefined ? startup_grace_seconds : (agent.startup_grace_seconds as number | null) ?? null,
      heartbeat_stale_seconds !== undefined ? heartbeat_stale_seconds : (agent.heartbeat_stale_seconds as number | null) ?? null,
      stall_threshold_min !== undefined ? stall_threshold_min : (agent.stall_threshold_min as number | null) ?? 30,
      max_retries !== undefined ? max_retries : (agent.max_retries as number | null) ?? 3,
      resolvedSortRules,
      ...(project_id === undefined ? [] : [resolvedProjectId]),
      resolvedSystemRole,
    ];
    if (!await tableHasColumn(db, 'agents', 'provider_connection_id')) {
      const index = updateClauses.indexOf('provider_connection_id = ?');
      if (index >= 0) {
        updateClauses.splice(index, 1);
        updateValues.splice(index, 1);
      }
    }
    updateValues.push(req.params.id);

    const approval = await OperatorApproval.begin(req, db, tenantId, { agents: [Number(agent.id)] });
    await db.run(`UPDATE agents SET ${updateClauses.join(', ')} WHERE id = ? AND tenant_id = ?`, ...updateValues, tenantId);

    // Track job_instructions changes for prompt effectiveness analytics (#586)
    if (jobInstructionsProvided && resolvedJobInstructions !== getStoredJobInstructions(agent)) {
      try {
        const agentCols = (await sharedTableColumns(db, 'agents')).map((name) => ({ name }));
        const hasUpdatedAt = agentCols.some((c: { name: string }) => c.name === 'job_instructions_updated_at');
        const hasVersion = agentCols.some((c: { name: string }) => c.name === 'instructions_version');
        if (hasUpdatedAt || hasVersion) {
          const clauses: string[] = [];
          if (hasUpdatedAt) clauses.push(`job_instructions_updated_at = to_char(now() AT TIME ZONE 'utc', 'YYYY-MM-DD HH24:MI:SS')`);
          if (hasVersion) clauses.push(`instructions_version = instructions_version + 1`);
          await db.run(`UPDATE agents SET ${clauses.join(', ')} WHERE id = ?`, req.params.id);
        }
      } catch { /* non-fatal */ }
    }

    // An operator's edit approves the agent's new runtime profile; an MCP key's edit waits for review.
    await approval.finish();
    const updated = await selectAgentWithProject(db, req.params.id, true) as Record<string, unknown>;

    // Anyone else's edit (a named account, an MCP key) approves nothing, so tell the caller when
    // the agent's runtime profile now waits at Approvals before it can launch again.
    let heldForApproval = false;
    if (!approval.active && agent.agent_kind !== 'external' && agent.agent_kind !== 'integration') {
      try {
        await requirePublishedProfile(db, Number(agent.id), 'agent_runtime', Number(agent.id));
      } catch (error) {
        if (!(error instanceof ExecutionDenied)) throw error;
        heldForApproval = true;
      }
    }

    // Saving an agent never restarts a gateway. Dispatch or an explicitly authorized sync
    // materializes approved profiles.
    return res.json({ ...parseAgentRuntimeConfig(updated), ...(heldForApproval && { execution_held_for_approval: true }) });
  } catch (err) {
    return res.status(500).json({ error: String(err) });
  }
});

// GET /api/v1/agents/:id/docs
// Task #469: Uses WorkspaceProvider so remote agents (Custom etc.) serve docs
// through the same endpoint without special-case logic.
router.get('/:id/docs', async (req: Request, res: Response) => {
  try {
    const db = getDb();
    const tenantId = await resolveTenantIdFromRequest(db, req);
    const agent = await db.get('SELECT id, agent_kind FROM agents WHERE id = ? AND tenant_id = ?', req.params.id, tenantId) as Record<string, unknown> | undefined;
    if (!agent) return res.status(404).json({ error: 'Agent not found' });

    if ((agent.agent_kind === 'external' || agent.agent_kind === 'integration')) return res.json([]);
    const docFiles = ['SOUL.md', 'AGENTS.md', 'USER.md', 'IDENTITY.md', 'MEMORY.md', 'TOOLS.md', 'HEARTBEAT.md', 'LESSONS.md'];
    let docs;
    try {
      docs = await (await resolveWorkspaceProvider(req.params.id)).readDocs(docFiles);
    } catch (err) {
      // A workspace outside the host path policy has no readable docs.
      if (!(err instanceof PathTraversalError)) throw err;
      docs = docFiles.map((filename) => ({ filename, content: null, exists: false }));
    }

    return res.json(docs);
  } catch (err) {
    return res.status(500).json({ error: String(err) });
  }
});

// ---------------------------------------------------------------------------
// Helper: derive a clean slug from an agent name
// ---------------------------------------------------------------------------
function toSlug(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

// ---------------------------------------------------------------------------
// Helper: resolve the best available slug for an agent record.
// Priority: openclaw_agent_id > session-key utility > toSlug(name)
// ---------------------------------------------------------------------------
function resolveSlug(agent: Record<string, unknown>): string {
  const fromSession = resolveRuntimeAgentSlug({
    openclaw_agent_id: agent.openclaw_agent_id as string | null | undefined,
    session_key: agent.session_key as string | null | undefined,
    name: agent.name as string | null | undefined,
  });
  if (fromSession) return fromSession;
  return toSlug(agent.name as string);
}

// ---------------------------------------------------------------------------
// Helper: read + parse openclaw.json safely
// ---------------------------------------------------------------------------
function resolveOpenClawJsonPath(): string {
  return process.env.OPENCLAW_CONFIG_PATH ?? path.join(os.homedir(), '.openclaw', 'openclaw.json');
}

function readOpenclawJson(): Record<string, unknown> {
  const raw = fs.readFileSync(resolveOpenClawJsonPath(), 'utf-8');
  return JSON.parse(raw) as Record<string, unknown>;
}

function writeOpenclawJson(data: Record<string, unknown>): void {
  const openClawJsonPath = resolveOpenClawJsonPath();
  fs.mkdirSync(path.dirname(openClawJsonPath), { recursive: true });
  fs.writeFileSync(openClawJsonPath, JSON.stringify(data, null, 4), 'utf-8');
}

// ---------------------------------------------------------------------------
// GET /api/v1/agents/:id/provision-status
// OpenClaw-specific endpoint — only meaningful for agents with runtime_type = 'openclaw'
// ---------------------------------------------------------------------------
router.get('/:id/provision-status', async (req: Request, res: Response) => {
  try {
    const db = getDb();
    const tenantId = await resolveTenantIdFromRequest(db, req);
    const agent = await db.get('SELECT * FROM agents WHERE id = ? AND tenant_id = ?', req.params.id, tenantId) as Record<string, unknown> | undefined;
    if (!agent) return res.status(404).json({ error: 'Agent not found' });

    // Non-OpenClaw runtimes don't use workspace/openclaw.json provisioning
    if ((agent.agent_kind === 'external' || agent.agent_kind === 'integration') || (agent.runtime_type && agent.runtime_type !== 'openclaw')) {
      return res.json({
        provisioned: false,
        not_applicable: true,
        runtime_type: agent.runtime_type,
        message: `Provisioning is only available for openclaw runtime agents. This agent uses '${agent.runtime_type}'.`,
      });
    }

    const slug = resolveSlug(agent);
    const homedir = os.homedir();
    const workspacePath = (agent.workspace_path as string) || path.join(homedir, '.openclaw', `workspace-${slug}`);
    const agentDirPath = path.join(homedir, '.openclaw', 'agents', slug, 'agent');

    const workspaceExists = fs.existsSync(workspacePath);

    // Check openclaw.json for this agent entry
    let openclawRegistered = false;
    try {
      const config = readOpenclawJson();
      const agents = (config.agents as Record<string, unknown> | undefined) ?? {};
      const list = (agents.list as Array<Record<string, unknown>> | undefined) ?? [];
      openclawRegistered = list.some((a) => a.id === slug);
    } catch {
      openclawRegistered = false;
    }

    return res.json({
      provisioned: workspaceExists && openclawRegistered,
      workspace_exists: workspaceExists,
      workspace_path: workspacePath,
      openclaw_registered: openclawRegistered,
      agent_dir: agentDirPath,
      slug,
    });
  } catch (err) {
    return res.status(500).json({ error: String(err) });
  }
});

// ---------------------------------------------------------------------------
// POST /api/v1/agents/:id/provision
// OpenClaw-specific endpoint — only applicable when runtime_type = 'openclaw'
// ---------------------------------------------------------------------------
router.post('/:id/provision', async (req: Request, res: Response) => {
  try {
    const db = getDb();
    const tenantId = await resolveTenantIdFromRequest(db, req);
    const { restart_gateway } = req.body as { restart_gateway?: boolean };
    const agent = await db.get('SELECT * FROM agents WHERE id = ? AND tenant_id = ?', req.params.id, tenantId) as Record<string, unknown> | undefined;
    if (!agent) return res.status(404).json({ error: 'Agent not found' });

    // Provisioning is an OpenClaw-specific operation
    if ((agent.agent_kind === 'external' || agent.agent_kind === 'integration') || (agent.runtime_type && agent.runtime_type !== 'openclaw')) {
      return res.status(400).json({
        error: `Provisioning is only available for openclaw runtime agents. This agent uses '${agent.runtime_type}'.`,
        runtime_type: agent.runtime_type,
      });
    }

    const homedir = os.homedir();
    const slug = resolveSlug(agent);
    const agentModel = (agent.model as string) || 'anthropic/claude-sonnet-4-6';
    const workspacePath = (agent.workspace_path as string) || path.join(homedir, '.openclaw', `workspace-${slug}`);
    const workspaceCheck = checkWorkspacePath(workspacePath);
    if (!workspaceCheck.ok) return res.status(400).json({ error: workspaceCheck.error, field: 'workspace_path' });
    const agentDirPath = path.join(homedir, '.openclaw', 'agents', slug, 'agent');
    const sessionKey = (agent.session_key as string) || buildCanonicalAgentMainSessionKey({
      projectName: agent.project_name as string | null | undefined,
      agentName: agent.name as string | null | undefined,
      role: agent.role as string | null | undefined,
    });
    const shouldRestartGateway = restart_gateway === true;

    // --- 1. Create workspace dir ------------------------------------------------
    fs.mkdirSync(workspacePath, { recursive: true });

    // --- 2. Scaffold identity files --------------------------------------------

    // SOUL.md — role-based persona
    const soulPath = path.join(workspacePath, 'SOUL.md');
    if (!fs.existsSync(soulPath)) {
      const roleLine = agent.role ? `You are a ${agent.role}.` : `You are ${agent.name as string}.`;
      fs.writeFileSync(soulPath, `# SOUL.md — ${agent.name as string}\n\n${roleLine}\n\n## Core Principles\n- Be genuinely helpful, not performatively helpful.\n- Have opinions and push back when something doesn't make sense.\n- Be resourceful before asking.\n- Write clean, well-documented work.\n- Deliver results — no fluff, no filler.\n`, 'utf-8');
    }

    // AGENTS.md — copy from workspace base
    const agentsMdPath = path.join(workspacePath, 'AGENTS.md');
    if (!fs.existsSync(agentsMdPath)) {
      const baseAgentsMd = path.join(homedir, '.openclaw', 'workspace', 'AGENTS.md');
      if (fs.existsSync(baseAgentsMd)) {
        fs.copyFileSync(baseAgentsMd, agentsMdPath);
      } else {
        fs.writeFileSync(agentsMdPath, `# AGENTS.md — ${agent.name as string}\n\n## Every Session\n1. Read \`SOUL.md\`\n2. Check task queue\n3. Work the task\n`, 'utf-8');
      }
    }

    // TOOLS.md — blank
    const toolsMdPath = path.join(workspacePath, 'TOOLS.md');
    if (!fs.existsSync(toolsMdPath)) {
      fs.writeFileSync(toolsMdPath, `# TOOLS.md — ${agent.name as string}\n\nEnvironment-specific notes. Add as needed.\n`, 'utf-8');
    }

    // MEMORY.md — blank
    const memoryMdPath = path.join(workspacePath, 'MEMORY.md');
    if (!fs.existsSync(memoryMdPath)) {
      fs.writeFileSync(memoryMdPath, `# MEMORY.md — ${agent.name as string}\n\nLong-term memory. Updated during sessions.\n`, 'utf-8');
    }

    // --- 3. Create agentDir ----------------------------------------------------
    fs.mkdirSync(agentDirPath, { recursive: true });
    const authProvidersSynced = await syncStoredProviderAuthProfiles(agentDirPath);

    // --- 4. Patch openclaw.json ------------------------------------------------
    let gatewayRestarted = false;
    let gatewayError: string | null = null;

    try {
      const config = readOpenclawJsonOrDefault();
      const agentsConfig = (config.agents as Record<string, unknown> | undefined) ?? {};
      const list = (agentsConfig.list as Array<Record<string, unknown>> | undefined) ?? [];

      const alreadyRegistered = list.some((a) => a.id === slug);
      if (!alreadyRegistered) {
        const newEntry: Record<string, unknown> = {
          id: slug,
          name: slug,
          workspace: workspacePath,
          agentDir: agentDirPath,
          model: { primary: agentModel },
        };
        list.push(newEntry);
        agentsConfig.list = list;
        config.agents = agentsConfig;
        writeOpenclawJson(config);
      }
    } catch (jsonErr) {
      return res.status(500).json({ error: `Failed to patch openclaw.json: ${String(jsonErr)}` });
    }

    // --- 5. Update DB record ---------------------------------------------------
    await db.run(`
      UPDATE agents SET
        workspace_path = ?,
        openclaw_agent_id = ?,
        session_key = ?
      WHERE id = ?
    `, workspacePath, slug, sessionKey, req.params.id);

    let pairingApproved = false;
    let pairingMessage: string | null = shouldRestartGateway ? null : 'Skipped: gateway restart deferred.';
    if (shouldRestartGateway) {
      // --- 6. Restart gateway ---------------------------------------------------
      try {
        const gateway = ensureOpenClawGatewayAvailable();
        gatewayRestarted = gateway.ok;
        if (!gateway.ok) {
          gatewayError = gateway.message;
        }
      } catch (restartErr) {
        gatewayError = restartErr instanceof Error ? restartErr.message : String(restartErr);
      // Non-fatal — workspace + config are already set up
    }
      pairingApproved = false;
      pairingMessage = 'Pairing is manual. If the restarted gateway asks for pairing, approve the pending request with `openclaw devices list` and `openclaw devices approve <requestId>`.';

    }

    return res.json({
      ok: true,
      provisioned: true,
      slug,
      session_key: sessionKey,
      workspace_path: workspacePath,
      workspace: workspacePath,
      agent_dir: agentDirPath,
      model: agentModel,
      openclaw_agent_id: slug,
      auth_providers_synced: authProvidersSynced,
      gateway_restarted: gatewayRestarted,
      gateway_error: gatewayError,
      restart_required: !shouldRestartGateway,
      message: shouldRestartGateway
        ? (gatewayError ? 'Agent provisioned, but gateway restart did not complete.' : 'Agent provisioned and gateway restart attempted.')
        : 'Agent provisioned. OpenClaw can pick up the new agent configuration without a manual restart.',
      pairing_approved: pairingApproved,
      pairing_message: pairingMessage,
    });
  } catch (err) {
    return res.status(500).json({ error: String(err) });
  }
});

// ---------------------------------------------------------------------------
// CLAUDE.md endpoints (claude-code runtime only)
// ---------------------------------------------------------------------------

/**
 * Shared helper: fetch agent, verify it is claude-code runtime, and return
 * the workingDirectory from runtime_config.
 * Returns { agent, workingDirectory } on success, or sends an error response
 * and returns null.
 */
async function resolveClaudeCodeAgent(
  req: Request,
  res: Response,
): Promise<{ agent: Record<string, unknown>; workingDirectory: string } | null> {
  const db = getDb();
  const tenantId = await resolveTenantIdFromRequest(db, req);
  const agent = await db.get('SELECT * FROM agents WHERE id = ? AND tenant_id = ?', req.params.id, tenantId) as Record<string, unknown> | undefined;
  if (!agent) {
    res.status(404).json({ error: 'Agent not found' });
    return null;
  }

  if ((agent.runtime_type as string) !== 'claude-code') {
    res.status(400).json({ error: 'Agent is not a claude-code runtime agent' });
    return null;
  }

  let runtimeConfig: Record<string, unknown> | null = null;
  try {
    runtimeConfig = typeof agent.runtime_config === 'string'
      ? JSON.parse(agent.runtime_config as string)
      : (agent.runtime_config as Record<string, unknown> | null);
  } catch {
    runtimeConfig = null;
  }

  const workingDirectory = (runtimeConfig as Record<string, unknown> | null)?.workingDirectory as string | undefined;
  if (!workingDirectory) {
    res.status(400).json({ error: 'Agent runtime_config is missing workingDirectory' });
    return null;
  }

  return { agent, workingDirectory };
}

// GET /api/v1/agents/:id/claude-md
router.get('/:id/claude-md', async (req: Request, res: Response) => {
  try {
    const resolved = await resolveClaudeCodeAgent(req, res);
    if (!resolved) return;
    const { workingDirectory } = resolved;

    const claudeMdPath = path.join(workingDirectory, 'CLAUDE.md');
    if (!fs.existsSync(claudeMdPath)) {
      return res.status(404).json({ error: 'CLAUDE.md does not exist for this agent' });
    }

    const content = fs.readFileSync(claudeMdPath, 'utf-8');
    const stat = fs.statSync(claudeMdPath);
    return res.json({
      content,
      lastModified: stat.mtime.toISOString(),
      path: claudeMdPath,
    });
  } catch (err) {
    return res.status(500).json({ error: String(err) });
  }
});

// PUT /api/v1/agents/:id/claude-md
router.put('/:id/claude-md', async (req: Request, res: Response) => {
  try {
    const resolved = await resolveClaudeCodeAgent(req, res);
    if (!resolved) return;
    const { workingDirectory } = resolved;

    const { content } = req.body as { content?: unknown };
    if (typeof content !== 'string' || content.trim() === '') {
      return res.status(400).json({ error: 'content must be a non-empty string' });
    }

    const claudeMdPath = path.join(workingDirectory, 'CLAUDE.md');
    fs.mkdirSync(workingDirectory, { recursive: true });
    fs.writeFileSync(claudeMdPath, content, 'utf-8');

    const stat = fs.statSync(claudeMdPath);
    return res.json({
      content,
      lastModified: stat.mtime.toISOString(),
      path: claudeMdPath,
    });
  } catch (err) {
    return res.status(500).json({ error: String(err) });
  }
});

// POST /api/v1/agents/:id/claude-md/regen
router.post('/:id/claude-md/regen', async (req: Request, res: Response) => {
  try {
    const resolved = await resolveClaudeCodeAgent(req, res);
    if (!resolved) return;
    const { agent, workingDirectory } = resolved;

    // Task #596: read skill_names from agents table directly (canonical source)
    const db = getDb();
    let skillNames: string[] = [];
    try {
      const agentRow = await db.get(`SELECT skill_names FROM agents WHERE id = ?`, agent.id) as { skill_names: string | null } | undefined;
      if (agentRow?.skill_names) {
        const parsed = JSON.parse(agentRow.skill_names);
        if (Array.isArray(parsed)) {
          skillNames = parsed.filter((s): s is string => typeof s === 'string');
        }
      }
    } catch { /* ignore — skill_names is optional */ }

    fs.mkdirSync(workingDirectory, { recursive: true });
    generateClaudeMd({
      workingDirectory,
      skillNames,
      hooksUrl: (agent.hooks_url as string | null) ?? null,
    });

    const claudeMdPath = path.join(workingDirectory, 'CLAUDE.md');
    const content = fs.readFileSync(claudeMdPath, 'utf-8');
    const stat = fs.statSync(claudeMdPath);
    return res.json({
      content,
      lastModified: stat.mtime.toISOString(),
      path: claudeMdPath,
    });
  } catch (err) {
    return res.status(500).json({ error: String(err) });
  }
});

// ---------------------------------------------------------------------------
// Agent skill assignment relations
// ---------------------------------------------------------------------------
const resolveAgentSkillNames = (raw: unknown): string[] => {
  try {
    return typeof raw === 'string' ? normalizeJsonArray(JSON.parse(raw)) : [];
  } catch {
    return [];
  }
};

const findSkillNameByIdentifier = (skillIdentifier: string, availableSkillNames: string[]): string | null => {
  if (!skillIdentifier) return null;

  const byName = availableSkillNames.find((name) => name === skillIdentifier);
  if (byName) return byName;

  const numericId = Number(skillIdentifier);
  if (Number.isInteger(numericId) && numericId > 0) {
    const byId = availableSkillNames.find((name) => makeStableSkillId(name) === numericId);
    if (byId) return byId;
  }

  return null;
};

const resolveExistingSkillName = async (db: ReturnType<typeof getDb>, tenantId: number, skillId: number): Promise<string | null> => {
  const row = await db.get('SELECT name FROM skills WHERE id = ? AND tenant_id = ?', skillId, tenantId) as { name: string } | undefined;
  return row?.name ?? null;
};

const getTenantSkillByName = async (db: ReturnType<typeof getDb>, tenantId: number, name: string): Promise<{ id: number; name: string } | null> => {
  return (await db.get('SELECT id, name FROM skills WHERE tenant_id = ? AND name = ?', tenantId, name) as { id: number; name: string } | undefined) ?? null;
};

const filterTenantSkillNames = async (db: ReturnType<typeof getDb>, tenantId: number, skillNames: string[]): Promise<string[]> => {
  const kept: string[] = [];
  for (const name of skillNames) {
    if (await getTenantSkillByName(db, tenantId, name)) kept.push(name);
  }
  return kept;
};

const describeTenantSkills = async (
  db: ReturnType<typeof getDb>,
  tenantId: number,
  skillNames: string[],
): Promise<Array<{ id: number; name: string }>> => {
  const described: Array<{ id: number; name: string }> = [];
  for (const name of skillNames) {
    const tenantSkill = await getTenantSkillByName(db, tenantId, name);
    described.push({ id: tenantSkill?.id ?? makeStableSkillId(name), name });
  }
  return described;
};

const materializeAgentSkills = async (
  db: ReturnType<typeof getDb>,
  agent: Record<string, unknown>,
  skillNames: string[],
): Promise<Record<string, unknown> | null> => {
  const workingDirectory = (agent.workspace_path as string | null) ?? null;
  if (!workingDirectory) return null;

  const runtimeType = (agent.runtime_type as string | null) ?? 'openclaw';
  const adapter = getSkillMaterializationAdapter(runtimeType);
  const result = adapter.materialize({
    workingDirectory,
    skillNames,
    skillsBasePath: OPENCLAW_SKILLS_PATH,
    hooksUrl: (agent.hooks_url as string | null) ?? null,
    db,
    tenantId: Number(agent.tenant_id ?? 0) || null,
  });

  return {
    ok: (await result).ok,
    adapter: adapter.adapterName,
    count: (await result).count,
    details: (await result).details,
    warnings: (await result).warnings,
    ...((await result).error ? { error: (await result).error } : {}),
  };
};

router.get('/:id/skills', async (req: Request, res: Response) => {
  try {
    const db = getDb();
    const tenantId = await resolveTenantIdFromRequest(db, req);
    const agent = await db.get('SELECT id, skill_names FROM agents WHERE id = ? AND tenant_id = ?', req.params.id, tenantId) as { id: number; skill_names: string | null } | undefined;
    if (!agent) return res.status(404).json({ error: 'Agent not found' });

    const skillNames = await filterTenantSkillNames(db, tenantId, resolveAgentSkillNames(agent.skill_names));

    return res.json({
      agent_id: agent.id,
      skills: await describeTenantSkills(db, tenantId, skillNames),
      skill_names: skillNames,
    });
  } catch (err) {
    return res.status(500).json({ error: String(err) });
  }
});

router.post('/:id/skills', async (req: Request, res: Response) => {
  try {
    const db = getDb();
    const tenantId = await resolveTenantIdFromRequest(db, req);
    const agent = await db.get('SELECT * FROM agents WHERE id = ? AND tenant_id = ?', req.params.id, tenantId) as Record<string, unknown> | undefined;
    if (!agent) return res.status(404).json({ error: 'Agent not found' });
    if ((agent.agent_kind === 'external' || agent.agent_kind === 'integration')) return res.status(400).json({ error: 'External identities do not have a managed workspace' });

    const requestedSkillName = resolveSkillNameInput(req.body?.skill_name);
    const requestedSkillId = Number.isInteger(req.body?.skill_id) ? Number(req.body.skill_id) : null;

    let skillName = requestedSkillName;
    if (!skillName && requestedSkillId) {
      skillName = await resolveExistingSkillName(db, tenantId, requestedSkillId) ?? '';
      if (!skillName) {
        return res.status(404).json({ error: `Skill with id '${requestedSkillId}' not found` });
      }
    }

    if (!skillName) {
      return res.status(400).json({ error: 'skill_name or skill_id is required' });
    }

    const tenantSkill = await getTenantSkillByName(db, tenantId, skillName);
    if (!tenantSkill) {
      return res.status(404).json({ error: `Skill '${skillName}' not found` });
    }

    const skillNames = resolveAgentSkillNames(agent.skill_names);
    if (skillNames.includes(skillName)) {
      return res.status(409).json({ error: `Skill '${skillName}' is already assigned to this agent` });
    }

    const nextSkillNames = [...skillNames, skillName].sort((a, b) => a.localeCompare(b));
    const approval = await OperatorApproval.begin(req, db, tenantId, { agents: [Number(agent.id)] });
    await db.run(`UPDATE agents SET skill_names = ? WHERE id = ?`, JSON.stringify(nextSkillNames), req.params.id);
    await approval.finish();

    return res.status(201).json({
      ok: true,
      agent_id: Number(req.params.id),
      skill: {
        id: tenantSkill.id,
        name: tenantSkill.name,
      },
      skills: await describeTenantSkills(db, tenantId, nextSkillNames),
      skill_names: nextSkillNames,
      sync: await materializeAgentSkills(db, agent, nextSkillNames),
    });
  } catch (err) {
    return res.status(500).json({ error: String(err) });
  }
});

router.delete('/:id/skills/:skillName', async (req: Request, res: Response) => {
  try {
    const db = getDb();
    const tenantId = await resolveTenantIdFromRequest(db, req);
    const agent = await db.get('SELECT * FROM agents WHERE id = ? AND tenant_id = ?', req.params.id, tenantId) as Record<string, unknown> | undefined;
    if (!agent) return res.status(404).json({ error: 'Agent not found' });
    if ((agent.agent_kind === 'external' || agent.agent_kind === 'integration')) return res.status(400).json({ error: 'External identities do not have a managed workspace' });

    const skillNames = resolveAgentSkillNames(agent.skill_names);
    const skillIdentifier = resolveSkillNameInput(req.params.skillName) || resolveSkillNameInput(req.body?.skill_name) || resolveSkillNameInput(req.body?.skill_id);
    const skillName = findSkillNameByIdentifier(skillIdentifier, skillNames);

    if (!skillIdentifier) {
      return res.status(400).json({
        error: 'skillName path param or skill_name/skill_id body field is required',
        supported_fields: ['skillName', 'skill_name', 'skill_id'],
      });
    }
    if (!skillName) {
      return res.status(404).json({ error: `Skill '${skillIdentifier}' is not assigned to this agent` });
    }

    const nextSkillNames = skillNames.filter((name) => name !== skillName);
    const approval = await OperatorApproval.begin(req, db, tenantId, { agents: [Number(agent.id)] });
    await db.run(`UPDATE agents SET skill_names = ? WHERE id = ?`, JSON.stringify(nextSkillNames), req.params.id);
    await approval.finish();

    return res.json({
      ok: true,
      agent_id: Number(req.params.id),
      removed_skill: {
        id: makeStableSkillId(skillName),
        name: skillName,
      },
      removed_skill_name: skillName,
      skills: nextSkillNames.map((name) => ({
        id: makeStableSkillId(name),
        name,
      })),
      skill_names: nextSkillNames,
      sync: await materializeAgentSkills(db, agent, nextSkillNames),
    });
  } catch (err) {
    return res.status(500).json({ error: String(err) });
  }
});

// ---------------------------------------------------------------------------
// POST /api/v1/agents/:id/skills/sync — task #644: on-demand skill materialization
//
// Triggers runtime-aware skill materialization for the agent without requiring
// a full dispatch. Useful when skills are added/removed/updated and the runtime
// workspace should be updated immediately.
//
// The adapter is selected based on the agent's runtime_type so the correct
// artifacts are created for each runtime (symlinks for claude-code/openclaw,
// no-op for remote runtimes).
// ---------------------------------------------------------------------------
router.post('/:id/skills/sync', async (req: Request, res: Response) => {
  try {
    const db = getDb();
    const tenantId = await resolveTenantIdFromRequest(db, req);
    const agent = await db.get(`SELECT * FROM agents WHERE id = ? AND tenant_id = ?`, req.params.id, tenantId) as Record<string, unknown> | undefined;
    if (!agent) return res.status(404).json({ error: 'Agent not found' });
    if ((agent.agent_kind === 'external' || agent.agent_kind === 'integration')) return res.status(400).json({ error: 'External identities do not have a managed workspace' });

    // Resolve working directory: prefer explicit body override, then workspace_path
    const bodyWorkDir = typeof (req.body as Record<string, unknown>)?.working_directory === 'string'
      ? (req.body as Record<string, unknown>).working_directory as string
      : null;
    // An override is a place skills get written to, so it obeys the workspace path policy.
    const workDirCheck = bodyWorkDir ? checkWorkspacePath(bodyWorkDir, 'working_directory') : null;
    if (workDirCheck && !workDirCheck.ok) return res.status(400).json({ error: workDirCheck.error });
    const workingDirectory = (workDirCheck?.ok ? workDirCheck.path : null) ?? (agent.workspace_path as string | null) ?? null;

    if (!workingDirectory) {
      return res.status(400).json({ error: 'Agent has no workspace_path and no working_directory was provided' });
    }

    // Resolve skill names: prefer body override (for testing), then agent record
    let skillNames: string[] = [];
    const bodySkills = (req.body as Record<string, unknown>)?.skill_names;
    if (Array.isArray(bodySkills)) {
      skillNames = bodySkills.filter((s): s is string => typeof s === 'string');
    } else if (agent.skill_names && typeof agent.skill_names === 'string') {
      try {
        const parsed = JSON.parse(agent.skill_names);
        if (Array.isArray(parsed)) {
          skillNames = parsed.filter((s): s is string => typeof s === 'string');
        }
      } catch { /* ignore */ }
    }

    const runtimeType = (agent.runtime_type as string | null) ?? 'openclaw';
    const adapter = getSkillMaterializationAdapter(runtimeType);

    let runtimeConfig: Record<string, unknown> | null = null;
    try {
      runtimeConfig = typeof agent.runtime_config === 'string'
        ? JSON.parse(agent.runtime_config as string)
        : (agent.runtime_config as Record<string, unknown> | null);
    } catch {
      runtimeConfig = null;
    }

    const result = adapter.materialize({
      workingDirectory,
      skillNames,
      skillsBasePath: OPENCLAW_SKILLS_PATH,
      hooksUrl: (agent.hooks_url as string | null) ?? null,
      runtimeConfig,
      db,
      tenantId: Number(agent.tenant_id ?? 0) || null,
    });

    return res.json({
      ok: (await result).ok,
      adapter: adapter.adapterName,
      runtime_type: runtimeType,
      working_directory: workingDirectory,
      skill_names: skillNames,
      count: (await result).count,
      details: (await result).details,
      warnings: (await result).warnings,
      ...((await result).error ? { error: (await result).error } : {}),
    });
  } catch (err) {
    return res.status(500).json({ error: String(err) });
  }
});

// ---------------------------------------------------------------------------
// POST /api/v1/agents/:id/mcp/sync — on-demand OpenClaw MCP materialization
//
// Writes the effective assigned MCP server set into the agent's parent
// workspace immediately so direct chat sessions and future OpenClaw bootstraps
// do not depend on dispatcher-side materialization.
// ---------------------------------------------------------------------------
router.post('/:id/mcp/sync', async (req: Request, res: Response) => {
  try {
    const db = getDb();
    const tenantId = await resolveTenantIdFromRequest(db, req);
    const agent = await db.get(`SELECT * FROM agents WHERE id = ? AND tenant_id = ?`, req.params.id, tenantId) as Record<string, unknown> | undefined;
    if (!agent) return res.status(404).json({ error: 'Agent not found' });
    if ((agent.agent_kind === 'external' || agent.agent_kind === 'integration')) return res.status(400).json({ error: 'External identities do not have a managed workspace' });

    const bodyWorkDir = typeof (req.body as Record<string, unknown>)?.working_directory === 'string'
      ? (req.body as Record<string, unknown>).working_directory as string
      : null;
    // An override is a place MCP bundles get written to, so it obeys the workspace path policy.
    const workDirCheck = bodyWorkDir ? checkWorkspacePath(bodyWorkDir, 'working_directory') : null;
    if (workDirCheck && !workDirCheck.ok) return res.status(400).json({ error: workDirCheck.error });
    const runtimeType = (agent.runtime_type as string | null) ?? 'openclaw';

    const forceReconcile = (req.body as Record<string, unknown>)?.force_reconcile;
    if (forceReconcile !== undefined && typeof forceReconcile !== 'boolean') {
      return res.status(400).json({ error: 'force_reconcile must be a boolean' });
    }
    const result = await syncAssignedMcpForAgent({
          db,
          agentId: Number(req.params.id),
          workingDirectory: (workDirCheck?.ok ? workDirCheck.path : null) ?? (agent.workspace_path as string | null) ?? null,
          materializeOpenClawGlobalConfig: true,
          forceReconciliation: forceReconcile === true,
        });

    if (result.skipped === 'agent_not_found') {
      return res.status(404).json({ error: result.error ?? 'Agent not found' });
    }
    if (result.skipped === 'missing_workspace') {
      return res.status(400).json({ error: result.error ?? 'Agent has no workspace_path and no working_directory was provided' });
    }

    return res.json({
      ok: result.ok,
      runtime_type: runtimeType,
      working_directory: result.workingDirectory,
      count: result.count,
      path: result.path ?? null,
      bundle_path: result.bundlePath ?? null,
      openclaw_config_path: result.openClawConfigPath ?? null,
      warnings: result.warnings,
      skipped: result.skipped ?? null,
      ...(result.error ? { error: result.error } : {}),
    });
  } catch (err) {
    return res.status(500).json({ error: String(err) });
  }
});

// ---------------------------------------------------------------------------
// POST /api/v1/agents/:id/mcp-recovery/retry — operator retry of an escalated
// tool configuration recovery. Returns at once; the recovery worker makes the
// attempts and resolves or re-escalates the incident as usual.
// ---------------------------------------------------------------------------
router.post('/:id/mcp-recovery/retry', async (req: Request, res: Response) => {
  try {
    const db = getDb();
    const tenantId = await resolveTenantIdFromRequest(db, req);
    if (!await requireAgentVisibleForTenant(db, req.params.id, tenantId)) return res.status(404).json({ error: 'Agent not found' });
    const retried = await retryMcpRecovery(db, Number(req.params.id));
    if (retried.length) return res.status(202).json({ ok: true, runtime_recovery: retried[0] });
    const current = await getAgentMcpRecovery(db, Number(req.params.id));
    return res.status(409).json({
      error: current ? 'Recovery is already in progress' : 'Agent has no open tool configuration recovery',
      code: current ? 'mcp_recovery_in_progress' : 'mcp_recovery_not_found',
      runtime_recovery: current,
    });
  } catch (err) {
    return res.status(500).json({ error: String(err) });
  }
});

// ---------------------------------------------------------------------------
// GET /api/v1/agents/:id/instances — agent-native instance list (Task #594)
// Replaces GET /api/v1/jobs/:id/instances
// ---------------------------------------------------------------------------
router.get('/:id/instances', async (req: Request, res: Response) => {
  try {
    const db = getDb();
    const tenantId = await resolveTenantIdFromRequest(db, req);
    if (!await requireAgentVisibleForTenant(db, req.params.id, tenantId)) return res.status(404).json({ error: 'Agent not found' });
    const limit = Math.min(Number(req.query.limit) || 100, 500);
    const instances = await db.all(`
      SELECT ji.*, a.job_title as job_title, a.name as agent_name,
             ia.current_stage, ia.last_agent_heartbeat_at, ia.last_meaningful_output_at,
             ia.latest_commit_hash, ia.branch_name, ia.changed_files_json, ia.changed_files_count,
             ia.summary as artifact_summary, ia.blocker_reason, ia.outcome as artifact_outcome,
             ia.stale as run_is_stale, ia.stale_at,
             ji.task_outcome,
             ji.runtime_ended_at,
             ji.runtime_completed_at,
             ji.runtime_end_success,
             ji.runtime_end_error,
             ji.runtime_end_source,
             ji.lifecycle_handoff_status,
             ji.semantic_outcome_missing,
             ji.lifecycle_outcome_posted_at
      FROM job_instances ji
      LEFT JOIN agents a ON a.id = ji.agent_id
      LEFT JOIN instance_artifacts ia ON ia.instance_id = ji.id
      WHERE ji.agent_id = ?
      ORDER BY ji.created_at DESC
      LIMIT ?
    `, req.params.id, limit);
    return res.json(instances);
  } catch (err) {
    return res.status(500).json({ error: String(err) });
  }
});

// ---------------------------------------------------------------------------
// GET /api/v1/agents/:id/routing-config — agent-native routing config (Task #594)
// Replaces GET /api/v1/routing/config/:job_id
// ---------------------------------------------------------------------------
router.get('/:id/routing-config', async (req: Request, res: Response) => {
  try {
    const db = getDb();
    const tenantId = await resolveTenantIdFromRequest(db, req);
    if (!await requireAgentVisibleForTenant(db, req.params.id, tenantId)) return res.status(404).json({ error: 'Agent not found' });
    return res.json(await getAgentRoutingConfig(db, req.params.id));
  } catch (err) {
    const status = (err as Error & { status?: number }).status ?? 500;
    return res.status(status).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// ---------------------------------------------------------------------------
// PUT /api/v1/agents/:id/routing-config — update agent routing config (Task #594)
// Replaces PUT /api/v1/routing/config/:job_id
// ---------------------------------------------------------------------------
router.put('/:id/routing-config', async (req: Request, res: Response) => {
  try {
    const db = getDb();
    const tenantId = await resolveTenantIdFromRequest(db, req);
    if (!await requireAgentVisibleForTenant(db, req.params.id, tenantId)) return res.status(404).json({ error: 'Agent not found' });
    return res.json(await updateAgentRoutingConfig(db, req.params.id, (req.body ?? {}) as Record<string, unknown>));
  } catch (err) {
    const status = (err as Error & { status?: number }).status ?? 500;
    return res.status(status).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// DELETE /api/v1/agents/:id
router.delete('/:id', async (req: Request, res: Response) => {
  try {
    const db = getDb();
    const tenantId = await resolveTenantIdFromRequest(db, req);
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ error: 'Invalid agent id' });
    }
    const agent = await db.get('SELECT * FROM agents WHERE id = ? AND tenant_id = ?', id, tenantId) as Record<string, unknown> | undefined;
    if (!agent) return res.status(404).json({ error: 'Agent not found' });

    // Idle guard — only allow deletion of idle agents
    if (agent.status !== 'idle') {
      return res.status(409).json({
        error: `Cannot delete agent while status is "${agent.status}". Wait until agent is idle.`,
      });
    }

    if (req.person && agent.agent_kind !== 'external' && agent.agent_kind !== 'integration') {
      return res.status(403).json({error: 'Deleting a managed agent also cleans up the host. Disable it here or ask the installation operator to delete it.'});
    }
    if (agent.agent_kind==='integration') return res.status(409).json({error:'Disable integrations through their own identity settings'});
    const deletion = await deleteAgentWithCleanup(db, agent);
    if (deletion.archived) {
      return res.json({
        ok: true,
        deleted: true,
        hard_deleted: false,
        archived: true,
        message: 'Agent was archived instead of hard-deleted because historical task, run, chat, or audit records still reference it.',
        dependency_counts: deletion.dependency_counts,
      });
    }

    return res.json({
      ok: true,
      deleted: true,
      hard_deleted: true,
      archived: false,
      dependency_counts: deletion.dependency_counts,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (message.includes('FOREIGN KEY constraint failed')) {
      return res.status(409).json({
        error: 'Cannot hard-delete agent because existing records still reference it. Disable or archive the agent instead.',
        detail: message,
      });
    }
    return res.status(500).json({ error: message });
  }
});

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Helpers: parse runtime_config JSON + normalize agent records
// ---------------------------------------------------------------------------

/**
 * Parse runtime_config from a raw DB row (stored as JSON string or null).
 */
export function parseAgentRuntimeConfig(agent: Record<string, unknown>): Record<string, unknown> {
  const raw = agent.runtime_config;
  const parsed = parseRuntimeConfigObject(raw) as AgentRuntimeConfigPayload;

  // agents.skill_names may arrive as a JSON string; return it as an array.
  let skillNames: string[] = [];
  const rawSkillNames = agent.skill_names;
  if (typeof rawSkillNames === 'string' && rawSkillNames) {
    try {
      const arr = JSON.parse(rawSkillNames);
      if (Array.isArray(arr)) skillNames = arr.filter((s: unknown): s is string => typeof s === 'string');
    } catch { /* ignore */ }
  }

  // Parse sort_rules JSON string
  let sortRules: string[] = [];
  const rawSortRules = agent.sort_rules;
  if (typeof rawSortRules === 'string' && rawSortRules) {
    try {
      const arr = JSON.parse(rawSortRules);
      if (Array.isArray(arr)) sortRules = arr.filter((s: unknown): s is string => typeof s === 'string');
    } catch { /* ignore */ }
  }

  // Do not default runtime_type to 'openclaw' in API responses — surface the actual stored value
  // so callers can distinguish "explicitly set to openclaw" from "never configured".
  // The dispatcher falls back to openclaw internally; the API should be honest about the stored value.
  const legacyRepoConfig = normalizeRepoConfig({
    repo_path: agent.repo_path,
    repo_url: agent.repo_url,
    repo_access_mode: agent.repo_access_mode,
  });
  const effectiveRepoConfig = resolveRepoConfig({
    agent: legacyRepoConfig,
  });

  const canonicalJobInstructions = getStoredJobInstructions(agent) || null;

  const result: Record<string, unknown> = {
    ...agent,
    runtime_type: (agent.agent_kind === 'external' || agent.agent_kind === 'integration') ? agent.runtime_type ?? null : agent.runtime_type ?? 'openclaw',
    runtime_config: parsed,
    skill_names: skillNames,
    sort_rules: sortRules,
    repo_path: effectiveRepoConfig.repo_path,
    repo_url: effectiveRepoConfig.repo_url,
    repo_access_mode: effectiveRepoConfig.repo_access_mode,
    repo_config_source: effectiveRepoConfig.repo_config_source,
    legacy_repo_path: legacyRepoConfig.repo_path,
    legacy_repo_url: legacyRepoConfig.repo_url,
    legacy_repo_access_mode: legacyRepoConfig.repo_access_mode,
    job_instructions: canonicalJobInstructions,
  };
  // Remove deprecated fields from API responses. job_title remains in the DB
  // only as legacy compatibility for old logs/migrations and is not active
  // agent configuration.
  delete result.dispatch_mode;
  delete result.job_title;
  // Task #605: agents are project-scoped. The DB column may exist as a
  // legacy/internal migration artifact, but API consumers should use routing
  // rules for workflow-specific dispatch.
  delete result.workflow_id;
  return result;
}

/**
 * Parse an array of raw DB rows, normalizing runtime fields on each.
 */
function parseAgents(agents: unknown[]): Record<string, unknown>[] {
  return (agents as Record<string, unknown>[]).map(parseAgentRuntimeConfig);
}

export default router;
