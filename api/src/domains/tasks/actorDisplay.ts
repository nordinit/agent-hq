import type { Db } from '../../db/adapter/types';
import { OPERATOR_ACTOR } from '../../lib/operatorActor';
import { resolveRuntimeAgentSlug } from '../../lib/sessionKeys';

/** Display names are read-time metadata; stored audit actors remain unchanged. */
export async function taskActorDisplayNames(db: Db, taskId: number) {
  return agentDisplayNames(db, { taskId });
}

async function agentDisplayNames(db: Db, scope: { taskId: number } | { tenantId: number | null }) {
  const agents = await db.all<{
    id: number; name: string; slug: string | null; openclaw_agent_id: string | null; session_key: string | null;
  }>(`
    SELECT id, name, slug, openclaw_agent_id, session_key
    FROM agents
    WHERE tenant_id = ${'taskId' in scope ? '(SELECT tenant_id FROM tasks WHERE id = ?)' : '?'}
  `, 'taskId' in scope ? scope.taskId : scope.tenantId);
  const aliases = new Map<string, { id: number; name: string } | null>();
  for (const agent of agents) {
    const name = agent.name?.trim();
    if (!name) continue;
    for (const alias of [name, agent.slug, agent.openclaw_agent_id, agent.session_key,
      resolveRuntimeAgentSlug(agent), `agent:${agent.id}`, `Agent #${agent.id}`]) {
      if (!alias?.trim()) continue;
      const key = alias.trim().toLowerCase();
      // An ambiguous historical label cannot safely identify an agent.
      const previous = aliases.get(key);
      aliases.set(key, previous === undefined || previous?.id === agent.id ? { id: agent.id, name } : null);
    }
  }
  return (actor: unknown): string => typeof actor === 'string'
    ? aliases.get(actor.trim().toLowerCase())?.name ?? actor
    : '';
}

/** Decorate a page of notes for people, keeping the stored actor intact for agent context. */
export async function withNoteAuthorNames<T extends Record<string, unknown>>(
  db: Db, tenantId: number | null, notes: T[],
) {
  if (!notes.length) return [];
  const users = new Map<string, string>();
  for (const { author } of notes) {
    if (typeof author === 'string' && /^user:[1-9]\d*$/.test(author)) {
      users.set(author, `User #${author.slice(5)}`);
    }
  }
  if (users.size) {
    const people = await db.all<{ id: number; name: string }>(
      "SELECT id, name FROM people WHERE tenant_id = ? AND ('user:' || id) = ANY(?::text[])",
      tenantId, [...users.keys()],
    );
    for (const person of people) users.set(`user:${person.id}`, person.name);
  }
  const hasAgents = notes.some(({ author }) => author !== OPERATOR_ACTOR && !users.has(String(author)));
  const agentName = hasAgents ? await agentDisplayNames(db, { tenantId }) : undefined;
  return notes.map(note => ({
    ...note,
    author_display_name: note.author === OPERATOR_ACTOR
      ? 'Operator'
      : users.get(String(note.author)) ?? agentName?.(note.author),
  }));
}
