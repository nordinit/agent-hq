import type { Agent } from './api/types';

export function agentModel(agent: Agent) {
  if (agent.agent_kind === 'external') return '';
  const config = agent.runtime_config;
  return (
    agent.model?.trim() ||
    (config && 'model' in config && typeof config.model === 'string' ? config.model.trim() : '')
  );
}

export function matchesAgent(
  agent: Agent,
  filters: {
    query: string;
    runtimes: string[];
    models: string[];
    kind: string;
    enabled: string;
  },
) {
  const q = filters.query.trim().toLowerCase();
  return (
    agent.agent_kind !== 'integration' &&
    (!q || [agent.name, agent.slug, agent.openclaw_agent_id].some((value) => value?.toLowerCase().includes(q))) &&
    (!filters.kind || filters.kind === (agent.agent_kind ?? 'managed')) &&
    (!filters.enabled || filters.enabled === (agent.enabled === 0 ? 'disabled' : 'enabled')) &&
    (!filters.runtimes.length ||
      (agent.agent_kind !== 'external' && filters.runtimes.includes(agent.runtime_type ?? 'openclaw'))) &&
    (!filters.models.length || filters.models.includes(agentModel(agent) || 'unconfigured'))
  );
}
