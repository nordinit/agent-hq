'use client';

import { useEffect, useRef, useState } from 'react';
import { api, type ProviderConnectionRecord } from '@/lib/api';
import { Button } from '@/components/ui/button';

export function ConnectCodexProfile({ suggestedName, onConnected, onEditingChange, connections, codexBin }: {
  suggestedName: string;
  connections: ProviderConnectionRecord[];
  codexBin?: string;
  onEditingChange?: (editing: boolean) => void;
  onConnected: (connection: ProviderConnectionRecord, codexHome: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [directory, setDirectory] = useState('');
  const [name, setName] = useState(suggestedName);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  useEffect(() => {
    onEditingChange?.(open);
    return () => onEditingChange?.(false);
  }, [open, onEditingChange]);

  async function connect() {
    const codexHome = directory.trim();
    if (!codexHome) {
      setError('Enter the absolute path of the Codex directory on the Agent HQ host.');
      return;
    }
    setBusy(true);
    setError('');
    try {
      const runtime_config = { codexHome, codexBin };
      const found = await api.discoverProviderConnections({
        provider: 'openai-codex', runtime: 'codex', auth_mode: 'subscription', runtime_config,
      });
      const profile = found.connections[0];
      if (!profile) throw new Error('No signed-in Codex profile was found in this directory.');
      if (!mounted.current) return;
      const existing = connections.find(item => item.runtime_type === 'codex' && item.provider_slug === 'openai-codex'
        && item.external_ref === profile.externalRef && item.status === 'connected');
      const connection = existing ?? await api.createProviderConnection({
        provider_slug: 'openai-codex', runtime_type: 'codex', auth_mode: 'subscription',
        external_ref: profile.externalRef, display_name: name.trim() || profile.displayName, runtime_config,
      });
      if (!mounted.current) return;
      onConnected(connection, codexHome);
      setOpen(false);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }

  if (!open) return <Button size="sm" onClick={() => setOpen(true)}>Connect profile</Button>;

  const inputClass = 'block mt-1 w-full rounded-lg border border-slate-600 bg-slate-900 px-3 py-2 text-sm text-white';
  return (
    <fieldset disabled={busy} className="space-y-3 rounded-lg border border-slate-700 p-3">
      <legend className="px-1 text-sm font-semibold text-white">Connect a signed-in Codex profile</legend>
      <label className="block text-sm text-slate-300">Codex directory
        <input className={inputClass} value={directory} onChange={e => setDirectory(e.target.value)}
          placeholder="/path/to/.codex-work" autoCapitalize="none" spellCheck={false} />
      </label>
      <label className="block text-sm text-slate-300">Connection name
        <input className={inputClass} value={name} onChange={e => setName(e.target.value)} />
      </label>
      {error && <p role="alert" className="text-sm text-red-400">{error}</p>}
      <div className="flex flex-wrap gap-2">
        <Button size="sm" loading={busy} onClick={connect}>Verify and connect</Button>
        <Button size="sm" variant="ghost" onClick={() => { setError(''); setOpen(false); }}>Cancel connection</Button>
      </div>
    </fieldset>
  );
}
