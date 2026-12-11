'use client';

import { useEffect, useMemo, useState } from 'react';
import { apiFetch } from '@/lib/api';
import { Button } from '@/components/ui/button';
import { useProjectFilterPreference } from '@/lib/projectFilterPreference';
import { AlertTriangle, Check, RefreshCw, RotateCcw, Save } from 'lucide-react';
import type { ContractPlaceholderDefinition } from '../workflowConfigShared';

// project_ids: the projects whose workflows use the type, plus the project that owns it.
type ContractType = { key: string; name: string; project_id: number | null; project_ids?: number[]; has_contract: boolean; can_edit: boolean };
type ContractProject = { id: number; name: string };
type Contract = {
  workflow_type: string;
  content: string;
  source: 'workflow_type' | 'default';
  inherited_from: string | null;
  updated_at: string | null;
  updated_by: string | null;
  can_edit: boolean;
  placeholder_definitions?: ContractPlaceholderDefinition[];
};

// One contract per workflow type, stored on the type. The people endpoints serve the installation
// operator, tenant operators and anyone whose role grants agent contract access.
const base = '/api/v1/people/agent-contracts';

export default function AgentContractSection() {
  const [workflowTypes, setWorkflowTypes] = useState<ContractType[]>([]);
  const [projects, setProjects] = useState<ContractProject[]>([]);
  const validProjectIds = useMemo(() => projects.map(project => project.id), [projects]);
  const [projectId, setProjectId] = useProjectFilterPreference({ validProjectIds });
  const [selectedWorkflowType, setSelectedWorkflowType] = useState('');
  // With a project chosen, only the workflow types that project uses or owns.
  const visibleTypes = useMemo(
    () => (projectId === null ? workflowTypes : workflowTypes.filter(type => type.project_ids?.includes(projectId))),
    [workflowTypes, projectId],
  );
  const [contract, setContract] = useState<Contract | null>(null);
  const [content, setContent] = useState('');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [confirmRevert, setConfirmRevert] = useState(false);
  const [toast, setToast] = useState<{ type: 'success' | 'error'; message: string } | null>(null);

  const showToast = (type: 'success' | 'error', message: string) => {
    setToast({ type, message });
    setTimeout(() => setToast(null), 4000);
  };

  const loadTypes = () =>
    apiFetch<{ workflow_types: ContractType[]; projects?: ContractProject[] }>(base)
      .then(data => {
        setWorkflowTypes(data.workflow_types);
        setProjects(data.projects ?? []);
        if (data.workflow_types.length === 0) setLoading(false);
      })
      .catch(e => { showToast('error', `Failed to load workflow types: ${e}`); setLoading(false); });

  useEffect(() => { void loadTypes(); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Keep the selected type among those the project filter shows.
  useEffect(() => {
    if (visibleTypes.some(type => type.key === selectedWorkflowType)) return;
    setSelectedWorkflowType(visibleTypes[0]?.key ?? '');
  }, [visibleTypes, selectedWorkflowType]);

  const show = (data: Contract) => {
    setContract(data);
    setContent(data.content ?? '');
  };

  useEffect(() => {
    if (!selectedWorkflowType) {
      setContract(null);
      setContent('');
      if (workflowTypes.length > 0) setLoading(false);
      return;
    }
    setLoading(true);
    setConfirmRevert(false);
    apiFetch<Contract>(`${base}/${encodeURIComponent(selectedWorkflowType)}`)
      .then(show)
      .catch(e => showToast('error', `Failed to load: ${e}`))
      .finally(() => setLoading(false));
  }, [selectedWorkflowType]); // eslint-disable-line react-hooks/exhaustive-deps

  const write = async (method: 'PUT' | 'DELETE') => {
    setSaving(true);
    try {
      const data = await apiFetch<Contract>(`${base}/${encodeURIComponent(selectedWorkflowType)}`, {
        method,
        ...(method === 'PUT' ? { body: JSON.stringify({ content }) } : {}),
      });
      show(data);
      void loadTypes();
      showToast('success', method === 'PUT'
        ? `Agent contract saved for ${selectedWorkflowType}.`
        : `${selectedWorkflowType} uses the default contract again.`);
    } catch (e) {
      showToast('error', `${method === 'PUT' ? 'Save' : 'Revert'} failed: ${e}`);
    } finally {
      setSaving(false);
      setConfirmRevert(false);
    }
  };

  const canEdit = contract?.can_edit ?? false;
  const placeholderDefinitions = contract?.placeholder_definitions ?? [];
  const typeName = (key: string) => workflowTypes.find(type => type.key === key)?.name ?? key;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold text-white">Agent Dispatch Contract</h2>
          <p className="text-slate-400 text-sm mt-0.5">
            One plain text contract per workflow type, injected into dispatched agent runs. Supports{' '}
            <code className="text-amber-300 text-xs bg-slate-800 px-1 py-0.5 rounded">{'{{placeholder}}'}</code> syntax.
          </p>
        </div>
        {canEdit && (
          <div className="flex items-center gap-2">
            {contract?.source === 'workflow_type' && (
              <Button
                variant={confirmRevert ? 'danger' : 'ghost'}
                size="sm"
                disabled={saving || loading}
                onClick={() => (confirmRevert ? void write('DELETE') : setConfirmRevert(true))}
              >
                <RotateCcw className="w-3.5 h-3.5" />
                {confirmRevert ? 'Confirm: use default' : 'Use default'}
              </Button>
            )}
            <Button onClick={() => void write('PUT')} disabled={saving || loading || !selectedWorkflowType} size="sm">
              {saving ? <RefreshCw className="w-3.5 h-3.5 animate-spin" /> : <Save className="w-3.5 h-3.5" />}
              {saving ? 'Saving…' : 'Save'}
            </Button>
          </div>
        )}
      </div>

      {toast && (
        <div
          className={`flex items-center gap-2 px-4 py-2.5 rounded-lg text-sm font-medium ${
            toast.type === 'success'
              ? 'bg-green-900/40 border border-green-700/50 text-green-300'
              : 'bg-red-900/40 border border-red-700/50 text-red-300'
          }`}
        >
          {toast.type === 'success' ? <Check className="w-4 h-4" /> : <AlertTriangle className="w-4 h-4" />}
          {toast.message}
        </div>
      )}

      <div className="flex flex-wrap items-center gap-3">
        <label className="text-sm text-slate-300">
          Project
          <select
            value={projectId ?? ''}
            onChange={e => setProjectId(e.target.value ? Number(e.target.value) : null)}
            className="ml-2 rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white"
          >
            <option value="">All projects</option>
            {projects.map(project => (
              <option key={project.id} value={project.id}>{project.name}</option>
            ))}
          </select>
        </label>
        <label className="text-sm text-slate-300">
          Workflow type
          <select
            value={selectedWorkflowType}
            onChange={e => setSelectedWorkflowType(e.target.value)}
            className="ml-2 rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white"
          >
            {visibleTypes.map(type => (
              <option key={type.key} value={type.key}>
                {type.name}{type.has_contract ? '' : ' (default)'}
              </option>
            ))}
          </select>
        </label>
        {contract && (
          <p className="text-xs text-slate-400">
            {contract.source === 'workflow_type'
              ? <>{typeName(contract.workflow_type)} has its own contract{contract.updated_at ? <> · saved {new Date(contract.updated_at).toLocaleString()}</> : null}{contract.updated_by ? <> by <code className="text-amber-300">{contract.updated_by}</code></> : null}</>
              : contract.inherited_from
                ? <>Using the default <code className="text-amber-300">{contract.inherited_from}</code> contract until you save one for this workflow type.</>
                : <>Using the default contract for this workflow type until you save one of its own.</>}
            {!canEdit && ' · View only'}
          </p>
        )}
      </div>

      {!loading && workflowTypes.length === 0 && (
        <p className="text-sm text-slate-400">No workflow types you can view.</p>
      )}
      {!loading && workflowTypes.length > 0 && visibleTypes.length === 0 && (
        <p className="text-sm text-slate-400">No workflow in this project uses a workflow type you can view.</p>
      )}

      {loading ? (
        <div className="flex items-center justify-center h-48">
          <div className="w-6 h-6 border-2 border-amber-400 border-t-transparent rounded-full animate-spin" />
        </div>
      ) : selectedWorkflowType ? (
        <textarea
          value={content}
          readOnly={!canEdit}
          onChange={e => setContent(e.target.value)}
          className="w-full h-[520px] bg-slate-900 border border-slate-700 rounded-xl p-4 text-sm text-slate-200 font-mono resize-y focus:outline-none focus:ring-2 focus:ring-amber-500/50 focus:border-amber-500/50"
          spellCheck={false}
          placeholder="Paste or edit the agent dispatch contract here…"
        />
      ) : null}

      <div className="bg-slate-800/50 border border-slate-700/50 rounded-lg p-3 space-y-3">
        <div>
          <p className="text-xs font-medium uppercase tracking-wide text-slate-400 mb-2">Available placeholders</p>
          <div className="flex flex-wrap gap-1.5">
            {placeholderDefinitions.map(({ key }) => {
              const placeholder = `{{${key}}}`;
              return (
                <span key={placeholder} className="inline-block bg-slate-700 text-amber-300 px-1.5 py-0.5 rounded text-xs font-mono">
                  {placeholder}
                </span>
              );
            })}
          </div>
        </div>

        <div className="border-t border-slate-700/60 pt-3">
          <p className="text-xs font-medium uppercase tracking-wide text-slate-400 mb-2">Placeholder definitions</p>
          <div className="grid gap-2 sm:grid-cols-2 xl:grid-cols-3">
            {placeholderDefinitions.map(({ key, description }) => (
              <div key={key} className="rounded-lg border border-slate-700/60 bg-slate-900/50 p-3">
                <code className="text-xs text-amber-300 font-mono">{`{{${key}}}`}</code>
                <p className="mt-1 text-xs leading-5 text-slate-300">{description}</p>
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}

// ═══════════════════════════════════════════════════════════════════════════════
