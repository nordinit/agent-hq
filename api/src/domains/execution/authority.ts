import { createHash, randomUUID } from 'crypto';
import { effectiveAssignmentSql } from '../teams/effectiveAssignmentSql';
import type { Db } from '../../db/adapter/types';
import { dependencyPins, checkDependencyPins } from './dependencies';
import { fetchEffectiveAgentToolRows, fetchEffectiveAgentMcpRows } from '../teams/effectiveCapabilities';
import { sealExecutableSecrets, resolveExecutableSecrets } from './secrets';
export type ExecutableKind = 'tool' | 'mcp_server' | 'agent_runtime' | 'workflow_setup';
export const HOSTED_MCP_TRANSPORTS = ['streamable-http', 'sse'] as const;
export type HostedMcpTransport = typeof HOSTED_MCP_TRANSPORTS[number];
export function isHostedMcpTransport(value: unknown): value is HostedMcpTransport {
    return typeof value === 'string' && (HOSTED_MCP_TRANSPORTS as readonly string[]).includes(value);
}
type Row = Record<string, unknown>;
/** Why a launch or call was refused, for the task page and the approvals list. */
export type ExecutionDeniedReason = 'host_execute_missing' | 'tools_execute_missing' | 'not_assigned' | 'not_approved' | 'changed_since_approval' | 'dependency_changed' | 'integrity_failed' | 'other';
export class ExecutionDenied extends Error {
    status = 403;
    code = 'execution_denied';
    constructor(message?: string, readonly reason: ExecutionDeniedReason = 'other') {
        super(message);
    }
}
export function stable(value: unknown): string {
    if (Array.isArray(value))
        return '[' + value.map(stable).join(',') + ']';
    if (value && typeof value === 'object')
        return '{' + Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([k, v]) => JSON.stringify(k) + ':' + stable(v)).join(',') + '}';
    return JSON.stringify(value) ?? 'null';
}
export const executableDigest = (snapshot: unknown) => createHash('sha256').update(stable(snapshot)).digest('hex');
function decode(v: unknown): unknown { if (typeof v === 'string') {
    try {
        return JSON.parse(v);
    }
    catch {
        return v;
    }
} return v; }
export async function resourceSnapshot(db: Db, tenantId: number, kind: ExecutableKind, id: number): Promise<Row> {
    const table = { tool: 'tools', mcp_server: 'mcp_servers', agent_runtime: 'agents', workflow_setup: 'workflows' }[kind];
    const row = await db.get<Row>(`SELECT * FROM ${table} WHERE id=? AND tenant_id=?`, id, tenantId);
    if (!row)
        throw Object.assign(new Error('Resource not found'), { status: 404 });
    // A hosted MCP server is approved by its URL and headers; a stdio server by its command line, as
    // before, so adding hosted servers left every stdio revision's digest unchanged.
    const hosted = kind === 'mcp_server' && isHostedMcpTransport(row.transport);
    const fields: Record<ExecutableKind, string[]> = { tool: ['name', 'slug', 'description', 'implementation_type', 'implementation_body', 'input_schema', 'permissions', 'tags'], mcp_server: hosted ? ['name', 'slug', 'transport', 'url', 'headers', 'forward_run_identity'] : ['name', 'slug', 'transport', 'command', 'args', 'env', 'cwd'], agent_runtime: ['name', 'role', 'model', 'preferred_provider', 'runtime_type', 'runtime_config', 'workspace_path', 'hooks_url', 'hooks_auth_header', 'os_user', 'github_identity_id', 'provider_connection_id', 'job_instructions', 'skill_names'], workflow_setup: ['repo_path', 'repo_url', 'repo_access_mode', 'environment_setup'] };
    const jsonFields = new Set(['args', 'env', 'headers', 'input_schema', 'tags', 'runtime_config', 'skill_names', 'environment_setup']);
    const snapshot = Object.fromEntries(fields[kind].map(k => [k, jsonFields.has(k) ? decode(row[k] ?? null) : row[k] ?? null]));
    if (kind === 'agent_runtime') {
        const teams = await db.all<Record<string, any>>(`SELECT te.id,te.name,te.goal,te.charter,te.context_version,te.skill_names FROM teams te JOIN team_members tm ON tm.team_id=te.id WHERE tm.agent_id=? AND tm.enabled=1 AND te.enabled=1 AND te.deleted_at IS NULL AND te.tenant_id=? ORDER BY te.id`, id, tenantId);
        const own = decode(row.skill_names) as string[] | null;
        const skillNames = [...new Set([...(Array.isArray(own) ? own : []), ...teams.flatMap(team => { const names = decode(team.skill_names); return Array.isArray(names) ? names : []; })])].sort();
        const skills = skillNames.length ? await db.all(`SELECT id,name,content FROM skills WHERE tenant_id=? AND name=ANY(?::text[]) ORDER BY name`, tenantId, skillNames) : [];
        const files = skillNames.length ? await db.all(`SELECT s.name,f.path,f.content FROM skill_files f JOIN skills s ON s.id=f.skill_id AND s.tenant_id=f.tenant_id WHERE s.tenant_id=? AND s.name=ANY(?::text[]) ORDER BY s.name,f.path`, tenantId, skillNames) : [];
        const credentialReferences = [];
        for (const [field, table] of [['provider_connection_id', 'provider_connections'], ['github_identity_id', 'github_identities']] as const)
            if (row[field]) {
                const reference = await db.get<Record<string, any>>(`SELECT * FROM ${table} WHERE id=? AND tenant_id=?`, row[field], tenantId);
                if (!reference)
                    throw new ExecutionDenied('Execution credential reference is outside this tenant or missing.');
                credentialReferences.push({ kind: table, id: row[field], version: executableDigest(reference) });
            }
        snapshot.referenced_content = { teams, skills, skill_files: files, credential_references: credentialReferences };
        if (JSON.stringify(snapshot).length > 2 * 1024 * 1024)
            throw new ExecutionDenied('Execution profile exceeds the 2 MiB review budget.');
    }
    return sealExecutableSecrets(db, tenantId, { ...snapshot, dependency_pins: dependencyPins(snapshot) });
}
export async function createExecutableDraft(db: Db, tenantId: number, kind: ExecutableKind, id: number, actor: string) {
    const snapshot = await resourceSnapshot(db, tenantId, kind, id), digest = executableDigest(snapshot);
    await db.run(`INSERT INTO executable_revisions(id,tenant_id,resource_kind,resource_id,digest,snapshot,created_by)
    VALUES(?,?,?,?,?,?::jsonb,?) ON CONFLICT(tenant_id,resource_kind,resource_id,digest) DO NOTHING`, randomUUID(), tenantId, kind, id, digest, JSON.stringify(snapshot), actor);
    return await db.get<Row>('SELECT id,resource_kind,resource_id,digest,created_by,created_at,published_by,published_at,revoked_at FROM executable_revisions WHERE tenant_id=? AND resource_kind=? AND resource_id=? AND digest=?', tenantId, kind, id, digest);
}
export async function publishExecutable(db: Db, tenantId: number, id: string, digest: string, actor: string) {
    return db.withTransaction(async (tx) => {
        const row = await tx.get<Row>('SELECT * FROM executable_revisions WHERE id=? AND tenant_id=? FOR UPDATE', id, tenantId);
        if (!row)
            throw Object.assign(new Error('Revision not found'), { status: 404 });
        if (row.revoked_at || row.digest !== digest || executableDigest(decode(row.snapshot)) !== digest)
            throw new ExecutionDenied('Revision is revoked or its digest does not match.');
        if (row.resource_kind === 'tool' && !['bash', 'shell', 'script', 'http'].includes((decode(row.snapshot) as any).implementation_type))
            throw new ExecutionDenied('This tool implementation type has no supported broker executor.');
        try {
            checkDependencyPins((decode(row.snapshot) as any).dependency_pins);
        }
        catch {
            throw new ExecutionDenied('Executable dependencies are missing or changed. Create a new draft after correcting them.');
        }
        await tx.run('UPDATE executable_revisions SET published_at=COALESCE(published_at,now()),published_by=COALESCE(published_by,?) WHERE id=?', actor, id);
        await tx.run("INSERT INTO execution_audit(tenant_id,actor,action,revision_id,decision) VALUES(?,?,'publish',?,'allowed')", tenantId, actor, id);
        return { id, digest, published: true };
    });
}
export async function bindExecutable(db: Db, tenantId: number, subjectKind: 'agent' | 'team', subjectId: number, revisionId: string, actor: string, expiresAt: string | null = null, options: { preserveAssignment?: boolean } = {}) {
    if (expiresAt && (!Number.isFinite(Date.parse(expiresAt)) || Date.parse(expiresAt) <= Date.now()))
        throw new ExecutionDenied('Binding expiry must be in the future.');
    return db.withTransaction(async (tx) => {
        const subject = await tx.get(`SELECT id FROM ${subjectKind === 'agent' ? 'agents' : 'teams'} WHERE id=? AND tenant_id=?`, subjectId, tenantId);
        const row = await tx.get<Row>('SELECT * FROM executable_revisions WHERE id=? AND tenant_id=? AND published_at IS NOT NULL AND revoked_at IS NULL FOR UPDATE', revisionId, tenantId);
        if (!subject || !row)
            throw new ExecutionDenied('Subject and published revision must belong to this tenant.');
        await tx.run(`INSERT INTO execution_bindings(tenant_id,subject_kind,subject_id,resource_kind,resource_id,revision_id,changed_by,expires_at)
      VALUES(?,?,?,?,?,?,?,?::timestamptz) ON CONFLICT(tenant_id,subject_kind,subject_id,resource_kind,resource_id)
      DO UPDATE SET revision_id=EXCLUDED.revision_id,enabled=1,expires_at=EXCLUDED.expires_at,changed_by=EXCLUDED.changed_by,updated_at=now()`, tenantId, subjectKind, subjectId, row.resource_kind, row.resource_id, revisionId, actor, expiresAt);
        await tx.run("INSERT INTO execution_audit(tenant_id,actor,action,revision_id,decision) VALUES(?,?,'bind',?,'allowed')", tenantId, actor, revisionId);
        if (!options.preserveAssignment && (row.resource_kind === 'tool' || row.resource_kind === 'mcp_server')) {
            const table = subjectKind === 'agent' ? (row.resource_kind === 'tool' ? 'agent_tool_assignments' : 'agent_mcp_assignments') : (row.resource_kind === 'tool' ? 'team_tool_assignments' : 'team_mcp_assignments');
            const subjectColumn = subjectKind === 'agent' ? 'agent_id' : 'team_id', resourceColumn = row.resource_kind === 'tool' ? 'tool_id' : 'mcp_server_id';
            await tx.run(`INSERT INTO ${table}(${subjectColumn},${resourceColumn},enabled) VALUES(?,?,1) ON CONFLICT(${subjectColumn},${resourceColumn}) DO UPDATE SET enabled=1`, subjectId, row.resource_id);
        }
        return { revision_id: revisionId, subject_kind: subjectKind, subject_id: subjectId };
    });
}
export async function requireAgentExecutionCapability(db: Db, agentId: number, capability: 'tools.execute' | 'host.execute'): Promise<void> {
    const row = await db.get<{
        enabled: number;
    }>('SELECT enabled FROM agent_mcp_capability_policies WHERE agent_id=? AND capability_key=?', agentId, capability);
    if (Number(row?.enabled) !== 1)
        throw new ExecutionDenied(`Agent #${agentId} requires explicit ${capability}.`, capability === 'host.execute' ? 'host_execute_missing' : 'tools_execute_missing');
}
// Both the launch check and the Approvals list resolve live grants for agent a and revision r.
const ACTIVE_BINDING_FOR_AGENT = `r.published_at IS NOT NULL AND r.revoked_at IS NULL
      AND b.enabled=1 AND (b.expires_at IS NULL OR b.expires_at>now())
      AND ((b.subject_kind='agent' AND b.subject_id=a.id) OR (b.subject_kind='team' AND EXISTS(
        SELECT 1 FROM team_members tm JOIN teams te ON te.id=tm.team_id AND te.tenant_id=r.tenant_id
        WHERE tm.agent_id=a.id AND tm.team_id=b.subject_id AND tm.enabled=1 AND te.enabled=1 AND te.deleted_at IS NULL)))`;

