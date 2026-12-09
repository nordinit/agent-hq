import type { IncomingMessage } from 'http';
import type { Db } from '../../db/adapter/types';
import { getDb } from '../../db/client';
import { requirePublishedProfile } from '../../domains/execution/authority';
import { authenticatePerson } from '../../domains/people/accounts';
import { parseAgentSessionKey, resolveRuntimeAgentSlug, toGatewaySessionKey, type AgentSessionIdentity } from '../../lib/sessionKeys';
import { getDefaultGatewayUrl } from './gatewayUrl';
import type { SessionContext } from './sessionContext';

interface GatewayAgent extends AgentSessionIdentity {
  id: number;
  tenant_id: number;
  hooks_url: string | null;
}

export async function tenantGatewayAgent(db: Db, agentId: number, tenantId: number) {
  const agents = await db.all<GatewayAgent>(`
    SELECT id, tenant_id, name, session_key, openclaw_agent_id, hooks_url FROM agents
    WHERE COALESCE(agent_kind, 'managed') <> 'external' AND COALESCE(runtime_type, 'openclaw') = 'openclaw'`);
  const agent = agents.find(row => row.id === agentId && row.tenant_id === tenantId);
  const slug = resolveRuntimeAgentSlug(agent)?.toLowerCase();
  if (!agent || !slug || agents.some(other => other.tenant_id !== tenantId && resolveRuntimeAgentSlug(other)?.toLowerCase() === slug)) return null;
  return agent;
}

export async function resolveTenantDirectChat(db: Db, agentId: number, tenantId: number, sessionKey: string) {
  const parsed = parseAgentSessionKey(sessionKey);
  if (parsed?.scope !== 'direct' && parsed?.scope !== 'main') return null;
  const agent = await tenantGatewayAgent(db, agentId, tenantId);
  if (!agent) return null;
  if (!agent.openclaw_agent_id && !agent.hooks_url) {
    // A display name alone cannot bind a new directory entry to a host gateway identity.
    await requirePublishedProfile(db, agent.id, 'agent_runtime', agent.id);
  }
  // Older direct conversations may only have a transcript or a per-turn instance.
  const owners = await db.all<{ agent_id: number; tenant_id: number }>(`
    SELECT id AS agent_id, tenant_id FROM agents WHERE session_key = ?
    UNION SELECT c.agent_id, a.tenant_id FROM canonical_chat_sessions c JOIN agents a ON a.id = c.agent_id WHERE c.session_key = ?
    UNION SELECT r.agent_id, COALESCE(r.tenant_id, a.tenant_id) FROM job_instances r LEFT JOIN agents a ON a.id = r.agent_id WHERE r.session_key = ?
    UNION SELECT m.agent_id, COALESCE(m.tenant_id, a.tenant_id) FROM chat_messages m LEFT JOIN agents a ON a.id = m.agent_id WHERE m.session_key = ?
    UNION SELECT s.agent_id, COALESCE(s.tenant_id, a.tenant_id) FROM sessions s LEFT JOIN agents a ON a.id = s.agent_id WHERE s.external_key = ?`,
    sessionKey, sessionKey, sessionKey, sessionKey, sessionKey);
  if (!owners.length || owners.some(row => row.agent_id !== agent.id || row.tenant_id !== tenantId)) return null;
  const gatewayKey = toGatewaySessionKey(sessionKey, agent);
  if (!gatewayKey) return null;
  const context: SessionContext = { agentId, tenantId, sessionKey, instanceId: null, durableRunId: null };
  return { context, gatewayKey, agent };
}

export async function agentGatewayUrl(agent: GatewayAgent) {
  if (!agent.hooks_url) return getDefaultGatewayUrl();
  const hooks = new URL(agent.hooks_url);
  return `${hooks.protocol === 'https:' ? 'wss:' : 'ws:'}//${hooks.host}`;
}

async function authorizeSocket(req: IncomingMessage, token: string) {
  const db = getDb();
  const person = await authenticatePerson(db, token);
  if (!person?.tenant_operator) return null;
  const params = new URL(req.url ?? '/', 'http://localhost').searchParams;
  const agentId = Number(params.get('agentId'));
  if (!Number.isSafeInteger(agentId) || agentId <= 0) return null;
  const target = await resolveTenantDirectChat(db, agentId, person.tenant_id, params.get('sessionKey') ?? '');
  if (!target) return null;
  const gatewayUrl = await agentGatewayUrl(target.agent);
  return {
    ...target, gatewayUrl,
    async stillAuthorized() {
      const current = await authenticatePerson(db, token);
      return Boolean(current?.tenant_operator && current.tenant_id === person.tenant_id
        && await db.get('SELECT id FROM agents WHERE id = ? AND tenant_id = ?', agentId, person.tenant_id));
    },
  };
}

export const tenantChatSockets = new WeakMap<IncomingMessage, NonNullable<Awaited<ReturnType<typeof authorizeSocket>>>>();
export async function bindTenantChatSocket(req: IncomingMessage, token: string) {
  const socket = await authorizeSocket(req, token);
  if (!socket) return false;
  tenantChatSockets.set(req, socket);
  return true;
}
