'use client';

import { useState } from 'react';
import { KeyRound, Loader2 } from 'lucide-react';
import { api, type AgentMcpAssignment } from '@/lib/api';
import { Button } from '@/components/ui/button';

/**
 * The agent's own credential for each hosted MCP server it is assigned, e.g. an
 * `Authorization: Bearer <key>` header. Setting it approves it; values are sealed and never
 * shown again, only the header names.
 */
export function HostedMcpCredentials({ agentId, assignments, onChanged }: {
  agentId: number;
  assignments: AgentMcpAssignment[];
  onChanged: (mcpServerId: number, headerNames: string[]) => void;
}) {
  const hosted = assignments.filter((server) => server.transport !== 'stdio');
  if (hosted.length === 0) return null;
  return (
    <div className="mt-4 space-y-2">
      <div className="flex items-center gap-2">
        <KeyRound className="w-3.5 h-3.5 text-cyan-400" />
        <h3 className="text-xs font-semibold text-slate-300">Hosted server credentials</h3>
      </div>
      <p className="text-xs text-slate-500">
        Sent only by this agent, on top of the server&apos;s shared headers. Values are stored sealed and never shown again.
      </p>
      {hosted.map((server) => (
        <CredentialRow key={server.mcp_server_id} agentId={agentId} server={server} onChanged={onChanged} />
      ))}
    </div>
  );
}

function CredentialRow({ agentId, server, onChanged }: {
  agentId: number;
  server: AgentMcpAssignment;
  onChanged: (mcpServerId: number, headerNames: string[]) => void;
}) {
  const names = server.credential_header_names ?? [];
  const [header, setHeader] = useState('Authorization');
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      const result = await api.setAgentMcpCredential(agentId, server.mcp_server_id, { [header.trim()]: value.trim() });
      setValue('');
      onChanged(server.mcp_server_id, result.credential_header_names);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  const clear = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.clearAgentMcpCredential(agentId, server.mcp_server_id);
      onChanged(server.mcp_server_id, []);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="rounded-lg border border-slate-800 bg-slate-950/40 p-3 space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className="text-sm text-slate-200">{server.name}</span>
          <span className="text-xs text-slate-500 font-mono">{server.url}</span>
        </div>
        <span className={`text-xs ${names.length ? 'text-emerald-300' : 'text-amber-300'}`}>
          {names.length ? `Credential set: ${names.join(', ')}` : 'No credential'}
        </span>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <input
          className="w-40 bg-slate-900 border border-slate-700 rounded-md px-2 py-1.5 text-xs font-mono text-slate-200 focus:outline-none focus:border-slate-500"
          value={header}
          onChange={(event) => setHeader(event.target.value)}
          aria-label="Header name"
        />
        <input
          type="password"
          autoComplete="off"
          className="flex-1 min-w-[12rem] bg-slate-900 border border-slate-700 rounded-md px-2 py-1.5 text-xs font-mono text-slate-200 focus:outline-none focus:border-slate-500"
          value={value}
          onChange={(event) => setValue(event.target.value)}
          placeholder={names.length ? 'Enter a new value to replace it' : 'Bearer <this agent’s key>'}
          aria-label="Header value"
        />
        <Button size="sm" onClick={save} disabled={busy || !header.trim() || !value.trim()}>
          {busy ? <Loader2 className="w-3 h-3 animate-spin" /> : null}
          {names.length ? 'Replace' : 'Set'}
        </Button>
        {names.length ? (
          <Button size="sm" variant="ghost" onClick={clear} disabled={busy}>Clear</Button>
        ) : null}
      </div>
      {error ? <p className="text-xs text-red-300">{error}</p> : null}
    </div>
  );
}
