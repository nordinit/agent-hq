import { effectiveAssignmentSql } from '../teams/effectiveAssignmentSql';
import type { Request, Response } from 'express';
import type { Db } from '../../db/adapter/types';
import { AGENT_MCP_CAPABILITY_CATALOG } from '../access/catalog';
import type { McpApiIdentity } from '../../lib/mcpApiAuth';
import { parseAgentRunIdentity } from '../../lib/agentRunIdentity';

export const diagnosticReasons: Record<string, string> = {
  mcp_scope_denied: 'Check the project, workflow or task this credential may access.',
  mcp_tenant_scope_denied: 'Use a credential belonging to the target tenant.',
  execution_scope_denied: 'Review the assignment and its allowed tools.',
  execution_credential_scope_denied: 'Use a current run credential for the owning run.',
  upstream_unavailable: 'Check the MCP server connection and its credentials.',
  forbidden: 'Review the operation and the credential scope.',
};

const known = new Set<string>(AGENT_MCP_CAPABILITY_CATALOG.map((c) => c.key));

/** Only server-classified missing authority is grantable. Scope and identity denials are diagnostics. */
export async function recordPermissionRefusal(db: Db, req: Request, identity: McpApiIdentity, payload: any) {
  const code = typeof payload?.code === 'string' ? payload.code : 'forbidden';
  const missing: string[] =
    ['mcp_capability_denied', 'mcp_scope_denied', 'delegation_denied'].includes(code) &&
    Array.isArray(payload?.details?.missing_capabilities)
      ? [
          ...new Set<string>(
            payload.details.missing_capabilities.filter((k: unknown) => typeof k === 'string' && known.has(k)),
          ),
        ]
      : [];
  const items = missing.length
    ? missing
    : ['diagnostic/' + (Object.hasOwn(diagnosticReasons, code) ? code : 'forbidden')];
  const run = parseAgentRunIdentity(req.get('x-agent-hq-instance-id'), req.get('x-agent-hq-durable-run-id'));
  const broker = req.originalUrl.split('?')[0].replace(/\/$/, '').endsWith('/execution/authorize');
  await db.withTransaction(async (tx) => {
    const context =
      run &&
      (await tx.get<{ id: number; task_id: number | null }>(
        'SELECT j.id,j.task_id FROM job_instances j JOIN agents a ON a.id=j.agent_id WHERE j.id=? AND j.run_id=? AND j.agent_id=? AND a.tenant_id=?',
        run.instanceId,
        run.durableRunId,
        identity.agentId,
        identity.tenantId,
      ));
    const server =
      broker &&
      Number.isSafeInteger(req.body?.resource_id) &&
      typeof req.body?.revision_id === 'string' &&
      (await tx.get<{ id: number }>(
        `SELECT r.resource_id AS id FROM executable_revisions r
        JOIN (${effectiveAssignmentSql('mcp_server')}) assigned ON assigned.resource_id=r.resource_id
        WHERE r.tenant_id=? AND r.resource_kind='mcp_server' AND r.id=? AND r.resource_id=?`,
        identity.tenantId,
        [identity.agentId],
        identity.tenantId,
        identity.tenantId,
        req.body.revision_id,
        req.body.resource_id,
      ));
    const details = {
      code,
      method: req.method,
      ...(broker && { path: '/execution/authorize' }),
      missing_capabilities: missing,
      server_id: server ? server.id : null,
      task_id: context?.task_id ?? null,
    };
    await tx.run(
      "INSERT INTO execution_audit(tenant_id,agent_id,instance_id,actor,action,decision,details) VALUES(?,?,?,?,?,'denied',?::jsonb)",
      identity.tenantId,
      identity.agentId,
      context?.id ?? null,
      identity.auditActor,
      code === 'upstream_unavailable' ? 'upstream_failure' : 'authorization',
      JSON.stringify(details),
    );
    for (const key of items) {
      await tx.run(
        `INSERT INTO permission_review_items(tenant_id,agent_id,item_key,occurrences,instance_id,task_id,server_ids)
        VALUES(?,?,?,1,?,?,?::bigint[]) ON CONFLICT(agent_id,item_key) DO UPDATE SET
        occurrences=CASE WHEN permission_review_items.resolved THEN 1 ELSE permission_review_items.occurrences+1 END,
        server_ids=ARRAY(SELECT DISTINCT unnest(CASE WHEN permission_review_items.resolved THEN EXCLUDED.server_ids ELSE permission_review_items.server_ids || EXCLUDED.server_ids END)),
        instance_id=EXCLUDED.instance_id,task_id=EXCLUDED.task_id,last_seen=now(),resolved=false`,
        identity.tenantId,
        identity.agentId,
        key,
        context?.id ?? null,
        context?.task_id ?? null,
        server ? [server.id] : [],
      );
    }
  });
}

/** Record the final authenticated 403, including denials issued by downstream route handlers. */
export function observePermissionRefusals(db: Db, req: Request, res: Response, identity: McpApiIdentity) {
  const send = res.json.bind(res);
  res.json = (body: unknown) => {
    if (res.statusCode !== 403) return send(body);
    res.json = send;
    void recordPermissionRefusal(db, req, identity, body)
      .catch(() => console.warn('[permissions] Could not record a refusal for agent', identity.agentId))
      .finally(() => send(body));
    return res;
  };
}
