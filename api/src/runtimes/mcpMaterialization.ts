import {isHostedMcpTransport, resolvePublishedRows} from '../domains/execution/authority';
import { stableJson } from './openclaw/stableJson';
import {
  pinMcpRunIdentity, pinMcpRunIdentityFile, runIdentityFromEnv, writeRunIdentityFile, type AgentRunIdentity,
} from '../lib/agentRunIdentity';
import { openClawBundleRevision } from './openclaw/mcpAdmission';
import { createHash, randomUUID } from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { ensureMaterializedMcpApiKeyForAgent } from '../lib/mcpApiAuth';
import { runMaintenanceCommand, serializeOpenClawMaintenance } from './openclaw/maintenanceCommand';
import { assertRecoveryActive } from '../lib/mcpRecovery';
import { reconcileOpenClawMcp } from '../services/openclawMcpReconciliation';
import { parseAgentSessionKey, resolveRuntimeAgentSlug } from '../lib/sessionKeys';
import { fetchEffectiveAgentMcpRows, findAgentIdsWithEffectiveMcpServer } from '../domains/teams/effectiveCapabilities';
import { type Db } from "../db/adapter/types";
import { tableExists as sharedTableExists, columnExists as sharedColumnExists, tableColumns as sharedTableColumns, indexExists as sharedIndexExists } from "../db/introspection";

const MANAGED_KEYS_FIELD = 'agentHqManagedMcpServers';
const HERMES_MANAGED_KEYS_FIELD = 'agent_hq_managed_mcp_servers';
const HERMES_MCP_SERVERS_FIELD = 'mcp_servers';
const OPENCLAW_MCP_BUNDLE_ID = 'agent-hq-mcp';
const OPENCLAW_MCP_BUNDLE_DIR = path.join('.openclaw', 'extensions', OPENCLAW_MCP_BUNDLE_ID);
const OPENCLAW_MCP_BUNDLE_MANIFEST_PATH = path.join('.claude-plugin', 'plugin.json');
const OPENCLAW_AGENT_SCOPED_SERVER_SEPARATOR = '__agent-';
const AGENT_HQ_API_KEY_SERVER_SLUGS = new Set(['agent-hq', 'dev-environment-lease-manager']);
const FAIL_CLOSED_MCP_TOOL_INCLUDE = '__agent_hq_no_allowed_mcp_tools__';

/** Stable workspace identity prevents config-wide discovery from merging different agents. */
export function openClawMcpBundleId(workingDirectory: string): string {
  return `agent-hq-mcp-${createHash('sha256').update(path.resolve(workingDirectory)).digest('hex').slice(0, 16)}`;
}

/** Outside the bundle directory, so rewriting it per dispatch is not a plugin change. */
export function openClawRunIdentityPath(workingDirectory: string): string {
  return path.join(path.resolve(workingDirectory), '.agent-hq', 'mcp-run-identity.json');
}

export function openClawMcpServerPrefix(workingDirectory: string): string {
  return `ahq-${createHash('sha256').update(path.resolve(workingDirectory)).digest('hex').slice(0, 10)}-`;
}

export function openClawMcpServerName(workingDirectory: string, name: string): string {
  // Stay below OpenClaw's 30-character server prefix limit. Long slugs used
  // to truncate the agent suffix, defeating namespace-based isolation.
  return openClawMcpServerPrefix(workingDirectory) + createHash('sha256').update(name).digest('hex').slice(0, 12);
}

