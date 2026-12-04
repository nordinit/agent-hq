import { Router, Request, Response } from 'express';
import { getDb } from '../db/client';
import { resolveTenantIdFromRequest } from '../lib/tenantContext';
import { isPostgresUniqueViolation } from '../lib/postgresErrors';
import { redactMcpServerRow } from '../lib/secretMasking';
import { McpDefinitionError, resolveMcpLaunchTarget } from '../lib/mcpServerDefinition';
import { mcpBindingCredentialNames, setMcpBindingCredential } from '../domains/execution/authority';
import { operatorApprover } from '../domains/execution/operatorApproval';

import { requireNumericId } from '../lib/routeParams';
import { OperatorApproval } from '../domains/execution/operatorApproval';

const router = Router();
// Rejects a non-numeric :id with a 404 before it reaches the database. Must be per-router:
// app.param() does not fire for a param declared on a mounted sub-router.
router.param('id', requireNumericId);

function normalizeJsonText(value: unknown, fallback: string): string {
  if (typeof value === 'string') {
    try {
      return JSON.stringify(JSON.parse(value));
    } catch {
      return value.trim() ? value : fallback;
    }
  }
  if (value == null) return fallback;
  return JSON.stringify(value);
}

router.get('/', async (req: Request, res: Response) => {
  try {
    const db = getDb();
    const tenantId = await resolveTenantIdFromRequest(db, req);
    const rows = await db.all(`
      SELECT *
      FROM mcp_servers
      WHERE tenant_id = ?
      ORDER BY name ASC
    `, tenantId);
    // `env` holds launch credentials (API keys, tokens). Keys stay visible; values are masked.
    return res.json(rows.map((row) => redactMcpServerRow(row as Record<string, unknown>)));
  } catch (err) {
    return res.status(500).json({ error: String(err) });
  }
});

router.get('/:id', async (req: Request, res: Response) => {
  try {
    const db = getDb();
    const tenantId = await resolveTenantIdFromRequest(db, req);
    const row = await db.get('SELECT * FROM mcp_servers WHERE id = ? AND tenant_id = ?', req.params.id, tenantId);
    if (!row) return res.status(404).json({ error: 'MCP server not found' });
    return res.json(redactMcpServerRow(row as Record<string, unknown>));
  } catch (err) {
    return res.status(500).json({ error: String(err) });
  }
});

router.post('/', async (req: Request, res: Response) => {
  try {
    const db = getDb();
    const tenantId = await resolveTenantIdFromRequest(db, req);
    const body = req.body as Record<string, unknown>;
    const { name, slug, description, enabled } = body;

    if (!name || typeof name !== 'string') return res.status(400).json({ error: 'name is required' });
    if (!slug || typeof slug !== 'string') return res.status(400).json({ error: 'slug is required' });
    const target = resolveMcpLaunchTarget(body);

    const result = await db.run(`
      INSERT INTO mcp_servers (tenant_id, name, slug, description, transport, command, args, env, cwd, url, headers, forward_run_identity, enabled)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `, tenantId, name.trim(), slug.trim(), typeof description === 'string' ? description.trim() : '', target.transport, target.command, target.args, target.env, target.cwd, target.url, target.headers, target.forward_run_identity, enabled !== undefined ? (enabled ? 1 : 0) : 1);

    // An MCP server the operator creates is published as created; assigning it binds it.
    await (await OperatorApproval.begin(req, db, tenantId)).markCreated({ mcpServers: [Number(result.lastInsertId)] }).finish();
    const created = await db.get('SELECT * FROM mcp_servers WHERE id = ?', result.lastInsertId);
    return res.status(201).json(redactMcpServerRow(created as Record<string, unknown>));
  } catch (err: any) {
    if (err instanceof McpDefinitionError) return res.status(400).json({ error: err.message });
    if (isPostgresUniqueViolation(err)) {
      return res.status(409).json({ error: 'An MCP server with this slug already exists' });
    }
    return res.status(500).json({ error: String(err) });
  }
});

