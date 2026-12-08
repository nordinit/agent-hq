import type { Db } from '../db/adapter/types';
import { AGENT_MCP_CAPABILITY_CATALOG, resolveEffectiveAgentMcpPermissionState, type McpApiIdentity } from '../lib/mcpApiAuth';
import { buildEffectiveAccess } from './accessView';

/** Uses the presented key's role, never the operator summary's strongest key role. */
export async function resolveMcpEffectiveAccess(db: Db, identity: McpApiIdentity) {
  const state = await resolveEffectiveAgentMcpPermissionState(db, identity);
  // Authentication already validates the agent/key binding, including super-admin keys
  // whose key tenant can differ from the identity's home tenant.
  const agent = await db.get<{ name: string; project_id: number | null; project_name: string | null; projects: {id: number; name: string}[]; uses_oauth: boolean }>(`
    SELECT a.name, a.project_id, p.name AS project_name,
      COALESCE((SELECT jsonb_agg(jsonb_build_object('id', mp.id, 'name', mp.name) ORDER BY mp.name)
        FROM agent_project_memberships m JOIN projects mp ON mp.id = m.project_id WHERE m.agent_id = a.id), '[]'::jsonb) AS projects, k.oauth_grant_id IS NOT NULL AS uses_oauth
    FROM agents a JOIN mcp_api_keys k ON k.agent_id = a.id AND k.id = ?
    LEFT JOIN projects p ON p.id = a.project_id WHERE a.id = ?
  `, identity.keyId, identity.agentId);
  if (!agent) throw new Error('MCP identity is no longer available');
  return buildEffectiveAccess({
    identity: { agent_name: agent.name, project_name: agent.project_name, projects: agent.projects, auth_method: agent.uses_oauth ? 'oauth' : 'api_key', agent_id: identity.agentId, agent_slug: identity.agentSlug, key_id: identity.keyId, key_role: identity.keyRole,
      tenant_id: identity.tenantId, project_id: agent.project_id == null ? null : Number(agent.project_id) },
    policy_mode: state.policyMode,
    default_policy: state.defaultPolicy,
    enabled_capabilities: [...state.enabledCapabilities],
    scopes: AGENT_MCP_CAPABILITY_CATALOG.filter(capability => state.enabledCapabilities.has(capability.key))
      .map(capability => ({ capability: capability.key, description: capability.description })),
  });
}