function writeJsonIfChanged(filePath: string, value: unknown): boolean {
  const next = `${JSON.stringify(value, null, 2)}\n`;
  try { if (stableJson(JSON.parse(fs.readFileSync(filePath, 'utf8'))) === stableJson(value)) return false; }
  catch (error) { if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const temporary = `${filePath}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, next, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(temporary, filePath);
  } finally { if (fs.existsSync(temporary)) fs.unlinkSync(temporary); }
  return true;
}

interface AgentMcpRow {
  assignment_id: number;
  slug: string;
  transport?: string | null;
  command: string | null;
  args: string | null;
  env: string | null;
  cwd: string | null;
  /** Hosted servers only: the endpoint, its headers (credential merged in), and run-identity forwarding. */
  url?: string | null;
  headers?: string | null;
  forward_run_identity?: number | boolean | null;
  overrides: string | null;
}

interface AgentWorkspaceRow {
  id: number;
  name: string | null;
  role: string | null;
  session_key: string | null;
  openclaw_agent_id: string | null;
  runtime_type: string | null;
  workspace_path: string | null;
}

async function tableHasColumn(db: Db, table: string, column: string): Promise<boolean> {
    return await sharedColumnExists(db, table, column);
}

export interface McpMaterializationResult {
  ok: boolean;
  count: number;
  path: string;
  bundlePath: string;
  bundlePluginId?: string;
  bundleRevision?: string;
  changed?: boolean;
  openClawConfigPath: string;
  serverNames: string[];
  warnings: string[];
  error?: string;
}

export interface HermesMcpMaterializationResult {
  ok: boolean;
  count: number;
  path: string;
  serverNames: string[];
  warnings: string[];
  error?: string;
}

export interface AgentMcpSyncResult {
  agentId: number;
  runtimeType: string;
  workingDirectory: string | null;
  ok: boolean;
  count: number;
  serverNames: string[];
  warnings: string[];
  path?: string;
  bundlePath?: string;
  bundlePluginId?: string;
  bundleRevision?: string;
  changed?: boolean;
  openClawConfigPath?: string;
  error?: string;
  skipped?: 'agent_not_found' | 'missing_workspace' | 'unsupported_runtime' | 'shared_workspace';
}

export interface OpenClawPluginRegistryRefreshResult {
  ok: boolean;
  command: string;
  args: string[];
  status?: number | null;
  signal?: NodeJS.Signals | null;
  stdout?: string;
  stderr?: string;
  error?: string;
  skipped?: boolean;
}

type OpenClawPluginRegistryRefreshFn = (context: {
  agentId?: number;
  mcpServerId?: number;
  workingDirectory?: string | null;
  materializedCount: number;
}) => Promise<OpenClawPluginRegistryRefreshResult> | OpenClawPluginRegistryRefreshResult;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseJsonRecord(value: string | null | undefined): Record<string, unknown> {
  if (!value) return {};
  try {
    const parsed = JSON.parse(value);
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function parseStringArray(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const normalized = value
    .filter((entry): entry is string => typeof entry === 'string')
    .map(entry => entry.trim())
    .filter(Boolean);
  return normalized.length === value.length ? normalized : null;
}

const ASSIGNMENT_TOOL_ALLOWLIST_FIELDS = [
  'allowed_tools',
  'allowedTools',
  'allowed_tool_names',
  'allowedToolNames',
  'tool_allowlist',
  'toolAllowlist',
  'mcp_tool_allowlist',
  'mcpToolAllowlist',
  'include_tools',
  'includeTools',
];

interface AssignmentToolAllowlist {
  configured: boolean;
  tools: string[];
  malformed: boolean;
}

function readAssignmentToolAllowlist(overrides: Record<string, unknown>): AssignmentToolAllowlist {
  for (const field of ASSIGNMENT_TOOL_ALLOWLIST_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(overrides, field)) continue;
    const parsed = parseStringArray(overrides[field]);
    return {
      configured: true,
      tools: parsed ?? [],
      malformed: parsed === null,
    };
  }

  if (isRecord(overrides.toolFilter) && Object.prototype.hasOwnProperty.call(overrides.toolFilter, 'include')) {
    const parsed = parseStringArray(overrides.toolFilter.include);
    return {
      configured: true,
      tools: parsed ?? [],
      malformed: parsed === null,
    };
  }

  return { configured: false, tools: [], malformed: false };
}

function stripAssignmentToolAllowlistOverrides(overrides: Record<string, unknown>): Record<string, unknown> {
  const next = { ...overrides };
  for (const field of ASSIGNMENT_TOOL_ALLOWLIST_FIELDS) delete next[field];
  if (isRecord(next.toolFilter)) {
    const { include: _include, ...rest } = next.toolFilter;
    if (Object.keys(rest).length > 0) next.toolFilter = rest;
    else delete next.toolFilter;
  }
  return next;
}

function shouldFailClosedWithoutAssignmentToolAllowlist(row: AgentMcpRow): boolean {
  return !AGENT_HQ_API_KEY_SERVER_SLUGS.has(row.slug);
}

function applyAssignmentToolAllowlist(
  merged: Record<string, unknown>,
  row: AgentMcpRow,
  allowlist: AssignmentToolAllowlist,
): Record<string, unknown> {
  if (!allowlist.configured && !shouldFailClosedWithoutAssignmentToolAllowlist(row)) return merged;

  const existingToolFilter = isRecord(merged.toolFilter) ? merged.toolFilter : {};
  const allowedTools = allowlist.configured && !allowlist.malformed ? Array.from(new Set(allowlist.tools)).sort() : [];
  const include = allowedTools.length > 0 ? allowedTools : [FAIL_CLOSED_MCP_TOOL_INCLUDE];
  const launch = { ...merged };
  delete launch.enforce_tool_allowlist;
  return {
    ...launch,
    toolFilter: {
      ...existingToolFilter,
      include,
    },
    agentHqAssignment: {
      id: row.assignment_id,
      mcpServerSlug: row.slug,
      toolAllowlist: {
        source: allowlist.configured ? 'assignment_override' : 'missing_assignment_override',
        malformed: allowlist.malformed,
        count: allowedTools.length,
        tools: allowedTools,
      },
    },
  };
}

function parseJsonStringArray(value: string | null | undefined): string[] | undefined {
  if (!value) return undefined;
  try {
    const parsed = JSON.parse(value);
    if (!Array.isArray(parsed)) return undefined;
    return parsed
      .filter((entry): entry is string => typeof entry === 'string')
      .map(entry => entry.trim())
      .filter(Boolean);
  } catch {
    return undefined;
  }
}

function parseJsonStringMap(value: string | null | undefined): Record<string, string> | undefined {
  if (!value) return undefined;
  try {
    const parsed = JSON.parse(value);
    if (!isRecord(parsed)) return undefined;
    return Object.fromEntries(
      Object.entries(parsed)
        .filter(([, entry]) => typeof entry === 'string')
        .map(([key, entry]) => [key, String(entry)]),
    );
  } catch {
    return undefined;
  }
}

function extractServerMap(raw: unknown): Record<string, Record<string, unknown>> {
  if (!isRecord(raw)) return {};
  const nested = isRecord(raw.mcpServers)
    ? raw.mcpServers
    : isRecord(raw.servers)
      ? raw.servers
      : raw;
  if (!isRecord(nested)) return {};
  return Object.fromEntries(
    Object.entries(nested)
      .filter(([, value]) => isRecord(value))
      .map(([key, value]) => [key, { ...(value as Record<string, unknown>) }]),
  );
}

function resolveOpenClawConfigPath(): string {
  return process.env.OPENCLAW_CONFIG_PATH
    ?? path.join(process.env.HOME ?? os.homedir(), '.openclaw', 'openclaw.json');
}

export async function refreshOpenClawPluginRegistry(context: {
  agentId?: number;
  mcpServerId?: number;
  workingDirectory?: string | null;
  materializedCount: number;
}): Promise<OpenClawPluginRegistryRefreshResult> {
  const command = process.env.OPENCLAW_BIN?.trim() || 'openclaw';
  const args = ['plugins', 'registry', '--refresh'];
  if (process.env.AGENT_HQ_DISABLE_OPENCLAW_PLUGIN_REGISTRY_REFRESH === '1') {
    return { ok: true, command, args, skipped: true };
  }
  return serializeOpenClawMaintenance(resolveOpenClawConfigPath(), () => runMaintenanceCommand({
    command, args, cwd: context.workingDirectory ?? undefined, timeoutMs: 60_000,
  }));
}

function appendRegistryRefreshFailure(
  result: McpMaterializationResult | AgentMcpSyncResult,
  refreshResult: OpenClawPluginRegistryRefreshResult,
  context: string,
): void {
  const command = [refreshResult.command, ...refreshResult.args].join(' ');
  const details = [
    refreshResult.error,
    refreshResult.stderr ? `stderr: ${refreshResult.stderr}` : null,
    refreshResult.stdout ? `stdout: ${refreshResult.stdout}` : null,
    refreshResult.status !== undefined && refreshResult.status !== null ? `status: ${refreshResult.status}` : null,
    refreshResult.signal ? `signal: ${refreshResult.signal}` : null,
  ].filter(Boolean).join('; ');
  const message = `[mcp-materialization] OpenClaw plugin registry refresh failed after ${context}; command: ${command}; ${details || 'unknown error'}`;
  result.ok = false;
  result.error = message;
  result.warnings.push(message);
  console.warn(message);
}

function readJsonRecordFile(filePath: string): { ok: true; value: Record<string, unknown> } | { ok: false; error: string } {
  if (!fs.existsSync(filePath)) return { ok: true, value: {} };
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!isRecord(parsed)) return { ok: false, error: `${filePath} is not a JSON object` };
    return { ok: true, value: parsed };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

function extractOpenClawMcpServers(rawConfig: Record<string, unknown>): Record<string, Record<string, unknown>> {
  const mcp = isRecord(rawConfig.mcp) ? rawConfig.mcp : {};
  const servers = isRecord(mcp.servers) ? mcp.servers : {};
  return Object.fromEntries(
    Object.entries(servers)
      .filter(([, value]) => isRecord(value))
      .map(([key, value]) => [key, { ...(value as Record<string, unknown>) }]),
  );
}

function openClawScopedMcpServerName(slug: string, agentId: number): string {
  return `${slug}${OPENCLAW_AGENT_SCOPED_SERVER_SEPARATOR}${agentId}`;
}

function openClawScopedMcpServerSlugForAgent(name: string, agentId: number): string | null {
  const suffix = `${OPENCLAW_AGENT_SCOPED_SERVER_SEPARATOR}${agentId}`;
  if (!name.endsWith(suffix)) return null;
  const slug = name.slice(0, -suffix.length).trim();
  return slug || null;
}

function isAgentHqManagedOpenClawScopedMcpServerNameForAgent(name: string, agentId: number): boolean {
  const slug = openClawScopedMcpServerSlugForAgent(name, agentId);
  return Boolean(slug && AGENT_HQ_API_KEY_SERVER_SLUGS.has(slug));
}

function extractOpenClawScopedServersForAgent(
  rawConfig: Record<string, unknown>,
  agentId: number,
): Record<string, Record<string, unknown>> {
  const servers = extractOpenClawMcpServers(rawConfig);
  const scoped: Record<string, Record<string, unknown>> = {};
  for (const [name, server] of Object.entries(servers)) {
    const slug = openClawScopedMcpServerSlugForAgent(name, agentId);
    if (slug && AGENT_HQ_API_KEY_SERVER_SLUGS.has(slug)) scoped[name] = server;
  }
  return scoped;
}

function resolveOpenClawAgentSlug(agent: AgentWorkspaceRow): string {
  return resolveRuntimeAgentSlug(agent) ?? `agent-${agent.id}`;
}

function resolveFsPathOrNull(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? path.resolve(trimmed) : null;
}

const OPENCLAW_DEFAULT_AGENT_ID = 'main';

function normalizeOpenClawAgentId(value: string | null | undefined): string {
  const trimmed = (value ?? '').trim().toLowerCase();
  if (!trimmed) return OPENCLAW_DEFAULT_AGENT_ID;
  return trimmed
    .replace(/[^a-z0-9_.-]+/g, '-')
    .replace(/^-+/, '')
    .replace(/-+$/, '')
    .slice(0, 64) || OPENCLAW_DEFAULT_AGENT_ID;
}

function expandHomePath(value: string): string {
  if (value === '~') return os.homedir();
  if (value.startsWith('~/')) return path.join(os.homedir(), value.slice(2));
  return value;
}

interface OpenClawConfiguredAgent {
  id: string;
  workspace: string | null;
  isDefault: boolean;
}

function configuredAgentEntries(rawConfig: Record<string, unknown>): Array<{ id: string; entry: Record<string, unknown> }> {
  const agents = isRecord(rawConfig.agents) ? rawConfig.agents : {};
  // OpenClaw 2026.9 migrates agents.list to the keyed agents.entries shape.
  if (isRecord(agents.entries)) return Object.entries(agents.entries).filter(([, entry]) => isRecord(entry))
    .map(([id, entry]) => ({ id: normalizeOpenClawAgentId(id), entry: entry as Record<string, unknown> }));
  return (Array.isArray(agents.list) ? agents.list : []).filter(isRecord)
    .map(entry => ({ id: normalizeOpenClawAgentId(typeof entry.id === 'string' ? entry.id : null), entry }));
}

function listOpenClawConfiguredAgents(rawConfig: Record<string, unknown>): OpenClawConfiguredAgent[] {
  return configuredAgentEntries(rawConfig).map(({ id, entry }) => ({
    id, workspace: typeof entry.workspace === 'string' && entry.workspace.trim() ? entry.workspace.trim() : null,
    isDefault: entry.default === true,
  }));
}

export interface OpenClawWorkspaceResolution {
  /** Workspace dir OpenClaw bundle discovery scans for this agent id, or null when no config exists. */
  workspaceDir: string | null;
  /** True when the agent id has its own entry in the OpenClaw `agents.list`. */
  configured: boolean;
  /** True when the global OpenClaw config file exists and parsed. */
  configAvailable: boolean;
  /** Other OpenClaw agent ids whose resolved workspace is the same directory. */
  sharedWithAgentIds: string[];
}

/**
 * resolveOpenClawWorkspaceForAgentSlug — mirror of OpenClaw's
 * resolveAgentWorkspaceDir() so the MCP bundle is materialized into the exact
 * directory OpenClaw bundle discovery scans for the dispatched agent id:
 * the agent's configured `workspace`, else `agents.defaults.workspace/<id>`,
 * else `<state dir>/workspace-<id>`.
 */
export function resolveOpenClawWorkspaceForAgentSlug(
  agentSlug: string,
  configPath = resolveOpenClawConfigPath(),
): OpenClawWorkspaceResolution {
  const unavailable: OpenClawWorkspaceResolution = {
    workspaceDir: null,
    configured: false,
    configAvailable: false,
    sharedWithAgentIds: [],
  };
  if (!fs.existsSync(configPath)) return unavailable;
  const parsed = readJsonRecordFile(configPath);
  if (!parsed.ok) return unavailable;

  const agents = listOpenClawConfiguredAgents(parsed.value);
  const id = normalizeOpenClawAgentId(agentSlug);
  const stateDir = resolveFsPathOrNull(process.env.OPENCLAW_STATE_DIR) ?? path.dirname(path.resolve(configPath));
  const agentsRecord: Record<string, unknown> = isRecord(parsed.value.agents) ? parsed.value.agents : {};
  const defaultsRecord: Record<string, unknown> = isRecord(agentsRecord.defaults) ? agentsRecord.defaults : {};
  const defaultsWorkspace = typeof defaultsRecord.workspace === 'string' && defaultsRecord.workspace.trim()
    ? path.resolve(expandHomePath(defaultsRecord.workspace.trim()))
    : null;
  const defaultAgentId = agents.find((agent) => agent.isDefault)?.id
    ?? agents[0]?.id
    ?? OPENCLAW_DEFAULT_AGENT_ID;

  const resolveForId = (agentId: string, configuredWorkspace: string | null): string => {
    if (configuredWorkspace) return path.resolve(expandHomePath(configuredWorkspace));
    if (agentId === defaultAgentId) return defaultsWorkspace ?? path.join(stateDir, 'workspace');
    if (defaultsWorkspace) return path.join(defaultsWorkspace, agentId);
    return path.join(stateDir, `workspace-${agentId}`);
  };

  const entry = agents.find((agent) => agent.id === id);
  const workspaceDir = resolveForId(id, entry?.workspace ?? null);
  const sharedWithAgentIds = agents
    .filter((agent) => agent.id !== id)
    .filter((agent) => resolveForId(agent.id, agent.workspace) === workspaceDir)
    .map((agent) => agent.id);

  return {
    workspaceDir,
    configured: Boolean(entry),
    configAvailable: true,
    sharedWithAgentIds,
  };
}

/**
 * Candidate OpenClaw agent ids for an Agent HQ agent, most authoritative
 * first. The dispatch-time routing slug always wins because it is the id the
 * OpenClaw gateway parses out of the routed `agent:<slug>:run:*` session key.
 */
function buildOpenClawAgentSlugCandidates(
  agent: AgentWorkspaceRow,
  dispatchAgentSlug?: string | null,
): string[] {
  const parsed = parseAgentSessionKey(agent.session_key);
  const candidates = [
    dispatchAgentSlug,
    agent.openclaw_agent_id,
    parsed?.agentNameSlug,
    parsed?.runtimeSlug,
  ];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const candidate of candidates) {
    const trimmed = typeof candidate === 'string' ? candidate.trim() : '';
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

/**
 * ensureOpenClawMcpWorkspaceBundleEnabled — one-time trust grant for the
 * Agent HQ workspace bundle plugin (`agent-hq-mcp`).
 *
 * OpenClaw disables workspace-origin plugins by default because bundles can
 * spawn MCP server subprocesses, so the bundle Agent HQ materializes into
 * each agent workspace is only discovered once the plugin id is enabled in
 * the global OpenClaw config (`plugins.entries['agent-hq-mcp'].enabled`).
 *
 * Enabling the plugin rewrites the shared OpenClaw config and can trigger a
 * plugin-registry refresh, so this only runs when a workspace bundle is
 * materialized (provisioning/MCP sync) — never at API boot, where it would
 * pre-seed an entry OpenClaw flags as stale before any bundle exists.
 * Idempotent: a no-op once enabled.
 */
export function ensureOpenClawMcpWorkspaceBundleEnabled(configPath = resolveOpenClawConfigPath(), pluginId = OPENCLAW_MCP_BUNDLE_ID): {
  ok: boolean;
  changed: boolean;
  path: string;
  error?: string;
} {
  if (!fs.existsSync(configPath)) {
    // OpenClaw is not provisioned on this host. Never create a global config
    // just to register the workspace bundle plugin.
    return { ok: true, changed: false, path: configPath };
  }

  let rawConfig: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    if (!isRecord(parsed)) {
      return { ok: false, changed: false, path: configPath, error: 'OpenClaw config is not a JSON object' };
    }
    rawConfig = parsed;
  } catch (err) {
    return {
      ok: false,
      changed: false,
      path: configPath,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  const plugins = isRecord(rawConfig.plugins) ? { ...rawConfig.plugins } : {};
  const entries = isRecord(plugins.entries) ? { ...plugins.entries } : {};
  const existingEntry = isRecord(entries[pluginId])
    ? entries[pluginId] as Record<string, unknown>
    : {};

  const before = JSON.stringify(rawConfig);
  // The gateway inventory includes all workspace bundles. A unique plugin ID
  // needs an agent policy too; workspace location alone is not an access gate.
  const configuredAgents = listOpenClawConfiguredAgents(rawConfig);
  const workspaceById = new Map(configuredAgents.map(agent => [agent.id, resolveOpenClawWorkspaceForAgentSlug(agent.id, configPath).workspaceDir]));
  const policyPath = path.join(path.dirname(configPath), '.agent-hq-mcp-policy.json');
  const previousPolicy = readJsonRecordFile(policyPath);
  if (!previousPolicy.ok) return { ok: false, changed: false, path: configPath, error: previousPolicy.error };
  const nextPolicy: Record<string, string[]> = {};
  const agentEntries = configuredAgentEntries(rawConfig);
  const allPrefixes = Array.from(new Set(Array.from(workspaceById.values()).filter((value): value is string => Boolean(value)).map(openClawMcpServerPrefix)));
  for (const { id, entry } of agentEntries) {
    const workspace = workspaceById.get(id);
    const ownPrefix = workspace ? openClawMcpServerPrefix(workspace) : null;
    const managedDenials = allPrefixes.filter(prefix => prefix !== ownPrefix).map(prefix => `${prefix}*`).sort();
    const prior = Array.isArray(previousPolicy.value[id]) ? previousPolicy.value[id] as string[] : [];
    const agentTools = isRecord(entry.tools) ? { ...entry.tools } : {};
    const existingDenials = Array.isArray(agentTools.deny) ? agentTools.deny.filter((value): value is string => typeof value === 'string') : [];
    const denials = Array.from(new Set([...existingDenials.filter(value => !prior.includes(value)), ...managedDenials]));
    if (denials.length) agentTools.deny = denials;
    else delete agentTools.deny;
    if (Object.keys(agentTools).length) entry.tools = agentTools;
    else delete entry.tools;
    nextPolicy[id] = managedDenials;
  }

  entries[pluginId] = { ...existingEntry, enabled: true };
  plugins.entries = entries;
  if (Array.isArray(plugins.allow) && !plugins.allow.includes(pluginId)) plugins.allow = [...plugins.allow, pluginId];
  rawConfig.plugins = plugins;

  try {
    const changed = JSON.stringify(rawConfig) !== before && writeJsonIfChanged(configPath, rawConfig);
    writeJsonIfChanged(policyPath, nextPolicy);
    return { ok: true, changed, path: configPath };
  } catch (err) {
    return {
      ok: false,
      changed: false,
      path: configPath,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

function readStringEnvValue(env: unknown, key: string): string | null {
  if (!isRecord(env)) return null;
  const value = env[key];
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

/** Whether this slug is a server Agent HQ authenticates itself, with a key it issues the agent. */
export function isAgentHqKeyServerSlug(slug: string): boolean {
  return AGENT_HQ_API_KEY_SERVER_SLUGS.has(slug);
}

function bearerToken(headers: unknown): string | null {
  if (!isRecord(headers)) return null;
  for (const [name, value] of Object.entries(headers)) {
    if (name.toLowerCase() !== 'authorization' || typeof value !== 'string') continue;
    const match = value.match(/^Bearer\s+(\S+)\s*$/i);
    if (match) return match[1];
  }
  return null;
}

/**
 * The Agent HQ key an earlier materialization gave an Agent HQ server, in any shape this module
 * writes: a credential snapshot `{env: {AGENT_HQ_MCP_API_KEY}}`, the gateway around a stdio server
 * (the key is in the upstream's env), or the gateway around a hosted one (an Authorization header).
 * Reusing it keeps every run of an agent on one key instead of issuing a new key per run.
 */
export function materializedAgentHqApiKey(server: Record<string, unknown> | undefined): string | null {
  if (!server) return null;
  const env = isRecord(server.env) ? server.env : {};
  const direct = readStringEnvValue(env, 'AGENT_HQ_MCP_API_KEY');
  if (direct) return direct;
  if (typeof env.AGENT_HQ_MCP_UPSTREAM !== 'string') return null;
  let upstream: unknown;
  try { upstream = JSON.parse(env.AGENT_HQ_MCP_UPSTREAM); } catch { return null; }
  if (!isRecord(upstream)) return null;
  return readStringEnvValue(upstream.env, 'AGENT_HQ_MCP_API_KEY') ?? bearerToken(upstream.headers);
}

async function materializedAgentKey(params: {
  db: Db;
  agentId: number;
  existingServer?: Record<string, unknown>;
  resolveAgentApiKey?: (existingApiKey: string | null, name: string) => Promise<string>;
}): Promise<string> {
  const existingApiKey = materializedAgentHqApiKey(params.existingServer);
  return params.resolveAgentApiKey
    ? params.resolveAgentApiKey(existingApiKey, 'Agent HQ MCP materialized key')
    : (await ensureMaterializedMcpApiKeyForAgent({
      db: params.db,
      agentId: params.agentId,
      existingApiKey,
      name: 'Agent HQ MCP materialized key',
    })).apiKey;
}

async function buildDesiredServerConfig(
  row: AgentMcpRow,
  params: {
    db: Db;
    agentId: number;
    existingServer?: Record<string, unknown>;
    resolveAgentApiKey?: (existingApiKey: string | null, name: string) => Promise<string>;
  },
): Promise<Record<string, unknown> | null> {
  if (isHostedMcpTransport(row.transport)) {
    if (!row.url || !row.url.trim()) return null;
    const rawOverrides = parseJsonRecord(row.overrides);
    const headers = parseJsonStringMap(row.headers ?? null) ?? {};
    let forwardRunIdentity = row.forward_run_identity === true || Number(row.forward_run_identity) === 1;
    if (AGENT_HQ_API_KEY_SERVER_SLUGS.has(row.slug)) {
      // Agent HQ's own server, served over HTTP (/mcp): it authenticates as the agent with the key
      // Agent HQ issued it, as the stdio server does, and always learns which run is calling.
      // Activity checks and run-scoped permissions depend on that identity.
      for (const name of Object.keys(headers)) {
        if (['authorization', 'x-api-key'].includes(name.toLowerCase())) delete headers[name];
      }
      headers.Authorization = `Bearer ${await materializedAgentKey(params)}`;
      forwardRunIdentity = true;
    }
    const hosted: Record<string, unknown> = {
      transport: row.transport,
      url: row.url.trim(),
      headers,
      forwardRunIdentity,
    };
    return applyAssignmentToolAllowlist(hosted, row, readAssignmentToolAllowlist(rawOverrides));
  }
  if (!row.command || !row.command.trim()) return null;

  const baseConfig: Record<string, unknown> = {
    command: row.command.trim(),
  };

  const args = parseJsonStringArray(row.args);
  if (args && args.length > 0) baseConfig.args = args;

  const env = parseJsonStringMap(row.env);
  if (env && Object.keys(env).length > 0) baseConfig.env = env;

  if (row.cwd && row.cwd.trim()) baseConfig.cwd = row.cwd.trim();

  const rawOverrides = parseJsonRecord(row.overrides);
  const allowlist = readAssignmentToolAllowlist(rawOverrides);
  const overrides = stripAssignmentToolAllowlistOverrides(rawOverrides);
  const merged = { ...baseConfig, ...overrides };

  const baseEnv = isRecord(baseConfig.env) ? baseConfig.env as Record<string, string> : {};
  const overrideEnv = isRecord(overrides.env) ? overrides.env as Record<string, unknown> : {};
  if (Object.keys(baseEnv).length > 0 || Object.keys(overrideEnv).length > 0) {
    merged.env = Object.fromEntries(
      [...Object.entries(baseEnv), ...Object.entries(overrideEnv)]
        .filter(([, value]) => typeof value === 'string')
        .map(([key, value]) => [key, String(value)]),
    );
  }

  if (AGENT_HQ_API_KEY_SERVER_SLUGS.has(row.slug)) {
    const apiKey = await materializedAgentKey(params);
    const env = isRecord(merged.env) ? { ...(merged.env as Record<string, unknown>) } : {};
    if (row.slug === 'agent-hq') {
      delete env.AGENT_HQ_MCP_TOOL_PROFILE;
      delete env.AGENT_HQ_MCP_HTTP_TOOL_PROFILE;
    }
    env.AGENT_HQ_MCP_API_KEY = apiKey;
    merged.env = Object.fromEntries(
      Object.entries(env)
        .filter(([, value]) => typeof value === 'string')
        .map(([envKey, value]) => [envKey, String(value)]),
    );
  }

  return applyAssignmentToolAllowlist(merged, row, allowlist);
}

export async function fetchAssignedMcpServers(
  db: Db,
  agentId: number,
  existingServers: Record<string, Record<string, unknown>> = {},
): Promise<Record<string, Record<string, unknown>>> {
  // Union of the agent's own assignments and its teams'; see
  // domains/teams/effectiveCapabilities.ts. Tenant scoping is unconditional there rather than
  // probed per call: the migration gate guarantees both tenant_id columns exist.
  const rows = await resolvePublishedRows(db,agentId,'mcp_server',await fetchEffectiveAgentMcpRows(db, agentId)) as unknown as AgentMcpRow[];

  let sharedAgentApiKey: string | null = null;
  const resolveAgentApiKey = async (existingApiKey: string | null, name: string): Promise<string> => {
    if (existingApiKey) {
      const key = await ensureMaterializedMcpApiKeyForAgent({ db, agentId, existingApiKey, name });
      sharedAgentApiKey = key.apiKey;
      return key.apiKey;
    }
    if (sharedAgentApiKey) {
      const key = await ensureMaterializedMcpApiKeyForAgent({ db, agentId, existingApiKey: sharedAgentApiKey, name });
      sharedAgentApiKey = key.apiKey;
      return key.apiKey;
    }
    const key = await ensureMaterializedMcpApiKeyForAgent({ db, agentId, name });
    sharedAgentApiKey = key.apiKey;
    return key.apiKey;
  };

  // Sequential on purpose: resolveAgentApiKey mutates sharedAgentApiKey and may mint
  // an API key, so concurrent resolution could create duplicate keys per agent.
  const entries: Array<[string, Record<string, unknown>]> = [];
  for (const row of rows) {
    const scopedName = openClawScopedMcpServerName(row.slug, agentId);
    const config = await buildDesiredServerConfig(row, {
      db,
      agentId,
      existingServer: existingServers[scopedName] ?? existingServers[row.slug],
      resolveAgentApiKey,
    });
    if (config !== null) {
      const filter=isRecord(config.toolFilter)&&Array.isArray(config.toolFilter.include)?config.toolFilter.include:null;
      // The runtime always launches the gateway over stdio; the gateway reaches the server either by
      // spawning its command or by connecting to its URL.
      const upstream=typeof config.url==='string'
        ?{transport:config.transport,url:config.url,headers:config.headers??{},forwardRunIdentity:config.forwardRunIdentity===true,allowedTools:filter}
        :typeof config.command==='string'
          ?{command:config.command,args:config.args??[],cwd:config.cwd,env:config.env??{},allowedTools:filter}
          :null;
      if(!upstream)throw new Error('Only approved stdio or hosted MCP launches are supported.');
      entries.push([scopedName,{
        command:process.execPath,args:[path.resolve(__dirname,'../bin/mcp-tool-gateway.js')],
        toolFilter:config.toolFilter,
        agentHqAssignment:config.agentHqAssignment,
        env:{AGENT_HQ_MCP_UPSTREAM:JSON.stringify(upstream),AGENT_HQ_EXECUTION_API_KEY:await resolveAgentApiKey(null,'MCP execution broker'),AGENT_HQ_EXECUTION_SERVER_ID:String((row as any).mcp_server_id),AGENT_HQ_EXECUTION_REVISION_ID:String((row as any).execution_revision_id),AGENT_HQ_INTERNAL_BASE_URL:process.env.AGENT_HQ_INTERNAL_BASE_URL??'http://127.0.0.1:3501'},
      }]);
    }
  }
  return Object.fromEntries(entries);
}

function scopeOpenClawMcpServerToCodexAgent(
  server: Record<string, unknown>,
  agentSlug: string,
): Record<string, unknown> {
  const codex = isRecord(server.codex) ? { ...server.codex } : {};
  codex.agents = [agentSlug];
  return {
    ...server,
    codex,
  };
}

export function materializeOpenClawGlobalMcpConfig(params: {
  agentId: number;
  agentSlug: string;
  desiredServers: Record<string, Record<string, unknown>>;
  configPath?: string;
  managedServerNames?: string[];
}): {
  ok: boolean;
  changed: boolean;
  count: number;
  path: string;
  error?: string;
} {
  const configPath = params.configPath ?? resolveOpenClawConfigPath();
  const existing = readJsonRecordFile(configPath);
  if (!existing.ok) {
    return {
      ok: false,
      changed: false,
      count: 0,
      path: configPath,
      error: `could not parse OpenClaw config ${configPath}: ${existing.error}`,
    };
  }

  const rawConfig = existing.value;
  const before = JSON.stringify(rawConfig);
  const mcp = isRecord(rawConfig.mcp) ? { ...rawConfig.mcp } : {};
  const servers = extractOpenClawMcpServers(rawConfig);

  for (const name of Object.keys(servers)) {
    if (
      isAgentHqManagedOpenClawScopedMcpServerNameForAgent(name, params.agentId)
      || params.managedServerNames?.includes(name)
      || AGENT_HQ_API_KEY_SERVER_SLUGS.has(name)
    ) {
      delete servers[name];
    }
  }

  for (const [name, server] of Object.entries(params.desiredServers)) {
    servers[name] = scopeOpenClawMcpServerToCodexAgent(server, params.agentSlug);
  }

  if (Object.keys(servers).length > 0) {
    mcp.servers = servers;
    rawConfig.mcp = mcp;
  } else {
    delete mcp.servers;
    if (Object.keys(mcp).length > 0) rawConfig.mcp = mcp;
    else delete rawConfig.mcp;
  }

  if (JSON.stringify(rawConfig) === before) {
    return {
      ok: true,
      changed: false,
      count: Object.keys(params.desiredServers).length,
      path: configPath,
    };
  }

  try {
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    writeJsonIfChanged(configPath, rawConfig);
    return {
      ok: true,
      changed: true,
      count: Object.keys(params.desiredServers).length,
      path: configPath,
    };
  } catch (err) {
    return {
      ok: false,
      changed: false,
      count: 0,
      path: configPath,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

function parseYamlScalar(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return '';
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"'))
    || (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    try {
      return JSON.parse(trimmed);
    } catch {
      if (trimmed.startsWith("'")) return trimmed.slice(1, -1).replace(/''/g, "'");
    }
  }
  return trimmed.replace(/\s+#.*$/, '').trim();
}

function yamlQuote(value: string): string {
  return JSON.stringify(value);
}

function yamlKey(value: string): string {
  return yamlQuote(value);
}

function isYamlScalar(value: unknown): value is string | number | boolean | null {
  return value === null || ['string', 'number', 'boolean'].includes(typeof value);
}

function orderedYamlEntries(value: Record<string, unknown>): Array<[string, unknown]> {
  const preferred = [
    'command',
    'args',
    'env',
    'cwd',
    'url',
    'headers',
    'transport',
    'timeout',
    'connect_timeout',
    'enabled',
  ];
  const seen = new Set(preferred);
  const entries: Array<[string, unknown]> = [];
  for (const key of preferred) {
    if (Object.prototype.hasOwnProperty.call(value, key)) entries.push([key, value[key]]);
  }
  for (const key of Object.keys(value).sort()) {
    if (!seen.has(key)) entries.push([key, value[key]]);
  }
  return entries;
}

function appendYamlValue(lines: string[], key: string, value: unknown, indent: number): void {
  const prefix = ' '.repeat(indent);
  if (isYamlScalar(value)) {
    lines.push(`${prefix}${yamlKey(key)}: ${typeof value === 'string' ? yamlQuote(value) : JSON.stringify(value)}`);
    return;
  }

  if (Array.isArray(value)) {
    if (value.length === 0) {
      lines.push(`${prefix}${yamlKey(key)}: []`);
      return;
    }
    lines.push(`${prefix}${yamlKey(key)}:`);
    for (const item of value) {
      if (isYamlScalar(item)) {
        lines.push(`${prefix}  - ${typeof item === 'string' ? yamlQuote(item) : JSON.stringify(item)}`);
      } else if (isRecord(item)) {
        lines.push(`${prefix}  -`);
        for (const [childKey, childValue] of orderedYamlEntries(item)) {
          appendYamlValue(lines, childKey, childValue, indent + 4);
        }
      }
    }
    return;
  }

  if (isRecord(value)) {
    if (Object.keys(value).length === 0) {
      lines.push(`${prefix}${yamlKey(key)}: {}`);
      return;
    }
    lines.push(`${prefix}${yamlKey(key)}:`);
    for (const [childKey, childValue] of orderedYamlEntries(value)) {
      appendYamlValue(lines, childKey, childValue, indent + 2);
    }
  }
}

function buildHermesMcpServersYamlBlock(servers: Record<string, Record<string, unknown>>): string[] {
  const lines = [`${HERMES_MCP_SERVERS_FIELD}:`];
  for (const [name, config] of Object.entries(servers).sort(([a], [b]) => a.localeCompare(b))) {
    lines.push(`  ${yamlKey(name)}:`);
    for (const [key, value] of orderedYamlEntries(config)) {
      appendYamlValue(lines, key, value, 4);
    }
  }
  return lines;
}

function buildHermesManagedKeysYamlBlock(serverNames: string[]): string[] {
  const lines = [`${HERMES_MANAGED_KEYS_FIELD}:`];
  for (const name of serverNames) lines.push(`  - ${yamlQuote(name)}`);
  return lines;
}

function findTopLevelYamlBlock(lines: string[], key: string): { start: number; end: number } | null {
  const keyPattern = new RegExp(`^${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*:`);
  for (let index = 0; index < lines.length; index += 1) {
    if (!keyPattern.test(lines[index])) continue;
    let end = lines.length;
    for (let cursor = index + 1; cursor < lines.length; cursor += 1) {
      const line = lines[cursor];
      if (/^[A-Za-z0-9_-]+\s*:/.test(line)) {
        end = cursor;
        break;
      }
    }
    return { start: index, end };
  }
  return null;
}

function parseHermesManagedServerNames(rawConfig: string): string[] {
  const lines = rawConfig.split(/\r?\n/);
  const block = findTopLevelYamlBlock(lines, HERMES_MANAGED_KEYS_FIELD);
  if (!block) return [];
  return lines
    .slice(block.start + 1, block.end)
    .map(line => line.match(/^\s*-\s*(.+?)\s*$/)?.[1] ?? '')
    .map(parseYamlScalar)
    .filter(Boolean);
}

function parseYamlMappingChildName(line: string): string | null {
  if (!line.startsWith("  ") || line.startsWith("    ")) return null;
  const match = line.match(/^  (?:"((?:\\.|[^"\\])*)"|'((?:''|[^'])*)'|([^:#]+))\s*:/);
  if (!match) return null;
  if (match[1] != null) {
    try {
      return JSON.parse(`"${match[1]}"`);
    } catch {
      return match[1];
    }
  }
  if (match[2] != null) return match[2].replace(/''/g, "'");
  return match[3]?.trim() || null;
}

function filterHermesMcpServerBlock(
  blockLines: string[],
  shouldRemoveServer: (name: string) => boolean,
): string[] | null {
  if (blockLines.length === 0) return null;
  const firstLine = blockLines[0].trim();
  if (firstLine !== `${HERMES_MCP_SERVERS_FIELD}:`) return null;

  const kept: string[] = [];
  let index = 1;
  while (index < blockLines.length) {
    const childName = parseYamlMappingChildName(blockLines[index]);
    if (!childName) {
      kept.push(blockLines[index]);
      index += 1;
      continue;
    }

    let end = index + 1;
    while (end < blockLines.length && parseYamlMappingChildName(blockLines[end]) === null) {
      end += 1;
    }

    if (!shouldRemoveServer(childName)) {
      kept.push(...blockLines.slice(index, end));
    }
    index = end;
  }

  return kept;
}

function removeTopLevelYamlBlock(lines: string[], key: string): string[] {
  const block = findTopLevelYamlBlock(lines, key);
  if (!block) return lines;
  const next = [...lines.slice(0, block.start), ...lines.slice(block.end)];
  while (next.length > 0 && next[next.length - 1] === '') next.pop();
  return next;
}

function readExistingMcpJsonServers(directory: string): Record<string, Record<string, unknown>> {
  const filePath = path.join(directory, '.mcp.json');
  if (!fs.existsSync(filePath)) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return extractServerMap(parsed);
  } catch {
    return {};
  }
}

// Hermes spawns each MCP server by exec'ing `command` literally — it does NOT chdir
// into the server's `cwd` before resolving relative paths, so a relative command like
// `.venv/bin/dev-env-lease-mcp` fails with ENOENT, and a relative arg like
// `config/environments.json` is resolved from Hermes' own cwd instead of the server cwd.
// Resolve relative path-style entries against their `cwd` to absolute paths. Bare
// executable/argument names (no path separator, e.g. `node` or `stdio`) are left as-is.
function isRelativePathStyleValue(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed || path.isAbsolute(trimmed)) return false;
  return trimmed.includes('/') || trimmed.includes('\\');
}

function resolveHermesServerCommand(
  server: Record<string, unknown>,
): Record<string, unknown> {
  const command = server.command;
  if (typeof command !== 'string') return server;
  const trimmed = command.trim();
  if (!isRelativePathStyleValue(trimmed)) return server;
  const cwd = getHermesServerCwd(server);
  if (!cwd) return server;
  return { ...server, command: path.resolve(cwd, trimmed) };
}

function getHermesServerCwd(server: Record<string, unknown>): string | null {
  return typeof server.cwd === 'string' && server.cwd.trim() ? server.cwd.trim() : null;
}

function resolveHermesServerArgs(
  server: Record<string, unknown>,
): Record<string, unknown> {
  const args = Array.isArray(server.args) ? server.args : null;
  if (!args) return server;
  const cwd = getHermesServerCwd(server);
  if (!cwd) return server;

  let changed = false;
  const nextArgs = args.map(arg => {
    if (typeof arg !== 'string') return arg;
    const trimmed = arg.trim();
    if (!isRelativePathStyleValue(trimmed)) return arg;
    changed = true;
    return path.resolve(cwd, trimmed);
  });

  return changed ? { ...server, args: nextArgs } : server;
}

function resolveHermesServerPaths(
  servers: Record<string, Record<string, unknown>>,
): Record<string, Record<string, unknown>> {
  return Object.fromEntries(
    Object.entries(servers).map(([name, server]) => {
      return [name, mapGatewayUpstream(server,upstream=>resolveHermesServerArgs(resolveHermesServerCommand(upstream)))];
    }),
  );
}

function isNodeBinary(command: string): boolean {
  const base = path.basename(command);
  return base === 'node' || base === 'node.exe';
}

function isMcpServerEntryArg(arg: string): boolean {
  return /(^|[\\/])mcp[\\/]server\.js$/.test(arg);
}

// The Agent HQ MCP server is seeded into the DB with this host's absolute node binary,
// server.js path, and api cwd — none of which are portable to another machine/checkout.
// When we recognize that node + dist/mcp/server.js shape, rewrite those paths to the
// currently-running process (process.execPath) and this build's own dist location, so the
// materialized config always points at a valid local node + entrypoint regardless of host.
function resolveAgentHqServerRuntimePaths(
  server: Record<string, unknown>,
): Record<string, unknown> {
  const command = server.command;
  const args = Array.isArray(server.args) ? server.args : null;
  if (typeof command !== 'string' || !path.isAbsolute(command) || !isNodeBinary(command)) return server;
  if (!args || !args.some(arg => typeof arg === 'string' && isMcpServerEntryArg(arg))) return server;

  const distDir = path.join(__dirname, '..'); // <api>/dist (this file lives in <api>/dist/runtimes)
  const apiDir = path.join(distDir, '..'); // <api>
  const serverEntry = path.join(distDir, 'mcp', 'server.js');

  const next: Record<string, unknown> = {
    ...server,
    command: process.execPath,
    args: args.map(arg => (typeof arg === 'string' && isMcpServerEntryArg(arg) ? serverEntry : arg)),
  };
  if (typeof server.cwd === 'string' && server.cwd.trim()) next.cwd = apiDir;
  return next;
}

function resolveAgentHqServerPaths(
  servers: Record<string, Record<string, unknown>>,
): Record<string, Record<string, unknown>> {
  return Object.fromEntries(
    Object.entries(servers).map(([name, server]) => [name, mapGatewayUpstream(server,resolveAgentHqServerRuntimePaths)]),
  );
}

function mapGatewayUpstream(server:Record<string,unknown>,resolve:(server:Record<string,unknown>)=>Record<string,unknown>):Record<string,unknown> {
  if(isRecord(server.env)&&typeof server.env.AGENT_HQ_MCP_UPSTREAM==='string') {
    const upstream=JSON.parse(server.env.AGENT_HQ_MCP_UPSTREAM);
    return {...server,env:{...server.env,AGENT_HQ_MCP_UPSTREAM:JSON.stringify(resolve(upstream))}};
  }
  return resolve(server);
}

/**
 * Both path-repair passes in the order materializeHermesMcpConfig applies them.
 *
 * Every runtime that spawns a materialized server from a plain stdio config needs
 * the same two fixes (host-portable Agent HQ entrypoint, then cwd-relative command
 * and args resolved to absolute paths), and getting the ORDER wrong is silent: the
 * Agent HQ rewrite must run first so the Hermes pass sees the final command/args.
 * Exported so new runtimes compose it instead of re-deriving the pair.
 */
export function resolveMcpServerRuntimePaths(
  servers: Record<string, Record<string, unknown>>,
): Record<string, Record<string, unknown>> {
  return resolveHermesServerPaths(resolveAgentHqServerPaths(servers));
}

export async function materializeHermesMcpConfig(params: {
  runIdentity?: AgentRunIdentity;
  db: Db;
  agentId: number;
  hermesHome: string;
}): Promise<HermesMcpMaterializationResult> {
  const configPath = path.join(params.hermesHome, 'config.yaml');
  const result: HermesMcpMaterializationResult = {
    ok: true,
    count: 0,
    path: configPath,
    serverNames: [],
    warnings: [],
  };

  let rawConfig = '';
  if (fs.existsSync(configPath)) {
    try {
      rawConfig = fs.readFileSync(configPath, 'utf8');
    } catch (err) {
      return {
        ...result,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  const existingServers = readExistingMcpJsonServers(params.hermesHome);
  const desiredServers = resolveHermesServerPaths(
    resolveAgentHqServerPaths(
      await fetchAssignedMcpServers(params.db, params.agentId, existingServers),
    ),
  );
  if (params.runIdentity) pinMcpRunIdentity(desiredServers, params.runIdentity);
  const desiredKeys = Object.keys(desiredServers).sort();
  result.count = desiredKeys.length;
  result.serverNames = desiredKeys;

  const previousManagedKeys = new Set(parseHermesManagedServerNames(rawConfig));
  const desiredKeySet = new Set(desiredKeys);
  const lines = rawConfig.split(/\r?\n/);
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();

  const mcpBlock = findTopLevelYamlBlock(lines, HERMES_MCP_SERVERS_FIELD);
  let nextLines = [...lines];
  let preservedMcpChildren: string[] = [];
  if (mcpBlock) {
    const filtered = filterHermesMcpServerBlock(
      lines.slice(mcpBlock.start, mcpBlock.end),
      name => (
        previousManagedKeys.has(name)
        || desiredKeySet.has(name)
        || isAgentHqManagedOpenClawScopedMcpServerNameForAgent(name, params.agentId)
      ),
    );
    if (filtered === null) {
      result.warnings.push(
        `[mcp-materialization] could not parse existing Hermes ${HERMES_MCP_SERVERS_FIELD} block in ${configPath}; replacing it with Agent HQ-managed MCP servers`,
      );
    } else {
      preservedMcpChildren = filtered.filter(line => line.trim().length > 0);
    }
    nextLines = [...lines.slice(0, mcpBlock.start), ...lines.slice(mcpBlock.end)];
  }

  nextLines = removeTopLevelYamlBlock(nextLines, HERMES_MANAGED_KEYS_FIELD);
  while (nextLines.length > 0 && nextLines[nextLines.length - 1] === '') nextLines.pop();

  const mergedMcpServersBlock = buildHermesMcpServersYamlBlock(desiredServers);
  const hasPreservedMcpChildren = preservedMcpChildren.length > 0;
  if (desiredKeys.length > 0 || hasPreservedMcpChildren) {
    if (nextLines.length > 0) nextLines.push('');
    nextLines.push(`${HERMES_MCP_SERVERS_FIELD}:`);
    if (hasPreservedMcpChildren) nextLines.push(...preservedMcpChildren);
    if (desiredKeys.length > 0) nextLines.push(...mergedMcpServersBlock.slice(1));
  }
  if (desiredKeys.length > 0) {
    nextLines.push('');
    nextLines.push(...buildHermesManagedKeysYamlBlock(desiredKeys));
  }

  const nextConfig = nextLines.length > 0 ? `${nextLines.join('\n')}\n` : '';
  try {
    fs.mkdirSync(params.hermesHome, { recursive: true });
    if (nextConfig) {
      fs.writeFileSync(configPath, nextConfig, 'utf8');
    } else if (fs.existsSync(configPath)) {
      fs.unlinkSync(configPath);
    }
  } catch (err) {
    return {
      ...result,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  return result;
}


function writeOpenClawWorkspaceBundleManifest(bundleDirectory: string, pluginId: string): boolean {
  const manifestPath = path.join(bundleDirectory, OPENCLAW_MCP_BUNDLE_MANIFEST_PATH);
  const manifest = {
    name: pluginId,
    description: 'Agent HQ workspace-local MCP server bundle. Generated by Agent HQ; do not edit manually.',
    version: '1.0.0',
    mcpServers: ['.mcp.json'],
  };
  fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
  return writeJsonIfChanged(manifestPath, manifest);
}

export async function materializeAgentMcpConfig(params: {
  db: Db;
  agentId: number;
  workingDirectory: string;
  runIdentity?: AgentRunIdentity;
  // Shared OpenClaw config writes can interrupt active sessions; dispatch uses workspace-only sync.
  materializeOpenClawGlobalConfig?: boolean;
}): Promise<McpMaterializationResult> {
  const result: McpMaterializationResult = {
    ok: true,
    count: 0,
    path: path.join(params.workingDirectory, '.mcp.json'),
    bundlePath: path.join(params.workingDirectory, OPENCLAW_MCP_BUNDLE_DIR, '.mcp.json'),
    bundlePluginId: openClawMcpBundleId(params.workingDirectory),
    changed: false,
    openClawConfigPath: resolveOpenClawConfigPath(),
    serverNames: [],
    warnings: [],
  };

  const agent = await params.db.get(`
    SELECT id, name, role, session_key, openclaw_agent_id, runtime_type, workspace_path
    FROM agents
    WHERE id = ?
  `, params.agentId) as AgentWorkspaceRow | undefined;
  if (!agent) {
    return {
      ...result,
      ok: false,
      error: `Agent #${params.agentId} not found`,
    };
  }
  const agentSlug = resolveOpenClawAgentSlug(agent);
  const runtimeType = (agent.runtime_type ?? 'openclaw').trim() || 'openclaw';
  const isOpenClawRuntime = runtimeType === 'openclaw';
  const shouldMaterializeOpenClawGlobalConfig = isOpenClawRuntime
    && params.materializeOpenClawGlobalConfig === true;

  let existingRaw: unknown = {};
  if (fs.existsSync(result.path)) {
    try {
      existingRaw = JSON.parse(fs.readFileSync(result.path, 'utf8'));
    } catch (err) {
      result.warnings.push(
        `[mcp-materialization] could not parse existing ${result.path}; replacing it with Agent HQ-managed config (${err instanceof Error ? err.message : String(err)})`,
      );
      existingRaw = {};
    }
  }

  const existingRecord = isRecord(existingRaw) ? existingRaw : {};
  const existingServers = extractServerMap(existingRaw);
  if (isOpenClawRuntime) {
    const existingOpenClaw = readJsonRecordFile(result.openClawConfigPath);
    if (existingOpenClaw.ok) {
      // Legacy global entries are only a credential-reuse fallback. They must
      // never override an already published workspace configuration.
      for (const [name, server] of Object.entries(extractOpenClawScopedServersForAgent(existingOpenClaw.value, params.agentId))) {
        if (!existingServers[name]) existingServers[name] = server;
      }
    } else {
      result.warnings.push(
        `[mcp-materialization] could not parse existing OpenClaw MCP config ${result.openClawConfigPath}; materialized keys may be rotated (${existingOpenClaw.error})`,
      );
    }
  }
  // OpenClaw must launch the MCP client from this release too. Registry paths
  // may still point at an older checkout, whose client drops recurrence/run IDs.
  const desiredServers = resolveAgentHqServerPaths(
    await fetchAssignedMcpServers(params.db, params.agentId, existingServers),
  );
  // The OpenClaw bundle serves every dispatch in this workspace. Keeping the
  // run out of it keeps its revision stable, so dispatch needs no plugin reload.
  const runIdentityFile = isOpenClawRuntime ? openClawRunIdentityPath(params.workingDirectory) : null;
  let publishedIdentity: AgentRunIdentity | null = null;
  for (const [name, server] of Object.entries(desiredServers)) {
    const runIdentity = params.runIdentity ?? runIdentityFromEnv(
      (existingServers[name]?.env ?? {}) as NodeJS.ProcessEnv);
    // Remote servers take run identity as headers, which a file cannot supply.
    if (runIdentityFile && !server.url) {
      pinMcpRunIdentityFile({ [name]: server }, runIdentityFile);
      publishedIdentity ??= runIdentity;
    } else if (runIdentity) pinMcpRunIdentity({ [name]: server }, runIdentity);
  }
  const desiredKeys = Object.keys(desiredServers);
  result.serverNames = desiredKeys;
  const preservedTopLevel: Record<string, unknown> = {};
  if (isRecord(existingRecord.mcpServers) || isRecord(existingRecord.servers)) {
    for (const [key, value] of Object.entries(existingRecord)) {
      if (key === 'mcpServers' || key === 'servers' || key === MANAGED_KEYS_FIELD) continue;
      preservedTopLevel[key] = value;
    }
  }

  const previouslyManagedKeys = Array.isArray(existingRecord[MANAGED_KEYS_FIELD])
    ? (existingRecord[MANAGED_KEYS_FIELD] as unknown[])
        .filter((entry): entry is string => typeof entry === 'string')
    : [];

  for (const key of new Set([
    ...previouslyManagedKeys,
    ...Object.keys(existingServers).filter(name => isAgentHqManagedOpenClawScopedMcpServerNameForAgent(name, params.agentId)),
  ])) {
    delete existingServers[key];
  }

  const mergedServers = {
    ...existingServers,
    ...desiredServers,
  };

  try {
    fs.mkdirSync(params.workingDirectory, { recursive: true });
    // Ordinary sync only migrates a run pinned by an older release; it never replaces a dispatch's file.
    if (runIdentityFile && publishedIdentity && (params.runIdentity || !fs.existsSync(runIdentityFile))) {
      writeRunIdentityFile(runIdentityFile, publishedIdentity);
    }

    if (shouldMaterializeOpenClawGlobalConfig) {
      const globalConfig = materializeOpenClawGlobalMcpConfig({
        agentId: params.agentId,
        agentSlug,
        // Workspace bundles are authoritative. Retire legacy global duplicates
        // because OpenClaw overlays them over the workspace, even when stale.
        desiredServers: {},
        managedServerNames: [...desiredKeys, ...previouslyManagedKeys],
        configPath: result.openClawConfigPath,
      });
      result.changed = result.changed || globalConfig.changed;
      if (!globalConfig.ok) {
        result.ok = false;
        result.error = globalConfig.error ?? 'OpenClaw MCP config materialization failed';
        return result;
      }
    }

    // Keep an existing empty bundle discoverable so the gateway can apply
    // last-server removal without a dangling enabled plugin reference.
    if (Object.keys(mergedServers).length === 0 && Object.keys(preservedTopLevel).length === 0
      && !fs.existsSync(result.bundlePath)) {
      if (fs.existsSync(result.path)) { fs.unlinkSync(result.path); result.changed = true; }
      return result;
    }

    const nextConfig: Record<string, unknown> = {
      ...preservedTopLevel,
      mcpServers: mergedServers,
    };
    if (desiredKeys.length > 0) nextConfig[MANAGED_KEYS_FIELD] = desiredKeys;

    result.changed = writeJsonIfChanged(result.path, nextConfig) || result.changed;
    const bundleDirectory = path.dirname(result.bundlePath);
    fs.mkdirSync(bundleDirectory, { recursive: true });
    const bundleServerNames = Object.fromEntries(Object.keys(mergedServers).map(name => [name, openClawMcpServerName(params.workingDirectory, name)]));
    const bundleConfig = {
      ...nextConfig,
      agentHqServerNames: bundleServerNames,
      mcpServers: Object.fromEntries(Object.entries(mergedServers).map(([name, server]) => [bundleServerNames[name], server])),
    };
    result.changed = writeJsonIfChanged(result.bundlePath, bundleConfig) || result.changed;
    result.changed = writeOpenClawWorkspaceBundleManifest(bundleDirectory, result.bundlePluginId!) || result.changed;
    result.count = desiredKeys.length;
    return result;
  } catch (err) {
    result.ok = false;
    result.error = err instanceof Error ? err.message : String(err);
    return result;
  }
}