router.put('/:id', async (req: Request, res: Response) => {
  try {
    const db = getDb();
    const tenantId = await resolveTenantIdFromRequest(db, req);
    const existing = await db.get('SELECT * FROM mcp_servers WHERE id = ? AND tenant_id = ?', req.params.id, tenantId) as Record<string, unknown> | undefined;
    if (!existing) return res.status(404).json({ error: 'MCP server not found' });

    const body = req.body as Record<string, unknown>;
    const { name, slug, description, enabled } = body;
    // A value submitted as the mask this API returned for it means "unchanged" (env and headers).
    const target = resolveMcpLaunchTarget(body, existing);

    const approval = await OperatorApproval.begin(req, db, tenantId, { mcpServers: [Number(req.params.id)] });
    await db.run(`
      UPDATE mcp_servers
      SET name = ?,
          slug = ?,
          description = ?,
          transport = ?,
          command = ?,
          args = ?,
          env = ?,
          cwd = ?,
          url = ?,
          headers = ?,
          forward_run_identity = ?,
          enabled = ?,
          updated_at = to_char(now() AT TIME ZONE 'utc', 'YYYY-MM-DD HH24:MI:SS')
      WHERE id = ? AND tenant_id = ?
    `, typeof name === 'string' ? name.trim() : existing.name, typeof slug === 'string' ? slug.trim() : existing.slug, typeof description === 'string' ? description.trim() : existing.description, target.transport, target.command, target.args, target.env, target.cwd, target.url, target.headers, target.forward_run_identity, enabled !== undefined ? (enabled ? 1 : 0) : existing.enabled, req.params.id, tenantId);

    await approval.finish();
    const updated = await db.get('SELECT * FROM mcp_servers WHERE id = ? AND tenant_id = ?', req.params.id, tenantId);
    return res.json(redactMcpServerRow(updated as Record<string, unknown>));
  } catch (err: any) {
    if (err instanceof McpDefinitionError) return res.status(400).json({ error: err.message });
    if (isPostgresUniqueViolation(err)) {
      return res.status(409).json({ error: 'An MCP server with this slug already exists' });
    }
    return res.status(500).json({ error: String(err) });
  }
});

router.delete('/:id', async (req: Request, res: Response) => {
  try {
    const db = getDb();
    const tenantId = await resolveTenantIdFromRequest(db, req);
    const existing = await db.get('SELECT id FROM mcp_servers WHERE id = ? AND tenant_id = ?', req.params.id, tenantId);
    if (!existing) return res.status(404).json({ error: 'MCP server not found' });
    await db.run(`UPDATE mcp_servers SET enabled = 0, updated_at = to_char(now() AT TIME ZONE 'utc', 'YYYY-MM-DD HH24:MI:SS') WHERE id = ? AND tenant_id = ?`, req.params.id, tenantId);
    return res.json({ ok: true, id: Number(req.params.id) });
  } catch (err) {
    return res.status(500).json({ error: String(err) });
  }
});

export const agentMcpServersRouter = Router({ mergeParams: true });

agentMcpServersRouter.get('/', async (req: Request, res: Response) => {
  try {
    const db = getDb();
    const tenantId = await resolveTenantIdFromRequest(db, req);
    const agentId = req.params.agentId ?? req.params.id;
    const agent = await db.get('SELECT id FROM agents WHERE id = ? AND tenant_id = ?', agentId, tenantId);
    if (!agent) return res.status(404).json({ error: 'Agent not found' });

    const rows = await db.all(`
      SELECT ama.id AS assignment_id,
             ama.agent_id,
             ama.mcp_server_id,
             ama.overrides,
             ama.enabled AS assignment_enabled,
             s.*
      FROM agent_mcp_assignments ama
      JOIN mcp_servers s ON s.id = ama.mcp_server_id
      WHERE ama.agent_id = ? AND s.tenant_id = ?
      ORDER BY s.name ASC
    `, agentId, tenantId);
    const credentials = await mcpBindingCredentialNames(db, tenantId, 'agent', Number(agentId));
    return res.json(rows.map((row) => ({
      ...redactMcpServerRow(row as Record<string, unknown>),
      // Names only: credential values are sealed and never returned.
      credential_header_names: credentials.get(Number((row as Record<string, unknown>).mcp_server_id)) ?? [],
    })));
  } catch (err) {
    return res.status(500).json({ error: String(err) });
  }
});

agentMcpServersRouter.post('/', async (req: Request, res: Response) => {
  try {
    const db = getDb();
    const tenantId = await resolveTenantIdFromRequest(db, req);
    const agentId = req.params.agentId ?? req.params.id;
    const { mcp_server_id, overrides, enabled } = req.body as Record<string, unknown>;

    if (!mcp_server_id) return res.status(400).json({ error: 'mcp_server_id is required' });

    const agent = await db.get('SELECT id FROM agents WHERE id = ? AND tenant_id = ?', agentId, tenantId);
    if (!agent) return res.status(404).json({ error: 'Agent not found' });
    const server = await db.get('SELECT id FROM mcp_servers WHERE id = ? AND tenant_id = ?', mcp_server_id, tenantId);
    if (!server) return res.status(404).json({ error: 'MCP server not found' });

    const result = await db.run(`
      INSERT INTO agent_mcp_assignments (agent_id, mcp_server_id, overrides, enabled)
      VALUES (?, ?, ?, ?)
    `, agentId, mcp_server_id, normalizeJsonText(overrides, '{}'), enabled !== undefined ? (enabled ? 1 : 0) : 1);
    // The operator giving an agent an MCP server binds the server's approved revision to the agent.
    await (await OperatorApproval.begin(req, db, tenantId)).assign({ kind: 'agent', id: Number(agentId) }, 'mcp_server', Number(mcp_server_id)).finish();

    const created = await db.get(`
      SELECT ama.id AS assignment_id,
             ama.agent_id,
             ama.mcp_server_id,
             ama.overrides,
             ama.enabled AS assignment_enabled,
             s.*
      FROM agent_mcp_assignments ama
      JOIN mcp_servers s ON s.id = ama.mcp_server_id
      WHERE ama.id = ?
    `, result.lastInsertId);
    return res.status(201).json(redactMcpServerRow(created as Record<string, unknown>));
  } catch (err: any) {
    if (isPostgresUniqueViolation(err)) {
      return res.status(409).json({ error: 'This MCP server is already assigned to the agent' });
    }
    return res.status(500).json({ error: String(err) });
  }
});

