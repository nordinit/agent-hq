'use client';

import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Shield, X } from 'lucide-react';
import { api, type AgentMcpPermissionCapability, type AgentMcpPermissionPolicy } from '@/lib/api';
import { formatDateTime } from '@/lib/date';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { McpToolAccessPreview, useMcpToolAccessPreview } from './McpToolAccessPreview';

type Policy = AgentMcpPermissionPolicy;
type Props = {
  agentId: number;
  agentName: string;
  policy: Policy | null;
  onPolicyChange: (policy: Policy) => void;
};

function policyLabel(policy: Policy) {
  if (policy.policy_mode === 'explicit') return 'Custom policy';
  return policy.default_policy === 'trusted_admin' ? 'Default trusted admin policy' : 'Default scoped runtime policy';
}

export function AgentMcpAccessCard({ agentId, agentName, policy, onPolicyChange }: Props) {
  const permission = useSearchParams().get('permission');
  const [editing, setEditing] = useState(false);
  const [message, setMessage] = useState('');
  const card = useRef<HTMLDivElement>(null);
  const open = editing || permission !== null;

  function close() {
    setEditing(false);
    if (permission !== null) {
      const url = new URL(window.location.href);
      url.searchParams.delete('permission');
      window.history.replaceState(null, '', url);
    }
    requestAnimationFrame(() => card.current?.querySelector<HTMLButtonElement>('button')?.focus());
  }
  return <div id="mcp-access" ref={card} className="scroll-mt-4">
    <Card className="flex flex-wrap items-center justify-between gap-4">
      <div>
        <h3 className="flex items-center gap-2 text-sm font-semibold"><Shield className="h-4 w-4 text-cyan-300" />Agent HQ MCP Access</h3>
        <p className="mt-1 text-sm text-slate-300">{policy
          ? `${policyLabel(policy)} · ${policy.capabilities.filter(c => c.enabled).length} of ${policy.capabilities.length} permissions enabled`
          : 'Permission policy unavailable.'}</p>
        {policy?.updated_at && <p className="mt-1 text-xs text-slate-400">Updated {formatDateTime(policy.updated_at)}</p>}
        {message && <p role="status" className="mt-1 text-xs text-emerald-300">{message}</p>}
      </div>
      <div className="flex flex-wrap items-center gap-4">
        <Button size="sm" aria-haspopup="dialog" onClick={() => { setMessage(''); setEditing(true); }}>Edit permissions</Button>
        <Link className="text-sm text-amber-300 hover:underline" href={`/agents/${agentId}/resolution`}>View Capability map</Link>
      </div>
    </Card>
    {open && <PermissionDrawer key={permission ?? ''} agentId={agentId} agentName={agentName} initialSearch={permission ?? ''} onClose={close}
      onSaved={updated => { onPolicyChange(updated); setMessage(updated.policy_mode === 'default' ? 'Default policy restored.' : 'Permissions saved.'); close(); }} />}
  </div>;
}

