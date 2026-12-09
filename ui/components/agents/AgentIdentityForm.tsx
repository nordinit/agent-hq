'use client';

import { useNamedSession } from '@/components/AppShell';
import { useState, type FormEvent } from 'react';
import { api, type Agent, type Project } from '@/lib/api';
import { Button } from '@/components/ui/button';

interface Props {
  agent?: Agent;
  kind?: 'managed' | 'external';
  projects: Project[];
  initialProjectId?: number | null;
  onSave(agent: Agent): void;
  onCancel(): void;
}

export function AgentIdentityForm({ agent, kind = 'external', projects, initialProjectId, onSave, onCancel }: Props) {
  const tenantOperator = useNamedSession()?.tenant_operator;
  const [runtime, setRuntime] = useState<NonNullable<Agent['runtime_type']>>('codex');
  const [instructions, setInstructions] = useState(agent?.job_instructions ?? '');
  const [name, setName] = useState(agent?.name ?? '');
  const [role, setRole] = useState(agent?.role ?? '');
  const [project, setProject] = useState(agent?.project_id ?? initialProjectId ?? '');
  const [oauth, setOauth] = useState(agent?.oauth_selectable ?? false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  async function save(event: FormEvent) {
    event.preventDefault();
    setSaving(true);
    setError('');
    const fields = { name: name.trim(), role: role.trim(), ...(agent ? {} : { project_id: Number(project) }), ...(kind === 'managed' ? {job_instructions: instructions, ...(!agent && {runtime_type: runtime})} : (!tenantOperator && {oauth_selectable: oauth})) };
    try {
      onSave(agent ? await api.updateAgent(agent.id, fields) : await api.createAgent({ ...fields, agent_kind: kind }));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSaving(false);
    }
  }
  const input = 'mt-1 block w-full rounded border border-slate-600 bg-slate-800 px-3 py-2 text-white';
  return <form onSubmit={save} className="space-y-4 text-sm text-slate-300">
    <div className="grid gap-4 sm:grid-cols-2">
      <label>Name<input className={input} required value={name} onChange={e => setName(e.target.value)} /></label>
      <label>Role<input className={input} value={role} onChange={e => setRole(e.target.value)} /></label>
      {!agent && <label>Initial project<select className={input} required value={project} onChange={e => setProject(Number(e.target.value) || '')}>
        <option value="">Select a project</option>
        {projects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
      </select></label>}
    </div>
    {kind === 'managed' && <>
      {!agent && <label>Runtime<select className={input} value={runtime} onChange={e => setRuntime(e.target.value as typeof runtime)}>
        <option value="codex">Codex</option><option value="claude-code">Claude Code</option><option value="openclaw">OpenClaw</option>
      </select></label>}
      <label>Job instructions<textarea className={input} value={instructions} onChange={e => setInstructions(e.target.value)} /></label>
    </>}
    {kind === 'external' && !tenantOperator && <label className="flex items-center gap-2"><input type="checkbox" checked={oauth} onChange={e => setOauth(e.target.checked)} />Offer this identity on the connector OAuth consent screen</label>}
    {error && <p role="alert" className="text-red-300">{error}</p>}
    <div className="flex gap-2">
      <Button type="submit" variant="primary" loading={saving}>{agent ? 'Save' : 'Create ' + kind + ' agent'}</Button>
      <Button type="button" variant="ghost" onClick={onCancel}>Cancel</Button>
    </div>
  </form>;
}
