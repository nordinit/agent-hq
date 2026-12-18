import { withStatus } from '../routing/scope';
import type { WorkflowDefinition } from './schema';

type Edge = WorkflowDefinition['transitions'][number];

// Each stage has at most one shortest path stored per direction. Enumerating every
// route would be exponential even without a rework loop.
function shortestPaths(edges: Edge[], sources: string[], reverse = false) {
  const queue = [...sources];
  const paths = new Map<string, Edge[]>(sources.map(source => [source, []]));
  for (const current of queue) {
    const route = paths.get(current)!;
    for (const edge of edges) {
      const [from, to] = reverse ? [edge.to, edge.from] : [edge.from, edge.to];
      if (from !== current || paths.has(to)) continue;
      paths.set(to, reverse ? [edge, ...route] : [...route, edge]);
      queue.push(to);
    }
  }
  return paths;
}

export function simulateDefinition({ stages, transitions, task_type }: WorkflowDefinition) {
  if (task_type === 'all' || task_type === 'all_task_types') {
    throw withStatus('Choose a specific task type instead of a wildcard.', 400);
  }
  const byKey = new Map(stages.map(stage => [stage.key, stage]));
  if (byKey.size !== stages.length) throw withStatus('Each stage needs a unique key.', 400);
  const ending = stages.filter(stage => stage.terminal);
  if (!ending.length || stages[0].terminal) throw withStatus('Begin with a working stage and include a terminal stage.', 400);
  if (ending.some(stage => stage.agent_id)) throw withStatus('Terminal stages cannot have an agent.', 400);

  const routes = new Set<string>();
  const gates = new Map<string, string>();
  for (const { from, to, outcome, evidence = [] } of transitions) {
    if (!byKey.has(from) || !byKey.has(to)) throw withStatus(`Unknown stage in ${from} → ${to}.`, 400);
    if (byKey.get(from)!.terminal) throw withStatus(`Terminal stage "${from}" cannot have transitions.`, 400);
    const key = from + ':' + outcome;
    if (routes.has(key)) throw withStatus(`Only one destination is allowed for "${outcome}" in "${from}".`, 400);
    routes.add(key);
    if (new Set(evidence).size !== evidence.length) throw withStatus(`Duplicate evidence key for "${outcome}".`, 400);
    // Gates are scoped to a task type and outcome, not a single edge.
    const fields = [...evidence].sort().join(',');
    if (gates.has(outcome) && gates.get(outcome) !== fields) {
      throw withStatus(`Use the same evidence fields for every "${outcome}" transition or choose a different outcome.`, 400);
    }
    gates.set(outcome, fields);
  }

  const entry = stages[0].key;
  const prefixes = shortestPaths(transitions, [entry]);
  const suffixes = shortestPaths(transitions, ending.map(stage => stage.key), true);
  for (const { key } of stages) {
    if (!prefixes.has(key)) throw withStatus(`Stage "${key}" is unreachable from "${entry}".`, 400);
    if (!suffixes.has(key)) throw withStatus(`Stage "${key}" has no path to a terminal stage.`, 400);
  }

  // Sample each ending first, then exercise uncovered branches, including rework.
  const routesToShow = ending.map(stage => prefixes.get(stage.key)!);
  const covered = new Set(routesToShow.flat());
  for (const edge of transitions) {
    if (covered.has(edge)) continue;
    const route = [...prefixes.get(edge.from)!, edge, ...suffixes.get(edge.to)!];
    routesToShow.push(route);
    route.forEach(item => covered.add(item));
  }
  return routesToShow.map(route => ({
    statuses: [entry, ...route.map(edge => edge.to)],
    outcomes: route.map(edge => edge.outcome),
  }));
}
