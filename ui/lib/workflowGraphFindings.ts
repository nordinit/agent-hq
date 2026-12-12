import type { WorkflowGraph } from '@/lib/api';

export function graphFindings(graph: Pick<WorkflowGraph, 'lint' | 'nodes'> | null) {
  // Human-only queues never launch a runtime. A mixed queue still needs its retry note.
  const humanOnly = new Set<string>();
  for (const node of graph?.nodes ?? []) {
    const live = node.assignments.filter(a => a.enabled && a.effective_for_workflow !== false);
    if (live.length && live.every(a => a.person_id != null)) humanOnly.add(node.id);
  }
  const findings = (graph?.lint ?? []).filter(f =>
    !(f.severity === 'info' && f.code === 'runtime_failed_unrouted' && f.node && humanOnly.has(f.node)),
  );
  const problemNodes = new Set<string>();
  const problemEdges = new Set<string>();
  for (const f of findings) {
    if (f.severity === 'info') continue;
    if (f.node) problemNodes.add(f.node);
    if (f.edge) problemEdges.add(f.edge);
  }
  return { findings, problemNodes, problemEdges };
}
