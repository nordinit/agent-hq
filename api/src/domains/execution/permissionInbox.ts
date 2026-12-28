import { DISPATCH_RETRY_PAUSE_PREFIX } from '../../lib/dispatchRetryPause';
import { createHash } from 'node:crypto';
import type { Db } from '../../db/adapter/types';
import { AGENT_MCP_CAPABILITY_CATALOG } from '../access/catalog';
import { effectiveAssignmentSql } from '../teams/effectiveAssignmentSql';
import { diagnosticReasons } from './permissionEvidence';
import { policyReviewState, policyReviewStates, profiles, saveBaseline, setCapability } from './permissionPolicyReview';

const catalog = new Map<string, (typeof AGENT_MCP_CAPABILITY_CATALOG)[number]>(
  AGENT_MCP_CAPABILITY_CATALOG.map((c) => [c.key, c]),
);
type Evidence = {
  item_key: string;
  occurrences: number;
  last_seen: string;
  server_ids: number[];
  instance_id: number | null;
  task_id: number | null;
  requested: boolean;
  dismissed_revision: string | null;
};
type Agent = { id: number; name: string; projects: { id: number; name: string }[] };
type Role = (typeof profiles)[number];
export interface PermissionItem {
  agent_id: number;
  agent_name: string;
  projects: Agent['projects'];
  key: string;
  label: string;
  description: string;
  revision: string;
  kind: 'grant' | 'change' | 'diagnostic';
  can_decide: boolean;
  can_approve: boolean;
  before: Role[];
  after: Role[];
  baseline_source: string;
  reviewer: string | null;
  reviewed_at: string;
  attempts: number;
  last_seen: string | null;
  task_id: number | null;
  instance_id: number | null;
  servers: string[];
}

async function agentsInScope(db: Db, tenantId: number, agentId?: number) {
  return db.all<Agent>(
    `SELECT a.id,a.name,coalesce((
    SELECT jsonb_agg(jsonb_build_object('id',p.id,'name',p.name) ORDER BY p.id)
    FROM agent_project_memberships m JOIN projects p ON p.id=m.project_id AND p.tenant_id=a.tenant_id
    WHERE m.agent_id=a.id),'[]'::jsonb) AS projects
    FROM agents a WHERE a.tenant_id=? AND a.deleted_at IS NULL AND a.enabled=1
    -- An agent whose every project is archived is put away with them, as in the agents list.
    AND (NOT EXISTS (SELECT 1 FROM agent_project_memberships m WHERE m.agent_id=a.id)
      OR EXISTS (SELECT 1 FROM agent_project_memberships m JOIN projects p ON p.id=m.project_id
        WHERE m.agent_id=a.id AND p.archived_at IS NULL))
    AND (?::bigint IS NULL OR a.id=?) ORDER BY lower(a.name),a.id`,
    tenantId,
    agentId ?? null,
    agentId ?? null,
  );
}

export async function permissionInbox(db: Db, tenantId: number, allowed: ReadonlySet<string> | null, agentId?: number) {
  const agents = await agentsInScope(db, tenantId, agentId);
  const ids = agents.map((a) => a.id);
  if (!ids.length) return [];
  const evidence = await db.all<Evidence & { agent_id: number }>(
    `SELECT * FROM permission_review_items WHERE tenant_id=? AND agent_id=ANY(?::bigint[]) AND resolved=false`,
    tenantId,
    ids,
  );
  const servers = await db.all<{ agent_id: number; slug: string; resource_id: number }>(
    effectiveAssignmentSql('mcp_server'),
    tenantId,
    ids,
    tenantId,
  );
  const tools = await db.all<{ agent_id: number }>(
    `SELECT DISTINCT agent_id FROM (${effectiveAssignmentSql('tool')}) x`,
    tenantId,
    ids,
    tenantId,
  );
  const states = await policyReviewStates(db, ids);
  const items: PermissionItem[] = [];
  for (const agent of agents) {
    const { current, baseline, overrides } = states.get(agent.id)!;
    const assigned = servers.filter((s) => s.agent_id === agent.id);
    const toolAccess = assigned.length > 0 || tools.some((t) => t.agent_id === agent.id);
    const rows = new Map(evidence.filter((e) => e.agent_id === agent.id).map((e) => [e.item_key, e]));
    const keys = new Set([
      ...rows.keys(),
      ...(toolAccess ? ['tools.execute'] : []),
      ...profiles.flatMap((r) => [...current[r], ...baseline.policy[r]]),
    ]);
    for (const key of keys) {
      const e = rows.get(key);
      const definition = catalog.get(key);
      const diagnostic = key.startsWith('diagnostic/');
      if (!diagnostic && !definition) continue;
      const before = profiles.filter((r) => baseline.policy[r].includes(key));
      const desired = profiles.filter((r) => current[r].includes(key));
      const drift = before.join() !== desired.join();
      const blocked = Boolean(e?.requested || e?.occurrences || (key === 'tools.execute' && toolAccess));
      if (!diagnostic && !drift && (!blocked || desired.length === profiles.length)) continue;
      const kind = diagnostic ? 'diagnostic' : drift ? 'change' : 'grant';
      const after = kind === 'grant' ? [...profiles] : desired;
      const revision = createHash('sha256')
        .update(
          JSON.stringify([
            key,
            kind,
            current,
            baseline.policy,
            baseline.reviewed_at,
            agent.projects,
            Array.from(overrides).sort(),
            kind === 'grant' && key === 'tools.execute' ? assigned.map((s) => s.resource_id).sort() : null,
          ]),
        )
        .digest('hex');
      if (e?.dismissed_revision === revision) continue;
      const canDecide = allowed === null || (!diagnostic && allowed.has(key));
      const byEvidence = assigned
        .filter((s) => e?.server_ids.map(Number).includes(Number(s.resource_id)))
        .map((s) => s.slug);
      items.push({
        agent_id: agent.id,
        agent_name: agent.name,
        projects: agent.projects,
        key,
        label: definition?.label ?? 'Blocked operation',
        description:
          definition?.description ?? diagnosticReasons[key.slice('diagnostic/'.length)] ?? diagnosticReasons.forbidden,
        kind,
        revision,
        can_decide: canDecide,
        can_approve: canDecide && !diagnostic,
        before: kind === 'grant' ? desired : before,
        after,
        baseline_source: baseline.source,
        reviewer: baseline.reviewer,
        reviewed_at: baseline.reviewed_at,
        attempts: Number(e?.occurrences ?? 0),
        last_seen: e?.last_seen ?? null,
        task_id: e?.task_id ?? null,
        instance_id: e?.instance_id ?? null,
        servers: byEvidence.length ? byEvidence : key === 'tools.execute' ? assigned.map((s) => s.slug) : [],
      });
    }
  }
  return items;
}

