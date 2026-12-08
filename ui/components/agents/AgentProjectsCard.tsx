'use client';

import { useEffect, useState } from 'react';
import { api, type Agent, type Project } from '@/lib/api';
import { Card } from '@/components/ui/card';
import { Button } from '@/components/ui/button';

export function AgentProjectsCard({ agent, onChange }: { agent: Agent; onChange(agent: Agent): void }) {
  const [projects, setProjects] = useState<Project[]>([]);
  const [selected, setSelected] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => { api.getProjects().then(setProjects).catch(e => setError(String(e))); }, []);
  const ids = agent.project_ids ?? (agent.project_id == null ? [] : [agent.project_id]);
  async function change(id: number, add: boolean) {
    setBusy(true);
    setError('');
    try {
      await api.changeAgentProject(agent.id, id, add);
      onChange(await api.getAgent(agent.id));
      setSelected('');
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }
  return <Card>
    <h2 className="font-semibold text-white">Projects</h2>
    <p className="mt-1 text-sm text-slate-400">This agent and its connected clients use the same project permissions in each assigned project.</p>
    <ul className="my-3 space-y-1">
      {ids.map(id => <li key={id} className="flex items-center justify-between gap-3">
        <a href={`/projects/${id}`} className="text-amber-300">{projects.find(p => p.id === id)?.name ?? `Project #${id}`}</a>
        <Button size="sm" variant="ghost" disabled={busy} onClick={() => change(id, false)}>Remove</Button>
      </li>)}
    </ul>
    <div className="flex gap-2">
      <select aria-label="Project to assign" value={selected} onChange={e => setSelected(e.target.value)}
        className="rounded border border-slate-600 bg-slate-800 px-2 text-sm">
        <option value="">Select project…</option>
        {projects.filter(p => !ids.includes(p.id)).map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
      </select>
      <Button size="sm" disabled={busy || !selected} onClick={() => change(Number(selected), true)}>Add project</Button>
    </div>
    {error && <p role="alert" className="mt-2 text-sm text-red-300">{error}</p>}
  </Card>;
}