export async function syncAssignedMcpForAgent(params: Parameters<typeof syncAssignedMcpForAgentUnlocked>[0]): Promise<AgentMcpSyncResult> {
  const key = `${resolveOpenClawConfigPath()}:agent:${params.agentId}`;
  return serializeOpenClawMaintenance(key, () => params.db.withTransaction(async lock => {
    const owned = await lock.value<boolean>('SELECT pg_try_advisory_xact_lock(hashtextextended(?, 0))', `mcp-materialization:${key}`);
    if (!owned) throw new Error('Another owner is applying this agent MCP configuration');
    await assertRecoveryActive(params.db, params.recoveryId);
    return syncAssignedMcpForAgentUnlocked(params);
  }));
}

async function syncAssignedMcpForAgentUnlocked(params: {
  db: Db;
  agentId: number;
  workingDirectory?: string | null;
  runIdentity?: AgentRunIdentity;
  /**
   * Routing slug the dispatcher is about to send as `agent:<slug>:run:*`.
   * When provided it is the authoritative OpenClaw agent id for resolving the
   * workspace dir the bundle must land in (OpenClaw bundle discovery scans
   * the workspace of the agent id parsed from the routed session key).
   */
  dispatchAgentSlug?: string | null;
  // Shared OpenClaw config writes can interrupt active sessions; dispatch uses workspace-only sync.
  materializeOpenClawGlobalConfig?: boolean;
  // Dispatch can pre-materialize workspace files without mutating global plugin state.
  activateOpenClawWorkspaceBundle?: boolean;
  refreshPluginRegistry?: boolean;
  /** Operator retry or deadline-bound automatic recovery. Never set by dispatch. */
  forceReconciliation?: boolean;
  /** Durable automatic recovery episode; all mutations must fit its original deadline. */
  recoveryId?: number;
  refreshOpenClawPluginRegistry?: OpenClawPluginRegistryRefreshFn;
}): Promise<AgentMcpSyncResult> {
  const agent = await params.db.get(`
    SELECT id, name, role, session_key, openclaw_agent_id, runtime_type, workspace_path
    FROM agents
    WHERE id = ?
  `, params.agentId) as AgentWorkspaceRow | undefined;

  if (!agent) {
    return {
      agentId: params.agentId,
      runtimeType: 'unknown',
      workingDirectory: params.workingDirectory ?? null,
      ok: false,
      count: 0,
      serverNames: [],
      warnings: [],
      skipped: 'agent_not_found',
      error: `Agent #${params.agentId} not found`,
    };
  }

  const runtimeType = (agent.runtime_type ?? 'openclaw').trim() || 'openclaw';
  const requestedWorkingDirectory = resolveFsPathOrNull(params.workingDirectory);
  const agentWorkspaceDirectory = resolveFsPathOrNull(agent.workspace_path);
  const syncWarnings: string[] = [];

  // OpenClaw discovers the bundle in the workspace dir of the agent id parsed
  // from the routed session key, so that dir (resolved from the live OpenClaw
  // config) outranks the locally stored workspace_path when they disagree.
  let openClawWorkspaceDirectory: string | null = null;
  if (runtimeType === 'openclaw') {
    const slugCandidates = buildOpenClawAgentSlugCandidates(agent, params.dispatchAgentSlug);
    for (const slug of slugCandidates) {
      const resolution = resolveOpenClawWorkspaceForAgentSlug(slug);
      if (!resolution.configAvailable) break;
      if (!resolution.configured) continue;
      openClawWorkspaceDirectory = resolution.workspaceDir;
      if (agentWorkspaceDirectory && resolution.workspaceDir !== agentWorkspaceDirectory) {
        syncWarnings.push(
          `[mcp-materialization] agent #${agent.id} workspace_path (${agentWorkspaceDirectory}) differs from the OpenClaw workspace for agent "${slug}" (${resolution.workspaceDir}); materializing into the OpenClaw workspace so the bundle is discoverable`,
        );
      }
      if (resolution.sharedWithAgentIds.length > 0) {
        return { agentId: agent.id, runtimeType, workingDirectory: resolution.workspaceDir,
          ok: false, count: 0, serverNames: [], warnings: syncWarnings, skipped: 'shared_workspace',
          error: `OpenClaw workspace for "${slug}" is also assigned to ${resolution.sharedWithAgentIds.join(', ')}; MCP credentials require a unique workspace` };
      }
      break;
    }
  }

  const workingDirectory = runtimeType === 'openclaw'
    ? openClawWorkspaceDirectory ?? agentWorkspaceDirectory ?? requestedWorkingDirectory
    : requestedWorkingDirectory ?? agentWorkspaceDirectory;
  const supportsRuntimeMcp = runtimeType === 'openclaw' || runtimeType === 'hermes';

  if (runtimeType !== 'openclaw' && params.materializeOpenClawGlobalConfig === true) {
    const cleanup = materializeOpenClawGlobalMcpConfig({
      agentId: agent.id,
      agentSlug: resolveOpenClawAgentSlug(agent),
      desiredServers: {},
    });
    if (!cleanup.ok) {
      return {
        agentId: agent.id,
        runtimeType,
        workingDirectory,
        ok: false,
        count: 0,
        serverNames: [],
        warnings: [],
        error: cleanup.error ?? `OpenClaw MCP config cleanup failed for agent #${agent.id}`,
      };
    }
  }

  if (!supportsRuntimeMcp) {
    return {
      agentId: agent.id,
      runtimeType,
      workingDirectory,
      ok: true,
      count: 0,
      serverNames: [],
      warnings: [],
      skipped: 'unsupported_runtime',
    };
  }

  if (!workingDirectory) {
    return {
      agentId: agent.id,
      runtimeType,
      workingDirectory: null,
      ok: false,
      count: 0,
      serverNames: [],
      warnings: [],
      skipped: 'missing_workspace',
      error: `Agent #${agent.id} has no workspace_path`,
    };
  }

  // The bundle channel has no per-agent filter: every server (and its API
  // key) in the workspace bundle is exposed to any session running in that
  // workspace. Fail closed instead of leaking one agent's servers into
  // another agent's sessions.
  if (runtimeType === 'openclaw') {
    const hasEnabledColumn = await tableHasColumn(params.db, 'agents', 'enabled');
    const otherAgents = await params.db.all(`
      SELECT id, name, workspace_path
      FROM agents
      WHERE id != ?
        AND (runtime_type IS NULL OR runtime_type = '' OR runtime_type = 'openclaw')
        ${hasEnabledColumn ? 'AND enabled = 1' : ''}
        AND workspace_path IS NOT NULL
    `, agent.id) as Array<{ id: number; name: string | null; workspace_path: string }>;
    const conflicting = otherAgents.filter(
      (other) => resolveFsPathOrNull(other.workspace_path) === workingDirectory,
    );
    if (conflicting.length > 0) {
      const conflictLabel = conflicting
        .map((other) => `#${other.id}${other.name ? ` (${other.name})` : ''}`)
        .join(', ');
      const message = `[mcp-materialization] refusing to materialize MCP bundle for agent #${agent.id}: workspace ${workingDirectory} is shared with agent(s) ${conflictLabel}; a shared workspace would leak this agent's MCP servers and API key into their sessions. Give each agent a unique workspace_path/OpenClaw workspace.`;
      console.warn(message);
      return {
        agentId: agent.id,
        runtimeType,
        workingDirectory,
        ok: false,
        count: 0,
        serverNames: [],
        warnings: [...syncWarnings, message],
        skipped: 'shared_workspace',
        error: message,
      };
    }
  }

  const result = await materializeAgentMcpConfig({
      db: params.db,
      agentId: agent.id,
      workingDirectory,
      runIdentity: params.runIdentity,
      materializeOpenClawGlobalConfig: params.materializeOpenClawGlobalConfig,
    });

  const shouldActivateOpenClawWorkspaceBundle = params.activateOpenClawWorkspaceBundle !== false;
  const shouldRefreshRegistry = runtimeType === 'openclaw'
    && result.ok
    && Boolean(result.bundlePath && fs.existsSync(result.bundlePath))
    && shouldActivateOpenClawWorkspaceBundle
    && params.refreshPluginRegistry !== false;
  if (runtimeType === 'openclaw' && result.ok && fs.existsSync(result.bundlePath) && shouldActivateOpenClawWorkspaceBundle) {
    const configResult = ensureOpenClawMcpWorkspaceBundleEnabled(result.openClawConfigPath, result.bundlePluginId);
    result.changed = result.changed || configResult.changed;
    if (!configResult.ok) {
      const message = `[mcp-materialization] could not reconcile OpenClaw global MCP config in ${configResult.path}: ${configResult.error ?? 'unknown error'}`;
      result.ok = false;
      result.error = message;
      result.warnings.push(message);
      console.warn(message);
    }
  }

  const onChange = process.env.AGENT_HQ_OPENCLAW_MCP_RECONCILIATION_MODE === 'on-change';
  if (shouldRefreshRegistry && result.ok && (!onChange || params.refreshOpenClawPluginRegistry)) {
    const refresh = params.refreshOpenClawPluginRegistry ?? refreshOpenClawPluginRegistry;
    const refreshResult = await refresh({
      agentId: agent.id,
      workingDirectory,
      materializedCount: result.count,
    });
    if (!refreshResult.ok) {
      appendRegistryRefreshFailure(
        result,
        refreshResult,
        `MCP sync for agent #${agent.id} in ${workingDirectory}`,
      );
    }
  }

  if (shouldRefreshRegistry && result.ok && fs.existsSync(result.bundlePath)
    && process.env.AGENT_HQ_DISABLE_OPENCLAW_PLUGIN_REGISTRY_REFRESH !== '1') {
    try {
      await reconcileOpenClawMcp({
        db: params.db, agentId: agent.id, bundlePath: result.bundlePath,
        bundlePluginId: result.bundlePluginId!, configPath: result.openClawConfigPath, force: params.forceReconciliation,
        recoveryId: params.recoveryId,
      });
    } catch (error) {
      result.ok = false;
      result.error = `OpenClaw MCP gateway application failed: ${error instanceof Error ? error.message : String(error)}`;
    }
  }

  return {
    agentId: agent.id,
    runtimeType,
    workingDirectory,
    ok: result.ok,
    count: result.count,
    serverNames: result.serverNames,
    warnings: [...syncWarnings, ...result.warnings],
    path: result.path,
    bundlePath: result.bundlePath,
    bundlePluginId: result.bundlePluginId,
    bundleRevision: result.bundlePath && fs.existsSync(result.bundlePath) ? openClawBundleRevision(result.bundlePath) : undefined,
    changed: result.changed,
    openClawConfigPath: result.openClawConfigPath,
    ...(result.error ? { error: result.error } : {}),
  };
}

