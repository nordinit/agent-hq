import type { LayoutArc } from './workflowGraphLayout';

// Focus follows visible connections. Two highlighted neighbors can still have an unrelated arc.
export function graphFocus(id: string, arcs: Pick<LayoutArc, 'from' | 'to' | 'key' | 'edgeIds'>[]) {
  const nodes = new Set([id]);
  const links = new Set<string>();
  let incoming = 0,
    outgoing = 0;
  for (const arc of arcs) {
    if (arc.from !== id && arc.to !== id) continue;
    nodes.add(arc.from);
    nodes.add(arc.to);
    links.add(arc.key);
    if (arc.from === id) outgoing += arc.edgeIds.length;
    if (arc.to === id) incoming += arc.edgeIds.length;
  }
  return { nodes, links, incoming, outgoing };
}