export interface McpServerGrant {
    id: number;
    slug: string;
    approved: boolean;
}

export async function listMcpServerGrants(db: Db, tenantId: number, agentIds: number[]): Promise<Map<number, McpServerGrant[]>> {
    const rows = await db.all<{ agent_id: number; resource_id: number; slug: string; approved: boolean }>(`
      SELECT a.id AS agent_id, s.resource_id, s.slug, EXISTS (
        SELECT 1 FROM executable_revisions r JOIN execution_bindings b ON b.revision_id=r.id AND b.tenant_id=r.tenant_id
        WHERE r.tenant_id=a.tenant_id AND r.resource_kind='mcp_server' AND r.resource_id=s.resource_id
          AND ${ACTIVE_BINDING_FOR_AGENT}
      ) AS approved
      FROM (${effectiveAssignmentSql('mcp_server')}) s JOIN agents a ON a.id=s.agent_id AND a.enabled=1
      ORDER BY a.id, s.slug, s.resource_id
    `, tenantId, agentIds, tenantId);
    const byAgent = new Map<number, McpServerGrant[]>();
    for (const row of rows) {
        const id = Number(row.agent_id);
        const servers = byAgent.get(id) ?? [];
        servers.push({ id: Number(row.resource_id), slug: row.slug, approved: row.approved });
        byAgent.set(id, servers);
    }
    return byAgent;
}