export async function cleanupOpenClawGlobalMcpForAgent(params: {
  db: Db;
  agentId: number;
}): Promise<{
  ok: boolean;
  agentId: number;
  runtimeType: string;
  count: number;
  path?: string;
  error?: string;
  skipped?: string;
}> {
  const agent = await params.db.get(`
    SELECT id, name, role, session_key, openclaw_agent_id, runtime_type, workspace_path
    FROM agents
    WHERE id = ?
  `, params.agentId) as AgentWorkspaceRow | undefined;

  if (!agent) {
    return {
      ok: false,
      agentId: params.agentId,
      runtimeType: 'unknown',
      count: 0,
      skipped: 'agent_not_found',
      error: `Agent #${params.agentId} not found`,
    };
  }

  const runtimeType = (agent.runtime_type ?? 'openclaw').trim() || 'openclaw';
  const cleanup = materializeOpenClawGlobalMcpConfig({
    agentId: agent.id,
    agentSlug: resolveOpenClawAgentSlug(agent),
    desiredServers: {},
  });

  return {
    ok: cleanup.ok,
    agentId: agent.id,
    runtimeType,
    count: 0,
    path: cleanup.path,
    ...(cleanup.error ? { error: cleanup.error } : {}),
  };
}

export async function syncAssignedMcpForServer(params: {
  db: Db;
  mcpServerId: number;
  materializeOpenClawGlobalConfig?: boolean;
  refreshOpenClawPluginRegistry?: OpenClawPluginRegistryRefreshFn;
}): Promise<AgentMcpSyncResult[]> {
  // Reaches agents granted this server through a team as well as directly, or a team-wide MCP
  // change would leave every member's materialized config stale until its next dispatch.
  const agentIds = (await findAgentIdsWithEffectiveMcpServer(params.db, params.mcpServerId))
    .map((agent_id) => ({ agent_id }));

  // Sequential on purpose: each sync writes agent config files and may mint API keys.
  const results: AgentMcpSyncResult[] = [];
  for (const { agent_id } of agentIds) {
    results.push(await syncAssignedMcpForAgent({
      db: params.db,
      agentId: agent_id,
      refreshPluginRegistry: false,
      materializeOpenClawGlobalConfig: params.materializeOpenClawGlobalConfig,
    }));
  }
  const successfulOpenClawMaterializations = results.filter(result => (
    result.runtimeType === 'openclaw'
    && params.materializeOpenClawGlobalConfig === true
    && result.ok
    && Boolean(result.bundlePath && fs.existsSync(result.bundlePath))
    && !result.skipped
  ));

  const onChange = process.env.AGENT_HQ_OPENCLAW_MCP_RECONCILIATION_MODE === 'on-change';
  if (successfulOpenClawMaterializations.length > 0 && (!onChange || params.refreshOpenClawPluginRegistry)) {
    const refresh = params.refreshOpenClawPluginRegistry ?? refreshOpenClawPluginRegistry;
    const refreshResult = await refresh({
      mcpServerId: params.mcpServerId,
      materializedCount: successfulOpenClawMaterializations.reduce((sum, result) => sum + result.count, 0),
    });
    if (!refreshResult.ok) {
      for (const result of successfulOpenClawMaterializations) {
        appendRegistryRefreshFailure(
          result,
          refreshResult,
          `MCP sync batch for server #${params.mcpServerId}`,
        );
      }
    }
  }

  if (process.env.AGENT_HQ_DISABLE_OPENCLAW_PLUGIN_REGISTRY_REFRESH !== '1') {
    await Promise.all(successfulOpenClawMaterializations.map(async result => {
      if (!result.ok || !result.bundlePath || !result.bundlePluginId || !fs.existsSync(result.bundlePath)) return;
      try {
        await reconcileOpenClawMcp({ db: params.db, agentId: result.agentId, bundlePath: result.bundlePath,
          bundlePluginId: result.bundlePluginId,
          configPath: result.openClawConfigPath! });
      } catch (error) {
        result.ok = false;
        result.error = `OpenClaw MCP gateway application failed: ${error instanceof Error ? error.message : String(error)}`;
      }
    }));
  }

  return results;
}
