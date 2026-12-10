import { createHash } from 'node:crypto';
import type { Db } from '../../db/adapter/types';
import { AGENT_MCP_CAPABILITY_CATALOG, type AgentMcpDefaultPolicy } from '../access/catalog';

export const profiles = ['scoped_runtime', 'trusted_admin'] as const;
export type ReviewedPolicy = { mode: 'default' | 'explicit' } & Record<AgentMcpDefaultPolicy, string[]>;
export type Baseline = { policy: ReviewedPolicy; source: string; reviewer: string | null; reviewed_at: string };
export type Override = { capability_key: string; enabled: number };

type PolicyRecord = Baseline & { agent_id: number; explicit: Override[]; overrides: Override[] };
function readRecord(row: PolicyRecord) {
  const enabled = row.explicit
    .filter((c) => Number(c.enabled) === 1)
    .map((c) => c.capability_key)
    .sort();
  const overrides = new Map(row.overrides.map((c) => [c.capability_key, Number(c.enabled) === 1]));
  const defaults = (role: AgentMcpDefaultPolicy) =>
    AGENT_MCP_CAPABILITY_CATALOG.filter((c) => overrides.get(c.key) ?? c.defaultEnabled[role])
      .map((c) => String(c.key))
      .sort();
  const current: ReviewedPolicy = row.explicit.length
    ? { mode: 'explicit', scoped_runtime: enabled, trusted_admin: enabled }
    : { mode: 'default', scoped_runtime: defaults('scoped_runtime'), trusted_admin: defaults('trusted_admin') };
  return { baseline: row as Baseline, current, overrides };
}

export async function policyReviewStates(db: Db, agentIds: number[]) {
  const rows = await db.all<PolicyRecord>(
    `SELECT b.*,
    coalesce((SELECT jsonb_agg(jsonb_build_object('capability_key',p.capability_key,'enabled',p.enabled))
       FROM agent_mcp_capability_policies p WHERE p.agent_id=b.agent_id),'[]'::jsonb) AS explicit,
    coalesce((SELECT jsonb_agg(jsonb_build_object('capability_key',o.capability_key,'enabled',o.enabled))
       FROM permission_default_overrides o WHERE o.agent_id=b.agent_id),'[]'::jsonb) AS overrides
    FROM agent_permission_baselines b WHERE b.agent_id=ANY(?::bigint[])`,
    agentIds,
  );
  return new Map(rows.map((row) => [row.agent_id, readRecord(row)]));
}

export async function policyReviewState(db: Db, agentId: number) {
  const state = (await policyReviewStates(db, [agentId])).get(agentId);
  if (!state) throw Object.assign(new Error('Agent permission baseline unavailable.'), { status: 404 });
  return state;
}

export async function saveBaseline(db: Db, agentId: number, policy: ReviewedPolicy, actor: string) {
  const revision = createHash('sha256')
    .update(JSON.stringify([policy.mode, policy.scoped_runtime, policy.trusted_admin]))
    .digest('hex');
  await db.run(
    `INSERT INTO execution_audit(tenant_id,agent_id,actor,action,decision,details)
    SELECT a.tenant_id,a.id,?,'permission_policy_review','allowed',
      jsonb_build_object('previous',b.policy,'previous_source',b.source,'reviewed',?::jsonb,'scope','all_assigned_projects','revision',?::text)
    FROM agents a JOIN agent_permission_baselines b ON b.agent_id=a.id WHERE a.id=?`,
    actor,
    JSON.stringify(policy),
    revision,
    agentId,
  );
  await db.run(
    "UPDATE agent_permission_baselines SET policy=?::jsonb,source='reviewed',reviewer=?,reviewed_at=now() WHERE agent_id=?",
    JSON.stringify(policy),
    actor,
    agentId,
  );
}

export async function requestCapability(db: Db, agentId: number, key: string) {
  await db.run(
    `INSERT INTO permission_review_items(tenant_id,agent_id,item_key,requested)
    SELECT tenant_id,id,?,true FROM agents WHERE id=? ON CONFLICT(agent_id,item_key) DO UPDATE
    SET requested=true,resolved=false,last_seen=now()`,
    key,
    agentId,
  );
}

export async function setCapability(
  db: Db,
  agentId: number,
  key: string,
  enable: boolean,
  mode: ReviewedPolicy['mode'],
) {
  if (mode === 'default') {
    await db.run(
      `INSERT INTO permission_default_overrides(agent_id,capability_key,enabled) VALUES(?,?,?)
      ON CONFLICT(agent_id,capability_key) DO UPDATE SET enabled=EXCLUDED.enabled`,
      agentId,
      key,
      Number(enable),
    );
  } else {
    await db.run(
      `INSERT INTO agent_mcp_capability_policies(agent_id,capability_key,enabled) VALUES(?,?,?)
      ON CONFLICT(agent_id,capability_key) DO UPDATE SET enabled=EXCLUDED.enabled`,
      agentId,
      key,
      Number(enable),
    );
  }
}