/**
 * The published revision bound to an enabled agent for a resource, directly or through one of its
 * teams; a direct binding wins. Checks no execution capability: approvedExecutable does.
 */
export async function findBoundRevision(db: Db, tenantId: number, agentId: number, kind: ExecutableKind, resourceId: number, revisionId?: string): Promise<Row | undefined> {
    return db.get<Row>(`SELECT r.*, b.subject_kind AS bound_subject_kind, b.expires_at AS bound_expires_at, b.credential AS bound_credential FROM executable_revisions r JOIN execution_bindings b ON b.revision_id=r.id AND b.tenant_id=r.tenant_id
    JOIN agents a ON a.id=? AND a.tenant_id=r.tenant_id AND a.enabled=1
    WHERE r.tenant_id=? AND r.resource_kind=? AND r.resource_id=? AND ${ACTIVE_BINDING_FOR_AGENT} AND (?::text IS NULL OR r.id=?)
    ORDER BY CASE WHEN b.subject_kind='agent' THEN 0 ELSE 1 END,b.id LIMIT 1`, agentId, tenantId, kind, resourceId, revisionId ?? null, revisionId ?? null);
}
/** Always reload publication/binding state; no cached authorization survives revocation. */
export async function approvedExecutable(db: Db, tenantId: number, agentId: number, kind: ExecutableKind, resourceId: number, revisionId?: string): Promise<Row> {
    const capability = kind === 'tool' ? 'tools.execute' : 'host.execute';
    await requireAgentExecutionCapability(db, agentId, capability);
    if (kind === 'tool')
        await requireAgentExecutionCapability(db, agentId, 'host.execute');
    if (kind === 'tool' || kind === 'mcp_server') {
        const candidates = kind === 'tool' ? await fetchEffectiveAgentToolRows(db, agentId) : await fetchEffectiveAgentMcpRows(db, agentId);
        const candidate = candidates.find(row => Number(kind === 'tool' ? row.id : row.mcp_server_id) === resourceId);
        if (!candidate)
            throw new ExecutionDenied('Executable or effective assignment is disabled or removed.', 'not_assigned');
        const overrides = decode(candidate.overrides) as Row | null;
        const filters = ['tool_allowlist', 'enforce_tool_allowlist', 'allowed_tools', 'allowedTools', 'allowed_tool_names', 'allowedToolNames', 'toolAllowlist', 'mcp_tool_allowlist', 'mcpToolAllowlist', 'include_tools', 'includeTools'];
        if (overrides && typeof overrides === 'object' && Object.keys(overrides).some(key => !filters.includes(key)))
            throw new ExecutionDenied('Executable overrides must be published as a new revision.');
    }
    const row = await findBoundRevision(db, tenantId, agentId, kind, resourceId, revisionId);
    if (!row)
        throw new ExecutionDenied('No active grant for this published executable revision.', 'not_approved');
    if (executableDigest(decode(row.snapshot)) !== row.digest)
        throw new ExecutionDenied('Published executable integrity check failed.', 'integrity_failed');
    try {
        checkDependencyPins((decode(row.snapshot) as any).dependency_pins);
    }
    catch {
        throw new ExecutionDenied('Published executable dependency changed or is unavailable.', 'dependency_changed');
    }
    return { ...row, snapshot: decode(row.snapshot) };
}
export async function resolvePublishedRows(db: Db, agentId: number, kind: 'tool' | 'mcp_server', rows: Row[]): Promise<Row[]> {
    if (!rows.length)
        return [];
    const agent = await db.get<{
        tenant_id: number;
    }>('SELECT tenant_id FROM agents WHERE id=?', agentId);
    if (!agent)
        throw new ExecutionDenied('Agent not found.');
    const result: Row[] = [];
    for (const row of rows) {
        const overrides = decode(row.overrides) as Row | null;
        if (overrides && typeof overrides === 'object' && Object.keys(overrides).some(k => !['tool_allowlist', 'enforce_tool_allowlist', 'allowed_tools', 'allowedTools', 'allowed_tool_names', 'allowedToolNames', 'toolAllowlist', 'mcp_tool_allowlist', 'mcpToolAllowlist', 'include_tools', 'includeTools'].includes(k)))
            throw new ExecutionDenied('Executable assignment overrides must be published as a new revision.');
        const resourceId = Number(kind === 'tool' ? row.id : row.mcp_server_id);
        const revision = await approvedExecutable(db, Number(agent.tenant_id), agentId, kind, resourceId);
        let snapshot = await resolveExecutableSecrets(db, Number(agent.tenant_id), revision.snapshot) as Row;
        if (kind === 'mcp_server' && isHostedMcpTransport(snapshot.transport) && revision.bound_credential) {
            // The binding's credential (for example this agent's own API key) is added to the
            // server's headers, and wins over a header of the same name.
            const credential = await resolveExecutableSecrets(db, Number(agent.tenant_id), decode(revision.bound_credential)) as Row;
            const own = decode(snapshot.headers);
            snapshot = { ...snapshot, headers: { ...(own && typeof own === 'object' ? own as Row : {}), ...(credential?.headers && typeof credential.headers === 'object' ? credential.headers as Row : {}) } };
        }
        result.push({ ...row, ...snapshot, args: typeof snapshot.args === 'object' ? JSON.stringify(snapshot.args) : snapshot.args, env: typeof snapshot.env === 'object' ? JSON.stringify(snapshot.env) : snapshot.env, headers: snapshot.headers && typeof snapshot.headers === 'object' ? JSON.stringify(snapshot.headers) : snapshot.headers, input_schema: typeof snapshot.input_schema === 'object' ? JSON.stringify(snapshot.input_schema) : snapshot.input_schema, tags: typeof snapshot.tags === 'object' ? JSON.stringify(snapshot.tags) : snapshot.tags, execution_revision_id: revision.id, execution_digest: revision.digest });
    }
    return result;
}
export async function requirePublishedProfile(db: Db, agentId: number, kind: 'agent_runtime' | 'workflow_setup', resourceId: number) {
    const agent = await db.get<{
        tenant_id: number;
    }>('SELECT tenant_id FROM agents WHERE id=?', agentId);
    if (!agent)
        throw new ExecutionDenied('Agent not found');
    const revision = await approvedExecutable(db, Number(agent.tenant_id), agentId, kind, resourceId);
    const current = await resourceSnapshot(db, Number(agent.tenant_id), kind, resourceId);
    if (executableDigest(current) !== revision.digest)
        throw new ExecutionDenied('Execution profile changed; publish and bind the new revision before launching.', 'changed_since_approval');
    return revision;
}