export async function decidePermission(
  db: Db,
  tenantId: number,
  actor: string,
  allowed: ReadonlySet<string> | null,
  input: { agent_id: number; key: string; revision: string; decision: 'approve' | 'deny' | 'dismiss' },
) {
  return db.withTransaction(async (tx) => {
    const agent = await tx.get(
      'SELECT id FROM agents WHERE id=? AND tenant_id=? AND enabled=1 AND deleted_at IS NULL FOR UPDATE',
      input.agent_id,
      tenantId,
    );
    if (!agent) throw Object.assign(new Error('Agent not found.'), { status: 404 });
    const item = (await permissionInbox(tx, tenantId, allowed, input.agent_id)).find((i) => i.key === input.key);
    if (!item || item.revision !== input.revision)
      throw Object.assign(new Error('This review changed. Refresh Approvals before deciding.'), { status: 409 });
    if (!item.can_decide || (input.decision === 'approve' && !item.can_approve))
      throw Object.assign(new Error('This decision requires additional authority.'), { status: 403 });
    if ((input.decision === 'dismiss') !== (item.kind === 'diagnostic'))
      throw Object.assign(new Error('Choose a valid decision for this item.'), { status: 400 });
    if (input.decision === 'approve') {
      const { current, baseline } = await policyReviewState(tx, input.agent_id);
      if (item.kind === 'grant') await setCapability(tx, input.agent_id, item.key, true, current.mode);
      const reviewed = { ...baseline.policy, mode: current.mode };
      for (const role of profiles)
        reviewed[role] = [
          ...reviewed[role].filter((k) => k !== item.key),
          ...(item.after.includes(role) ? [item.key] : []),
        ].sort();
      await saveBaseline(tx, input.agent_id, reviewed, actor);
      if (item.after.length === profiles.length)
        await tx.run(
          'UPDATE permission_review_items SET resolved=true,requested=false WHERE agent_id=? AND item_key=?',
          input.agent_id,
          item.key,
        );
    } else {
      await tx.run(
        `INSERT INTO permission_review_items(tenant_id,agent_id,item_key,dismissed_revision) VALUES(?,?,?,?)
        ON CONFLICT(agent_id,item_key) DO UPDATE SET dismissed_revision=EXCLUDED.dismissed_revision`,
        tenantId,
        input.agent_id,
        item.key,
        item.revision,
      );
    }
    await tx.run(
      "INSERT INTO execution_audit(tenant_id,actor,action,agent_id,decision,details) VALUES(?,?,'permission_review',?,?,?::jsonb)",
      tenantId,
      actor,
      input.agent_id,
      input.decision,
      JSON.stringify({
        key: item.key,
        revision: item.revision,
        before: item.before,
        after: item.after,
        kind: item.kind,
      }),
    );
    const retry =
      input.decision === 'approve' && item.task_id && item.instance_id
        ? await tx.get<{ task_id: number; instance_id: number; dispatch_hold: boolean }>(
            `SELECT t.id AS task_id,j.id AS instance_id, t.paused_at IS NULL AS dispatch_hold FROM tasks t JOIN job_instances j ON j.task_id=t.id
        WHERE t.tenant_id=? AND t.id=? AND t.active_instance_id IS NULL AND (
          (t.paused_at IS NOT NULL AND t.pause_reason LIKE ?)
          OR (t.paused_at IS NULL AND t.dispatch_retry->>'hold' = 'setup' AND t.dispatch_retry->>'instanceId' = j.id::text)
        )
        AND j.id=? AND j.agent_id=? AND j.status='failed' AND NOT EXISTS(SELECT 1 FROM job_instances n WHERE n.task_id=t.id AND n.id>j.id)`,
            tenantId,
            item.task_id,
            DISPATCH_RETRY_PAUSE_PREFIX + '%',
            item.instance_id,
            item.agent_id,
          )
        : null;
    return { decision: input.decision, retry: retry ?? null };
  });
}