agentMcpServersRouter.delete('/:mcpServerId', async (req: Request, res: Response) => {
  try {
    const db = getDb();
    const tenantId = await resolveTenantIdFromRequest(db, req);
    const agentId = req.params.agentId ?? req.params.id;
    const mcpServerId = req.params.mcpServerId;
    const existing = await db.get(`
      SELECT id FROM agent_mcp_assignments WHERE agent_id = ? AND mcp_server_id = ?
        AND EXISTS (SELECT 1 FROM agents a WHERE a.id = agent_id AND a.tenant_id = ?)
        AND EXISTS (SELECT 1 FROM mcp_servers s WHERE s.id = mcp_server_id AND s.tenant_id = ?)
    `, agentId, mcpServerId, tenantId, tenantId);
    if (!existing) return res.status(404).json({ error: 'Assignment not found' });
    await db.run(`DELETE FROM agent_mcp_assignments WHERE agent_id = ? AND mcp_server_id = ?`, agentId, mcpServerId);
    return res.json({ ok: true });
  } catch (err) {
    return res.status(500).json({ error: String(err) });
  }
});

/**
 * The credential this agent uses with a hosted MCP server, e.g. {"headers": {"Authorization":
 * "Bearer <the agent's own key>"}}. Operator only: setting it approves it. The server must already
 * be assigned and approved for the agent. Values are sealed and never returned; DELETE clears it.
 */
agentMcpServersRouter.put('/:mcpServerId/credential', async (req: Request, res: Response) => {
  try {
    const actor = operatorApprover(req);
    if (!actor) return res.status(403).json({ error: 'Only the operator can set an MCP credential' });
    const db = getDb();
    const tenantId = await resolveTenantIdFromRequest(db, req);
    const agentId = Number(req.params.agentId ?? req.params.id);
    const agent = await db.get('SELECT id FROM agents WHERE id = ? AND tenant_id = ?', agentId, tenantId);
    if (!agent) return res.status(404).json({ error: 'Agent not found' });
    const headers = (req.body as Record<string, unknown>)?.headers;
    if (!headers || typeof headers !== 'object' || Array.isArray(headers)) return res.status(400).json({ error: 'headers must be an object of header names to values' });
    const mcpServerId = Number(req.params.mcpServerId);
    if (!Number.isInteger(mcpServerId) || mcpServerId <= 0) return res.status(404).json({ error: 'MCP server not found' });
    const names = await setMcpBindingCredential(db, tenantId, 'agent', agentId, mcpServerId, headers as Record<string, unknown>, actor);
    return res.json({ ok: true, credential_header_names: names });
  } catch (err: any) {
    return res.status(err?.status ?? 500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

agentMcpServersRouter.delete('/:mcpServerId/credential', async (req: Request, res: Response) => {
  try {
    const actor = operatorApprover(req);
    if (!actor) return res.status(403).json({ error: 'Only the operator can clear an MCP credential' });
    const db = getDb();
    const tenantId = await resolveTenantIdFromRequest(db, req);
    const agentId = Number(req.params.agentId ?? req.params.id);
    const agent = await db.get('SELECT id FROM agents WHERE id = ? AND tenant_id = ?', agentId, tenantId);
    if (!agent) return res.status(404).json({ error: 'Agent not found' });
    const mcpServerId = Number(req.params.mcpServerId);
    if (!Number.isInteger(mcpServerId) || mcpServerId <= 0) return res.status(404).json({ error: 'MCP server not found' });
    await setMcpBindingCredential(db, tenantId, 'agent', agentId, mcpServerId, null, actor);
    return res.json({ ok: true, credential_header_names: [] });
  } catch (err: any) {
    return res.status(err?.status ?? 500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

export default router;
