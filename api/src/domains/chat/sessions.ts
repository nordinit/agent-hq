import { hostKey } from '../storage/inventory';
import { listRequestRuns } from './requestRuns';
import { randomUUID } from 'crypto';
import { getDb } from '../../db/client';
import {
  buildGatewayDirectSessionKey,
  parseAgentSessionKey,
} from '../../lib/sessionKeys';
import { chatMessageTenantScope, sessionTenantScope } from '../../lib/runtimeTenantScope';
import { type Db } from "../../db/adapter/types";
import { tableColumns as sharedTableColumns } from "../../db/introspection";
import { CLAUDE_CODE_SESSION_KEY_PREFIX } from "../../runtimes/claudeCode/types";

function sessionSlug(sessionKey: string | null | undefined): string | null {
  const parsed = parseAgentSessionKey(sessionKey);
  return parsed?.runtimeSlug ?? null;
}

function readPositiveInteger(value: unknown, fallback: number, max: number): number {
  const parsed = Number(value ?? fallback);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.min(Math.floor(parsed), max);
}

function readOptionalPositiveInteger(value: unknown): number | null {
  if (value === undefined || value === null || value === '') return null;
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

export async function resolveAgentRowForSessionKey(sessionKey: string | null | undefined): Promise<Record<string, unknown> | null> {
  const db = getDb();
  const directAgent = await db.get(`
    SELECT *
    FROM agents
    WHERE session_key = ?
    LIMIT 1
  `, sessionKey ?? null) as Record<string, unknown> | undefined;
  if (directAgent) return directAgent;

  const slug = sessionSlug(sessionKey);
  if (!slug) return null;

  const agent = await db.get(`
    SELECT *
    FROM agents
    WHERE openclaw_agent_id = ?
       OR session_key LIKE ?
       OR session_key LIKE ?
    ORDER BY CASE WHEN openclaw_agent_id = ? THEN 0 ELSE 1 END, id DESC
    LIMIT 1
  `, slug, `agent:${slug}:%`, `agent:%:${slug}:%`, slug) as Record<string, unknown> | undefined;

  return agent ?? null;
}

export async function resolveAgentRowById(agentId: number | null | undefined): Promise<Record<string, unknown> | null> {
  if (typeof agentId !== 'number') return null;
  const db = getDb();
  return (await db.get('SELECT * FROM agents WHERE id = ?', agentId) as Record<string, unknown> | undefined) ?? null;
}

export async function getCanonicalChatSessionKey(agentId: number, channel = 'web'): Promise<string | null> {
  const db = getDb();
  const row = await db.get(`
    SELECT session_key
    FROM canonical_chat_sessions
    WHERE agent_id = ? AND channel = ?
    LIMIT 1
  `, agentId, channel) as { session_key?: string | null } | undefined;
  return typeof row?.session_key === 'string' && row.session_key.trim() ? row.session_key.trim() : null;
}

export async function setCanonicalChatSessionKey(agentId: number, sessionKey: string, channel = 'web'): Promise<string> {
  const db = getDb();
  await db.run(`
    INSERT INTO canonical_chat_sessions (agent_id, channel, session_key, created_at, updated_at)
    VALUES (?, ?, ?, to_char(now() AT TIME ZONE 'utc', 'YYYY-MM-DD HH24:MI:SS'), to_char(now() AT TIME ZONE 'utc', 'YYYY-MM-DD HH24:MI:SS'))
    ON CONFLICT(agent_id, channel)
    DO UPDATE SET session_key = excluded.session_key, updated_at = to_char(now() AT TIME ZONE 'utc', 'YYYY-MM-DD HH24:MI:SS')
  `, agentId, channel, sessionKey);
  return sessionKey;
}

export async function buildDerivedDirectSessionKey(
  sessionKey: string,
  channel = 'web',
  agentId?: number | null,
  rotate = false,
): Promise<string | null> {
  const agent = typeof agentId === 'number'
    ? (await resolveAgentRowById(agentId)) ?? undefined
    : (await resolveAgentRowForSessionKey(sessionKey)) ?? undefined;
  if (!agent) return null;
  const resolvedAgentId = Number(agent.id);
  if (!Number.isFinite(resolvedAgentId)) return null;

  if (!rotate) {
    const existing = await getCanonicalChatSessionKey(resolvedAgentId, channel);
    if (existing) return existing;
  }

  const next = buildGatewayDirectSessionKey(agent, channel, randomUUID());
  if (!next) return null;
  return await setCanonicalChatSessionKey(resolvedAgentId, next, channel);
}

export async function listChatSessions(
  db: Db,
  query: { agent_id?: unknown; instance_id?: unknown; project_id?: unknown; limit?: unknown; offset?: unknown; tenantId?: number; sharedDirectChats?: boolean },
): Promise<Array<Record<string, unknown>>> {
  const agentId = readOptionalPositiveInteger(query.agent_id);
  const instanceId = readOptionalPositiveInteger(query.instance_id);
  const projectId = readOptionalPositiveInteger(query.project_id);
  const limit = readPositiveInteger(query.limit, 50, 500);
  const offset = readPositiveInteger(query.offset, 0, Number.MAX_SAFE_INTEGER);
  const queryLimit = limit + offset;
  const tenantId = query.tenantId;
  const jobInstanceColumns = await sharedTableColumns(db, 'job_instances');
  const hasJobInstanceDurableRunId = jobInstanceColumns.includes('durable_run_id');
  const sharedDirectChats = query.sharedDirectChats === true && projectId !== null;
  const memberAgent = (column: string) =>
    `EXISTS (SELECT 1 FROM agent_project_memberships m WHERE m.agent_id = ${column} AND m.project_id = ?)`;
  // Requests have their own project link, including before any transcript exists.
  // Never apply shared direct-chat membership to a question for a different project.
  const ordinarySession = "ji.run_stage IS DISTINCT FROM 'request'";
  const canonicalFilters = [
    ordinarySession,
    '(?::text IS NULL OR s.agent_id = ?)',
    '(?::text IS NULL OR s.instance_id = ?)',
    sharedDirectChats
      ? `(s.project_id = ? OR (s.project_id IS NULL AND s.task_id IS NULL AND ji.task_id IS NULL AND ${memberAgent('s.agent_id')}))`
      : '(?::text IS NULL OR s.project_id = ?)',
  ];
  const canonicalTenant = tenantId ? await sessionTenantScope(db, 's', tenantId) : { sql: '1 = 1', params: [] };

  const previewTenant = tenantId ? await chatMessageTenantScope(db, 'cm_last', tenantId) : { sql: '1 = 1', params: [] };
  const canonicalRows = await db.all(`
    WITH canonical_sessions AS (
      SELECT
        s.instance_id, ji.run_stage, COALESCE(ji.task_id,s.task_id) AS task_id, ji.status AS run_status,
        ${hasJobInstanceDurableRunId ? 'ji.durable_run_id' : 'NULL'} AS durable_run_id,
        s.external_key AS session_key,
        s.agent_id,
        a.name AS agent_name,
        s.message_count AS message_count,
        COALESCE(s.started_at, s.created_at) AS started_at,
        COALESCE(s.updated_at, s.ended_at, s.started_at, s.created_at) AS last_activity,
        s.project_id,
        p.name AS project_name,
        CASE
          WHEN p.name IS NOT NULL AND TRIM(p.name) != '' THEN lower(replace(trim(p.name), ' ', '-'))
          ELSE NULL
        END AS project_slug,
        CASE
          WHEN s.project_id IS NOT NULL THEN 'task'
          ELSE 'none'
        END AS project_source
      FROM sessions s
      LEFT JOIN agents a ON a.id = s.agent_id
      LEFT JOIN job_instances ji ON ji.id = s.instance_id
      LEFT JOIN projects p ON p.id = s.project_id
      WHERE ${canonicalFilters.join(' AND ')}
        AND ${canonicalTenant.sql}
      ORDER BY last_activity DESC
      LIMIT ?
    )
    SELECT
      cs.*,
      lm.content AS last_message,
      lm.role AS last_role
    FROM canonical_sessions cs
    LEFT JOIN LATERAL (
      SELECT cm_last.content, cm_last.role
      FROM chat_messages cm_last
      WHERE (
        (cs.instance_id IS NOT NULL AND cm_last.instance_id = cs.instance_id)
        OR (cs.instance_id IS NULL AND cm_last.session_key = cs.session_key)
      )
      AND cm_last.agent_id = cs.agent_id AND ${previewTenant.sql}
      ORDER BY cm_last.timestamp DESC
      LIMIT 1
    ) lm ON TRUE
    ORDER BY cs.last_activity DESC
  `, agentId, agentId, instanceId, instanceId, projectId, projectId, ...canonicalTenant.params, queryLimit, ...previewTenant.params) as Array<Record<string, unknown>>;

  const rawLimit = queryLimit;

  const cols = await sharedTableColumns(db, 'chat_messages');
  const hasSessionKey = cols.includes('session_key');
  const hasDurableRunId = cols.includes('durable_run_id');

  const params: unknown[] = [];
  const messageFilters: string[] = [];
  if (agentId) {
    messageFilters.push('cm.agent_id = ?');
    params.push(agentId);
  }
  if (instanceId) {
    messageFilters.push('cm.instance_id = ?');
    params.push(instanceId);
  }
  // Apply narrow lookups inside the materialized step. Excluding indexed sessions
  // first avoids rechecking ownership for every message in their transcripts.
  const filters: string[] = [];
  if (projectId) {
    filters.push(sharedDirectChats
      ? `(t.project_id = ? OR (ji.task_id IS NULL AND ${memberAgent('cm.agent_id')}))`
      : 't.project_id = ?');
    params.push(projectId);
    if (sharedDirectChats) params.push(projectId);
  }
  if (tenantId) {
    const rawTenant = await chatMessageTenantScope(db, 'cm', tenantId);
    filters.push(rawTenant.sql);
    params.push(...rawTenant.params);
  }
  filters.push(ordinarySession);
  params.push(rawLimit);

  const rawWhere = filters.length ? `WHERE ${filters.join(' AND ')}` : '';
  const sessionKeyGroupBy = hasSessionKey && hasDurableRunId
    ? "COALESCE(cm.durable_run_id, CAST(cm.instance_id AS TEXT), cm.session_key)"
    : hasSessionKey
    ? "COALESCE(CAST(cm.instance_id AS TEXT), cm.session_key)"
    : "COALESCE(CAST(cm.instance_id AS TEXT), CAST(cm.agent_id AS TEXT))";
  const rawSourceDurableRunSelect = hasDurableRunId ? 'cm.durable_run_id AS cm_durable_run_id' : 'NULL AS cm_durable_run_id';
  const rawSourceSessionKeySelect = hasSessionKey ? 'cm.session_key AS cm_session_key' : "'' AS cm_session_key";
  const rawGroupDurableRunSelect = hasDurableRunId && hasJobInstanceDurableRunId
    ? 'COALESCE(MAX(ji_durable_run_id), MAX(cm_durable_run_id)) AS durable_run_id'
    : hasDurableRunId
    ? 'MAX(cm_durable_run_id) AS durable_run_id'
    : `${hasJobInstanceDurableRunId ? 'MAX(ji_durable_run_id)' : 'NULL'} AS durable_run_id`;

  const rawRows = await db.all(`
    WITH uncatalogued AS MATERIALIZED (
      SELECT cm.id, cm.agent_id, cm.instance_id, cm.role, cm.content, cm.timestamp
        ${hasSessionKey ? ', cm.session_key' : ''}
        ${hasDurableRunId ? ', cm.durable_run_id' : ''}
        ${cols.includes('tenant_id') ? ', cm.tenant_id' : ''}
      FROM chat_messages cm
      WHERE ${messageFilters.length ? messageFilters.join(' AND ') + ' AND' : ''} NOT EXISTS (
        SELECT 1 FROM sessions sx WHERE sx.agent_id = cm.agent_id AND sx.instance_id = cm.instance_id
      )
      ${hasSessionKey ? `AND NOT EXISTS (
        SELECT 1 FROM sessions sx WHERE sx.agent_id = cm.agent_id AND cm.session_key <> '' AND sx.external_key = cm.session_key
      )` : ''}
    ),
    raw_source AS (
      SELECT
        cm.id,
        cm.instance_id, ji.run_stage, ji.task_id, ji.status AS run_status,
        ${rawSourceDurableRunSelect},
        ${rawSourceSessionKeySelect},
        cm.agent_id,
        cm.role,
        cm.content,
        cm.timestamp,
        a.name AS agent_name,
        ${hasJobInstanceDurableRunId ? 'ji.durable_run_id' : 'NULL'} AS ji_durable_run_id,
        t.project_id AS project_id,
        p.name AS project_name,
        CASE
          WHEN p.name IS NOT NULL AND TRIM(p.name) != '' THEN lower(replace(trim(p.name), ' ', '-'))
          ELSE NULL
        END AS project_slug,
        CASE
          WHEN t.project_id IS NOT NULL THEN 'task'
          ELSE 'none'
        END AS project_source,
        ${sessionKeyGroupBy} AS session_group_key
      FROM uncatalogued cm
      LEFT JOIN agents a ON a.id = cm.agent_id
      LEFT JOIN job_instances ji ON ji.id = cm.instance_id
      LEFT JOIN tasks t ON t.id = ji.task_id
      LEFT JOIN projects p ON p.id = t.project_id
      ${rawWhere}
    ),
    raw_groups AS (
      SELECT
        MAX(instance_id) AS instance_id,
        MAX(run_stage) AS run_stage, MAX(task_id) AS task_id, MAX(run_status) AS run_status,
        ${rawGroupDurableRunSelect},
        MAX(cm_session_key) AS session_key,
        agent_id,
        MAX(agent_name) AS agent_name,
        COUNT(*) AS message_count,
        MIN(timestamp) AS started_at,
        MAX(timestamp) AS last_activity,
        MAX(project_id) AS project_id,
        MAX(project_name) AS project_name,
        MAX(project_slug) AS project_slug,
        MAX(project_source) AS project_source,
        session_group_key
      FROM raw_source
      GROUP BY agent_id, session_group_key
      ORDER BY last_activity DESC
      LIMIT ?
    ),
    raw_last AS (
      SELECT *
      FROM (
        SELECT
          raw_source.*,
          ROW_NUMBER() OVER (
            PARTITION BY agent_id, session_group_key
            ORDER BY timestamp DESC
          ) AS row_number
        FROM raw_source
      ) ranked
      WHERE row_number = 1
    )
    SELECT
      rg.instance_id, rg.run_stage, rg.task_id, rg.run_status,
      rg.durable_run_id,
      rg.session_key,
      rg.agent_id,
      rg.agent_name,
      rg.message_count,
      rg.started_at,
      rg.last_activity,
      rg.project_id,
      rg.project_name,
      rg.project_slug,
      rg.project_source,
      rl.content AS last_message,
      rl.role AS last_role
    FROM raw_groups rg
    LEFT JOIN raw_last rl
      ON rl.agent_id = rg.agent_id
      AND rl.session_group_key = rg.session_group_key
    ORDER BY rg.last_activity DESC
  `, ...params) as Array<Record<string, unknown>>;

  const rawMapped: Array<Record<string, unknown>> = rawRows.map((row) => ({
    ...row,
    project_id: row.project_id ?? null,
    project_name: row.project_name ?? null,
    project_slug: row.project_slug ?? null,
    project_source: row.project_source === 'task' ? 'task' : 'none',
  }));

  const requests = await listRequestRuns(db, { tenantId, agentId, instanceId, projectId, limit: queryLimit });
  const rows: Array<Record<string, unknown>> = [...canonicalRows, ...rawMapped, ...requests]
    .sort((a, b) => String(b.last_activity ?? '').localeCompare(String(a.last_activity ?? '')))
    .slice(offset, offset + limit);
  const ids = rows
    .map(row => row.instance_id)
    .filter(Number.isSafeInteger);
  if (ids.length) {
    const archived = await db.all<{ instance_id: number; agent_id: number; session_key: string }>(`
      SELECT a.instance_id, a.agent_id, a.session_key FROM storage_session_archives a
      JOIN job_instances j ON j.id=a.instance_id AND j.tenant_id=a.tenant_id AND j.agent_id=a.agent_id
        AND j.session_key=a.session_key
      WHERE a.host=? AND a.state<>'restored' AND a.instance_id=ANY(?::bigint[])`, hostKey(), ids);
    for (const row of rows) {
      if (archived.some(a => a.instance_id === row.instance_id
          && a.agent_id === row.agent_id && a.session_key === row.session_key)) {
        row.transcript_archived = true;
      }
    }
  }
  return rows;
}

export async function listChatSessionMessages(
  db: Db,
  rawInstanceId: string,
  query: { session_key?: unknown; durable_run_id?: unknown; limit?: unknown; offset?: unknown; tenantId?: number },
): Promise<unknown[]> {
  const instanceId = rawInstanceId === '0' ? null : Number(rawInstanceId);
  const sessionKey = typeof query.session_key === 'string' ? query.session_key : '';
  const limit = Math.min(Number(query.limit ?? 200), 500);
  const offset = Math.max(Number(query.offset ?? 0), 0);

  const cols = await sharedTableColumns(db, 'chat_messages');
  const hasSessionKey = cols.includes('session_key');
  const hasDurableRunId = cols.includes('durable_run_id');
  const tenantId = query.tenantId;
  const tenantScope = tenantId ? await chatMessageTenantScope(db, 'chat_messages', tenantId) : { sql: '1 = 1', params: [] };

  const selectCols = hasSessionKey
    ? `id, agent_id, instance_id, ${hasDurableRunId ? 'durable_run_id' : 'NULL AS durable_run_id'}, session_key, role, content, timestamp, event_type, event_meta`
    : `id, agent_id, instance_id, ${hasDurableRunId ? 'durable_run_id' : 'NULL AS durable_run_id'}, '' AS session_key, role, content, timestamp, event_type, event_meta`;

  if (instanceId === null) {
    if (hasSessionKey) {
      // Match the whole chat session by key, regardless of instance_id. Direct/agent
      // chats are now saved as per-turn job_instances (like every other agent run), so
      // their rows carry an instance_id; the bubble still loads the conversation by its
      // stable session_key across those turns (and any legacy instance-less rows).
      return await db.all(`
        SELECT ${selectCols}
        FROM chat_messages
        WHERE session_key = ?
          AND ${tenantScope.sql}
        ORDER BY timestamp ASC
        LIMIT ? OFFSET ?
      `, sessionKey, ...tenantScope.params, limit, offset);
    }
    return await db.all(`
      SELECT ${selectCols}
      FROM chat_messages
      WHERE instance_id IS NULL
        AND ${tenantScope.sql}
      ORDER BY timestamp ASC
      LIMIT ? OFFSET ?
    `, ...tenantScope.params, limit, offset);
  }

  const durableRunId = hasDurableRunId && typeof query.durable_run_id === 'string' && query.durable_run_id.trim()
    ? query.durable_run_id.trim()
    : null;
  if (durableRunId) {
    return await db.all(`
      SELECT ${selectCols}
      FROM chat_messages
      WHERE durable_run_id = ?
        AND ${tenantScope.sql}
      ORDER BY timestamp ASC
      LIMIT ? OFFSET ?
    `, durableRunId, ...tenantScope.params, limit, offset);
  }

  const currentDurableRunId = hasDurableRunId && Number.isFinite(instanceId)
    ? (await db.get(`SELECT durable_run_id FROM job_instances WHERE id = ?`, instanceId) as { durable_run_id?: string | null } | undefined)?.durable_run_id ?? null
    : null;
  const durableGuard = currentDurableRunId ? `AND (durable_run_id IS NULL OR durable_run_id = ?)` : '';
  const params = currentDurableRunId
    ? [instanceId, currentDurableRunId, ...tenantScope.params, limit, offset]
    : [instanceId, ...tenantScope.params, limit, offset];

  return await db.all(`
    SELECT ${selectCols}
    FROM chat_messages
    WHERE instance_id = ?
    ${durableGuard}
    AND ${tenantScope.sql}
    ORDER BY timestamp ASC
    LIMIT ? OFFSET ?
  `, ...params);
}

/**
 * When the agent's current chat conversation began.
 *
 * A runtime turn rewrites its instance's session_key to the run's own id, so a
 * conversation cannot be identified by key the way an OpenClaw chat can. The
 * canonical chat session row is the durable anchor instead: rotating the key on
 * "new chat" bumps `updated_at`, and every turn opened after that timestamp
 * belongs to the current conversation. Null means no rotation has happened, so
 * the whole history is one conversation.
 */
export async function getChatSessionStartedAt(agentId: number, channel = 'web'): Promise<string | null> {
  const db = getDb();
  const row = await db.get(`
    SELECT updated_at, created_at
    FROM canonical_chat_sessions
    WHERE agent_id = ? AND channel = ?
    LIMIT 1
  `, agentId, channel) as { updated_at?: string | null; created_at?: string | null } | undefined;
  const value = row?.updated_at ?? row?.created_at ?? null;
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

/**
 * The runtime session the agent's last chat turn ran under, so the next turn can
 * continue it instead of starting cold.
 *
 * Scoped to the current conversation by the same `since` anchor the transcript
 * uses, which is what makes "new chat" mean a new conversation to the agent and
 * not just to the reader: rotating the canonical key moves the anchor past every
 * earlier turn, so none of them is offered as resumable.
 *
 * Only claude-code records a resumable id in its session key. Other runtimes
 * either hold a live session of their own (OpenClaw) or have no equivalent, and
 * simply yield null here.
 */
export async function getResumableChatSessionId(
  db: Db,
  agentId: number,
  options: { since?: string | null; excludeInstanceId?: number | null },
): Promise<string | null> {
  const filters = ["agent_id = ?", "run_stage = 'chat'", 'session_key LIKE ?'];
  const params: unknown[] = [agentId, `${CLAUDE_CODE_SESSION_KEY_PREFIX}%`];

  if (options.since) {
    filters.push('created_at >= ?');
    params.push(options.since);
  }
  if (typeof options.excludeInstanceId === 'number') {
    filters.push('id <> ?');
    params.push(options.excludeInstanceId);
  }

  const row = await db.get(`
    SELECT session_key
    FROM job_instances
    WHERE ${filters.join(' AND ')}
    ORDER BY id DESC
    LIMIT 1
  `, ...params) as { session_key?: string | null } | undefined;

  const sessionKey = typeof row?.session_key === 'string' ? row.session_key.trim() : '';
  if (!sessionKey.startsWith(CLAUDE_CODE_SESSION_KEY_PREFIX)) return null;
  const sessionId = sessionKey.slice(CLAUDE_CODE_SESSION_KEY_PREFIX.length).trim();
  return sessionId || null;
}

/**
 * Messages for a runtime-backed agent's current conversation.
 *
 * Assembled from the chat instances opened since the conversation started, since
 * each turn is its own instance and carries the run's session key rather than the
 * chat's.
 */
export async function listRuntimeChatMessages(
  db: Db,
  agentId: number,
  options: { since?: string | null; limit?: number; tenantId?: number },
): Promise<unknown[]> {
  const limit = Math.min(options.limit ?? 500, 1000);
  const since = options.since ?? null;
  const tenantScope = options.tenantId
    ? await chatMessageTenantScope(db, 'chat_messages', options.tenantId)
    : { sql: '1 = 1', params: [] as unknown[] };

  // Built conditionally rather than `? IS NULL OR created_at >= ?`: a bare null
  // parameter has no inferable type in PostgreSQL and the query fails outright.
  const instanceParams: unknown[] = [agentId];
  let sinceClause = '';
  if (since) {
    sinceClause = 'AND created_at >= ?';
    instanceParams.push(since);
  }

  const instances = await db.all(`
    SELECT id
    FROM job_instances
    WHERE agent_id = ?
      AND run_stage = 'chat'
      ${sinceClause}
    ORDER BY id DESC
    LIMIT 40
  `, ...instanceParams) as Array<{ id: number }>;

  if (instances.length === 0) return [];
  const ids = instances.map(row => row.id);

  // The limit has to bite from the far end: a long conversation outgrows it, and
  // dropping the oldest rows costs scrollback while dropping the newest freezes the
  // transcript on a stale row, so every later turn — including the user's own just-sent
  // message — silently never appears. Selected newest-first, then flipped back into
  // reading order.
  return await db.all(`
    SELECT * FROM (
      SELECT id, agent_id, instance_id, durable_run_id, session_key, role, content, timestamp, event_type, event_meta
      FROM chat_messages
      WHERE instance_id IN (${ids.map(() => '?').join(', ')})
        AND ${tenantScope.sql}
      ORDER BY timestamp DESC, id DESC
      LIMIT ?
    ) recent
    ORDER BY timestamp ASC, id ASC
  `, ...ids, ...tenantScope.params, limit);
}
