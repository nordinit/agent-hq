'use client';

import { useEffect, useState } from 'react';
import { api, type AgentMcpToolAccessPreview } from '@/lib/api';

export function useMcpToolAccessPreview(agentId: number, enabled: string[] | undefined, keyRole: string | undefined) {
  const [attempt, setAttempt] = useState(0);
  const request = JSON.stringify([agentId, enabled, keyRole, attempt]);
  const [result, setResult] = useState<{ request: string; preview?: AgentMcpToolAccessPreview; error?: string }>();
  useEffect(() => {
    let current = true;
    const timer = setTimeout(() => {
      api.previewAgentMcpPermissions(agentId, enabled, keyRole)
        .then(preview => { if (current) setResult({ request, preview }); })
        .catch(error => { if (current) setResult({ request, error: error instanceof Error ? error.message : String(error) }); });
    }, 200);
    return () => { current = false; clearTimeout(timer); };
  }, [agentId, enabled, keyRole, request]);
  return { ...(result?.request === request ? result : undefined), retry: () => setAttempt(n => n + 1) };
}

export function McpToolAccessPreview({ preview, onRoleChange }: {
  preview: AgentMcpToolAccessPreview; onRoleChange: (role: string) => void;
}) {
  const [query, setQuery] = useState('');
  const tools = preview.tools.filter(tool => `${tool.name} ${tool.reason}`.toLowerCase().includes(query.trim().toLowerCase()))
    .sort((a, b) => Number(b.available) - Number(a.available) || a.name.localeCompare(b.name));
  return <section className="space-y-3 px-4 py-4 sm:px-6">
    <h3 className="text-sm font-semibold text-slate-100">{preview.available_count} of {preview.tools.length} MCP {preview.tools.length === 1 ? 'tool' : 'tools'} available</h3>
    <p className="text-xs text-slate-400">Project and active task restrictions still apply to each call. Clients may need to refresh their tool list after saving.</p>
    {preview.key_roles.length > 1 && <label className="text-xs text-slate-400">Preview key authority <select
      className="ml-2 rounded border border-slate-700 bg-slate-900 p-1" value={preview.key_role}
      onChange={event => onRoleChange(event.target.value)}>
      {preview.key_roles.map(role => <option key={role} value={role}>{role}</option>)}
    </select></label>}
    <input aria-label="Filter MCP tools" placeholder="Find a tool or permission…" value={query} onChange={event => setQuery(event.target.value)}
      className="w-full rounded border border-slate-700 bg-slate-900 px-3 py-2 text-sm text-slate-200" />
    <ul className="divide-y divide-slate-800">{tools.map(tool => <li key={tool.name} className="py-2 text-xs">
      <div className="flex flex-wrap items-center gap-2"><span className={tool.available ? 'text-emerald-300' : 'text-slate-400'}>{tool.available ? 'Available' : 'Unavailable'}</span>
        <span className="break-all font-mono text-slate-300">{tool.name}</span></div>
      <p className="mt-1 text-slate-400">{tool.reason}</p>
    </li>)}</ul>
    {!tools.length && <p className="text-sm text-slate-400">No matching tools.</p>}
  </section>;
}