function PermissionDrawer({ agentId, agentName, initialSearch, onClose, onSaved }: {
  agentId: number; agentName: string; initialSearch: string; onClose: () => void; onSaved: (policy: Policy) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const title = useRef<HTMLHeadingElement>(null);
  const [policy, setPolicy] = useState<(Policy & { revision: string }) | null>(null);
  const [reload, setReload] = useState(0);
  const [loadError, setLoadError] = useState('');
  const [saveError, setSaveError] = useState('');
  const [saving, setSaving] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [changes, setChanges] = useState<Map<string, boolean>>(() => new Map());
  const [query, setQuery] = useState(initialSearch);
  const [view, setView] = useState<'permissions' | 'preview'>('permissions');
  const [keyRole, setKeyRole] = useState<string>();
  const body = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    title.current?.focus({ preventScroll: true });
    return () => element.close();
  }, []);
  useEffect(() => {
    let current = true;
    api.getAgentMcpPermissions(agentId).then(result => {
      if (current) { setPolicy(result); setChanges(new Map()); setResetting(false); }
    }).catch(error => { if (current) setLoadError(error instanceof Error ? error.message : String(error)); });
    return () => { current = false; };
  }, [agentId, reload]);
  useEffect(() => { body.current?.scrollTo(0, 0); }, [view, query]);
  function reloadPolicy() {
    setPolicy(null); setLoadError(''); setSaveError(''); setReload(n => n + 1);
  }

  const draft = useMemo(() => policy && changes.size
    ? policy.capabilities.filter(c => changes.get(c.key) ?? c.enabled).map(c => c.key)
    : undefined, [policy, changes]);
  const { preview, error: previewError, retry } = useMcpToolAccessPreview(agentId, draft, keyRole);
  const added = policy?.capabilities.filter(c => !c.enabled && changes.has(c.key)) ?? [];
  const removed = policy?.capabilities.filter(c => c.enabled && changes.has(c.key)) ?? [];
  const groups = new Map<string, AgentMcpPermissionCapability[]>();
  const search = query.trim().toLowerCase();
  for (const capability of policy?.capabilities ?? []) {
    if (![capability.label, capability.key, capability.group, capability.description].some(s => s.toLowerCase().includes(search))) continue;
    const group = groups.get(capability.group);
    if (group) group.push(capability);
    else groups.set(capability.group, [capability]);
  }
  function setEnabled(capabilities: AgentMcpPermissionCapability[], enabled: boolean) {
    setSaveError('');
    setChanges(current => {
      const next = new Map(current);
      for (const c of capabilities) {
        if (policy?.editable_capabilities && !policy.editable_capabilities.includes(c.key)) continue;
        if (c.enabled === enabled) next.delete(c.key);
        else next.set(c.key, enabled);
      }
      return next;
    });
  }
  async function save() {
    if (saving || !policy || (!resetting && (!draft || !preview))) return;
    setSaving(true); setSaveError('');
    try {
      const updated = resetting ? await api.resetAgentMcpPermissions(agentId)
        : await api.updateAgentMcpPermissions(agentId, draft!, policy.revision);
      onSaved(updated);
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : String(error));
      setSaving(false);
    }
  }

  return <dialog ref={dialog} aria-labelledby="mcp-access-title"
    onCancel={event => { event.preventDefault(); if (!saving) onClose(); }}
    className="fixed inset-y-0 left-auto right-0 m-0 h-[100dvh] max-h-none w-full max-w-none border-0 bg-slate-900 p-0 text-slate-100 shadow-2xl backdrop:bg-black/60 sm:max-w-2xl sm:border-l sm:border-slate-700">
    <div className="flex h-full min-h-0 flex-col">
      <header className="shrink-0 space-y-3 border-b border-slate-700 px-4 py-3 sm:px-6">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <p className="truncate text-xs text-cyan-300">{agentName}</p>
            <h2 ref={title} tabIndex={-1} id="mcp-access-title" className="text-lg font-semibold outline-none">Agent HQ MCP Access</h2>
          </div>
          <Button size="sm" variant="ghost" aria-label="Close permission editor" disabled={saving} onClick={onClose}><X className="h-4 w-4" /></Button>
        </div>
        <div className="flex items-center gap-1" role="group" aria-label="Permission editor views">
          {(['permissions', 'preview'] as const).map(tab =>
            <button key={tab} type="button" aria-pressed={view === tab} onClick={() => setView(tab)}
              className="rounded-md px-3 py-1.5 text-sm text-slate-400 hover:text-white aria-pressed:bg-slate-700 aria-pressed:text-white">
              {tab === 'permissions' ? 'Permissions' : 'Tool preview'}</button>)}
        </div>
        {view === 'permissions' && <input type="search" aria-label="Search permissions" value={query} onChange={e => setQuery(e.target.value)}
          placeholder="Search by permission name or key" className="w-full rounded-md border border-slate-700 bg-slate-950 px-3 py-2 text-sm" />}
      </header>

      <div ref={body} className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
        {!policy ? <div className="p-4 text-sm text-slate-400">{loadError
          ? <><p role="alert">{loadError}</p><Button size="sm" onClick={reloadPolicy}>Retry</Button></> : 'Loading permissions…'}</div>
          : view === 'preview' ? (preview ? <McpToolAccessPreview preview={preview} onRoleChange={setKeyRole} />
            : <p className="p-4 text-sm text-slate-400">{previewError ? 'Tool preview unavailable.' : 'Loading tool preview…'}</p>)
          : <>
            {[...groups].map(([group, capabilities]) => {
              const showMetricsAction = group === 'Metrics' && group.toLowerCase().includes(search);
              const allMetricsEnabled = capabilities.every(c => changes.get(c.key) ?? c.enabled);
              return <section key={group}>
                <div className="sticky top-0 z-10 flex min-h-10 items-center justify-between gap-2 border-b border-slate-700 bg-slate-800 px-4 py-2 sm:px-6">
                  <h3 className="text-sm font-semibold">{group}</h3>
                  {showMetricsAction && <button type="button" className="text-xs text-amber-300 hover:underline" disabled={saving || resetting}
                    onClick={() => setEnabled(capabilities, !allMetricsEnabled)}>{allMetricsEnabled ? 'Disable all metrics' : 'Enable all metrics'}</button>}
                </div>
                <ul className="divide-y divide-slate-800 px-4 sm:px-6">
                  {capabilities.map(c => <li key={c.key} className="py-3">
                    <label className="flex cursor-pointer items-start gap-3">
                      <input type="checkbox" className="mt-1 h-4 w-4 shrink-0 accent-amber-400" checked={changes.get(c.key) ?? c.enabled}
                        disabled={saving || resetting || (policy.editable_capabilities !== undefined && !policy.editable_capabilities.includes(c.key))} onChange={e => setEnabled([c], e.target.checked)} />
                      <span className="min-w-0">
                        <span className="block text-sm font-medium">{c.label}</span>
                        <span className="flex flex-wrap items-baseline gap-x-2 text-xs text-slate-400">
                          <code className="break-all">{c.key}</code>
                          {c.explicit_enabled === null && <span>Default</span>}
                        </span>
                        <span className="mt-1 block text-xs text-slate-300">{c.description}</span>
                      </span>
                    </label>
                    {c.endpoints.length > 0 && <details className="ml-7 mt-1 text-xs text-slate-400">
                      <summary className="cursor-pointer">API endpoints ({c.endpoints.length})</summary>
                      <ul className="mt-1 space-y-1">{c.endpoints.map(endpoint => <li key={endpoint} className="break-all font-mono">{endpoint}</li>)}</ul>
                    </details>}
                  </li>)}
                </ul>
              </section>;
            })}
            {!groups.size && <p className="p-4 text-sm text-slate-400">No matching permissions. <button className="text-amber-300" onClick={() => setQuery('')}>Clear search</button></p>}
            {!policy.editable_capabilities && policy.policy_mode === 'explicit' && !search && <div className="border-t border-slate-800 px-4 py-3 sm:px-6">
              <button type="button" disabled={saving || resetting} className="text-xs text-slate-400 underline hover:text-white" onClick={() => { setResetting(true); setSaveError(''); }}>Reset to default policy</button>
            </div>}
          </>}
      </div>

      <footer className="safe-area-bottom-padding shrink-0 space-y-2 border-t border-slate-700 bg-slate-900 px-4 pt-3 sm:px-6">
        {resetting ? <p className="text-sm text-amber-200">Restore the default policy for each key role? This replaces this agent’s custom permissions.</p> : <>
          {changes.size > 0 && <div aria-live="polite" className="max-h-[15dvh] space-y-1 overflow-y-auto text-xs">
            {added.length > 0 && <p className="break-words text-emerald-300"><strong>Enable ({added.length})</strong> {added.map(c => c.key).join(', ')}</p>}
            {removed.length > 0 && <p className="break-words text-amber-200"><strong>Disable ({removed.length})</strong> {removed.map(c => c.key).join(', ')}</p>}
            {policy?.policy_mode === 'default' && <p className="text-slate-400">Saving applies this custom policy to every key for this agent.</p>}
          </div>}
          {policy && previewError && <p role="alert" className="text-xs text-red-300">{previewError} <button className="underline" onClick={retry}>Retry preview</button></p>}
        </>}
        {saveError && <p role="alert" className="text-xs text-red-300">{saveError} <button className="underline" onClick={reloadPolicy}>Reload saved policy</button></p>}
        <div className="flex items-center justify-between gap-3">
          <span role="status" className="text-xs text-slate-400">{resetting ? '' : changes.size
            ? preview ? `${preview.available_count} MCP ${preview.available_count === 1 ? 'tool' : 'tools'} available with these changes` : previewError ? '' : 'Previewing changes…'
            : 'No pending changes'}</span>
          <div className="flex shrink-0 gap-2">
            <Button size="sm" variant="ghost" disabled={saving} onClick={resetting ? () => setResetting(false) : onClose}>{resetting ? 'Keep editing' : 'Cancel'}</Button>
            <Button size="sm" variant="primary" loading={saving} disabled={!policy || (!resetting && (!changes.size || !preview))}
              onClick={save}>{resetting ? 'Restore defaults' : 'Save changes'}</Button>
          </div>
        </div>
      </footer>
    </div>
  </dialog>;
}