/** A request header name: an RFC 7230 token. */
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,128}$/;
const MAX_CREDENTIAL_HEADERS = 20;
/**
 * Set (or with null, clear) the credential one subject uses with a hosted MCP server: request
 * headers such as `Authorization: Bearer <that agent's key>`. The values are sealed as secret
 * references and stored on the subject's binding, so they are approved with it; only the operator
 * may call this. Returns the header names now set.
 */
export async function setMcpBindingCredential(db: Db, tenantId: number, subjectKind: 'agent' | 'team', subjectId: number, mcpServerId: number, headers: Record<string, unknown> | null, actor: string): Promise<string[]> {
    if (headers !== null) {
        const entries = Object.entries(headers);
        if (entries.length === 0 || entries.length > MAX_CREDENTIAL_HEADERS)
            throw Object.assign(new Error(`A credential needs 1 to ${MAX_CREDENTIAL_HEADERS} headers.`), { status: 400 });
        for (const [name, value] of entries) {
            if (!HEADER_NAME.test(name))
                throw Object.assign(new Error(`Invalid header name: ${name.slice(0, 64)}`), { status: 400 });
            if (typeof value !== 'string' || !value.trim() || /[\r\n\0]/.test(value) || value.length > 8192)
                throw Object.assign(new Error(`Header ${name} needs a single-line value up to 8192 characters.`), { status: 400 });
        }
    }
    return db.withTransaction(async (tx) => {
        const server = await tx.get<Row>('SELECT id, transport FROM mcp_servers WHERE id=? AND tenant_id=?', mcpServerId, tenantId);
        if (!server)
            throw Object.assign(new Error('MCP server not found'), { status: 404 });
        if (!isHostedMcpTransport(server.transport))
            throw Object.assign(new Error('Only hosted (streamable-http or sse) MCP servers take a credential.'), { status: 400 });
        const binding = await tx.get<Row>(`SELECT id, revision_id FROM execution_bindings WHERE tenant_id=? AND subject_kind=? AND subject_id=?
      AND resource_kind='mcp_server' AND resource_id=? AND enabled=1 FOR UPDATE`, tenantId, subjectKind, subjectId, mcpServerId);
        if (!binding)
            throw new ExecutionDenied('Assign and approve this MCP server for the subject before setting its credential.', 'not_approved');
        const sealed = headers === null ? null : await sealExecutableSecrets(tx, tenantId, { headers: Object.fromEntries(Object.entries(headers).map(([name, value]) => [name, String(value).trim()])) });
        await tx.run('UPDATE execution_bindings SET credential=?::jsonb, changed_by=?, updated_at=now() WHERE id=?', sealed === null ? null : JSON.stringify(sealed), actor, binding.id);
        await tx.run("INSERT INTO execution_audit(tenant_id,actor,action,revision_id,decision,details) VALUES(?,?,?,?,'allowed',?::jsonb)", tenantId, actor, headers === null ? 'clear_credential' : 'set_credential', binding.revision_id, JSON.stringify({ subject_kind: subjectKind, subject_id: subjectId, mcp_server_id: mcpServerId, header_names: headers === null ? [] : Object.keys(headers) }));
        return headers === null ? [] : Object.keys(headers);
    });
}
/** The credential header names (never values) bound for a subject on each MCP server. */
export async function mcpBindingCredentialNames(db: Db, tenantId: number, subjectKind: 'agent' | 'team', subjectId: number): Promise<Map<number, string[]>> {
    const rows = await db.all<{ resource_id: number; credential: unknown }>(`SELECT resource_id, credential FROM execution_bindings
    WHERE tenant_id=? AND subject_kind=? AND subject_id=? AND resource_kind='mcp_server' AND enabled=1 AND credential IS NOT NULL`, tenantId, subjectKind, subjectId);
    const names = new Map<number, string[]>();
    for (const row of rows) {
        const credential = decode(row.credential) as Row | null;
        const headers = credential?.headers;
        if (headers && typeof headers === 'object') names.set(Number(row.resource_id), Object.keys(headers as Row).sort());
    }
    return names;
}
