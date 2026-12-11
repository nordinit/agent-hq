'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { RUNTIME_FAILED_OUTCOME } from '@/lib/systemOutcomes';
import { useSearchParams } from 'next/navigation';
import { api, type HistoricalTrace, type Project, type Workflow, type WorkflowType } from '@/lib/api';
import { formatWorkflowNumber } from '@/lib/workflowLabel';
import { useWorkflowOutcomeCatalog } from '@/lib/useWorkflowOutcomeCatalog';
import { useProjectFilterPreference } from '@/lib/projectFilterPreference';
import { idFilter, usePersistentFilter, withSearchParam, type FilterCodec } from '@/lib/persistentFilter';
import { getRoutingWorkflowScope } from '@/lib/routingWorkflowTypes';
import { Card } from '@/components/ui/card';
import { SCOPE_CARD_CLASS } from '@/components/workflowConfig';
import ExternalEventsRoutingSection from '@/features/routing/ExternalEventsRoutingSection';
import AgentContractSection from '@/features/routing/sections/AgentContractSection';
import RoutingRulesSection from '@/features/routing/sections/RoutingRulesSection';
import TransitionRequirementsSection from '@/features/routing/sections/TransitionRequirementsSection';
import TransitionsSection from '@/features/routing/sections/TransitionsSection';
import WorkflowGraphSection from '@/features/routing/sections/WorkflowGraphSection';
import { formatWorkflowTypeLabel } from '@/features/routing/workflowConfigShared';
import { ChevronDown, GitBranch, Info } from 'lucide-react';

const ROUTING_TABS = ['graph', 'rules', 'transitions', 'transition-reqs', 'external-events', 'agent-contract'] as const;
type RoutingTab = typeof ROUTING_TABS[number];

const routingTabFilter: FilterCodec<RoutingTab> = {
  parse: raw => (ROUTING_TABS as readonly string[]).includes(raw) ? raw as RoutingTab : undefined,
  serialize: tab => tab,
};

// The selector has three states: null follows the project's first type, '' is an explicit
// "no type", and anything else is a type key. '-' keeps "no type" apart from "follow".
const workflowTypeFilter: FilterCodec<string | null> = {
  parse: raw => (raw === '' ? null : raw === '-' ? '' : raw),
  serialize: type => (type === null ? '' : type === '' ? '-' : type),
};

// ─── Main Page ───────────────────────────────────────────────
export default function RoutingPage() {
  const searchParams = useSearchParams();
  // ?trace_task=<id> opens the graph replaying that task's path. The task modal
  // deep-links here rather than embedding a second canvas of its own.
  const linkedWorkflowId = Number(searchParams?.get('workflow_id') ?? '');
  const [appliedWorkflowLink, setAppliedWorkflowLink] = useState<number | null>(null);
  const traceTaskId = Number(searchParams?.get('trace_task') ?? '');
  const [historicalTrace, setHistoricalTrace] = useState<HistoricalTrace | null>(null);
  const [projects, setProjects] = useState<Project[]>([]);
  const [workflows, setWorkflows] = useState<Workflow[]>([]);
  const [workflowTypes, setWorkflowTypes] = useState<WorkflowType[]>([]);
  const validProjectIds = useMemo(() => projects.map(project => project.id), [projects]);
  const [selectedProjectId, setSelectedProjectId] = useProjectFilterPreference({ validProjectIds, syncUrl: true });
  const [selectedWorkflowId, setSelectedWorkflowId] = usePersistentFilter('workflow_id', null, idFilter);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [activeTab, setActiveTab] = usePersistentFilter<RoutingTab>('tab', 'graph', routingTabFilter);
  const workflowScopedTabs: RoutingTab[] = ['graph', 'rules', 'transitions', 'transition-reqs'];
  const [selectedWorkflowType, setSelectedWorkflowType] = usePersistentFilter('workflow_type', null, workflowTypeFilter);
  const selectedProject = projects.find(project => project.id === selectedProjectId) ?? null;
  const { availableTypes: availableWorkflowTypes, workflowType: scopedWorkflowType, workflows: filteredWorkflows } = useMemo(
    () => getRoutingWorkflowScope(workflowTypes, workflows, selectedProjectId, selectedWorkflowType),
    [workflowTypes, workflows, selectedProjectId, selectedWorkflowType],
  );
  const selectedWorkflow = filteredWorkflows.find(workflow => workflow.id === selectedWorkflowId);
  const scopedWorkflowId = selectedWorkflow?.id ?? null;
  const scopedWorkflowName = selectedWorkflow?.name ?? null;
  const outcomeCatalog = useWorkflowOutcomeCatalog(scopedWorkflowType);

  const load = useCallback(() => {
    setLoading(true);
    Promise.all([
      api.getProjects(),
      api.getWorkflows(undefined, true),
      api.getWorkflowTypes(),
    ])
      .then(([projectList, workflowList, workflowTypeList]) => {
        setProjects(projectList);
        setWorkflows(workflowList);
        setWorkflowTypes(workflowTypeList);
      })
      .catch(e => setError(String(e)))
      .finally(() => setLoading(false));
  }, []);

  useEffect(() => { load(); }, [load]);

  // Loading a replay also decides the scope: a task's path only makes sense against
  // the graph for its own project and workflow, so those selectors follow the task.
  useEffect(() => {
    if (!Number.isFinite(traceTaskId) || traceTaskId <= 0) {
      setHistoricalTrace(null);
      return;
    }
    let cancelled = false;
    api.getTaskTrace(traceTaskId)
      .then(result => {
        if (cancelled) return;
        setHistoricalTrace(result);
        setActiveTab('graph');
        if (result.task.project_id) setSelectedProjectId(result.task.project_id);
        if (result.task.workflow_type) setSelectedWorkflowType(result.task.workflow_type);
        if (result.task.workflow_id) setSelectedWorkflowId(result.task.workflow_id);
      })
      .catch(e => { if (!cancelled) setError(String(e)); });
    return () => { cancelled = true; };
  }, [traceTaskId, setSelectedProjectId, setActiveTab, setSelectedWorkflowType, setSelectedWorkflowId]);

  useEffect(() => {
    if (!loading) setSelectedWorkflowType(current => current === '' ? current : scopedWorkflowType);
  }, [loading, scopedWorkflowType, setSelectedWorkflowType]);

  // ?workflow_id= aligns project and type with that workflow. The workflow selector writes the
  // same parameter, so this also runs on an ordinary pick, where it changes nothing; that is why
  // it leaves the tab alone. A link that wants the graph says tab=graph.
  useEffect(() => {
    if (traceTaskId > 0 || !(linkedWorkflowId > 0) || appliedWorkflowLink === linkedWorkflowId) return;
    const linked = workflows.find(w => w.id === linkedWorkflowId);
    if (!linked) return;
    setSelectedProjectId(linked.project_id);
    setSelectedWorkflowType(linked.workflow_type ?? null);
    setSelectedWorkflowId(linked.id);
    setAppliedWorkflowLink(linkedWorkflowId);
  }, [linkedWorkflowId, appliedWorkflowLink, workflows, traceTaskId, setSelectedProjectId, setSelectedWorkflowType, setSelectedWorkflowId]);

  if (loading) return (
    <div className="flex items-center justify-center h-64">
      <div className="w-8 h-8 border-2 border-amber-400 border-t-transparent rounded-full animate-spin" />
    </div>
  );

  if (error) return (
    <div className="bg-red-900/30 border border-red-700 rounded-xl p-6 text-red-300">{error}</div>
  );

  const tabs: { id: RoutingTab; label: string; count?: number }[] = [
    { id: 'graph', label: 'Graph' },
    { id: 'rules', label: 'Assignment Rules' },
    { id: 'transitions', label: 'Automatic Transitions' },
    { id: 'transition-reqs', label: 'Gate Requirements' },
    { id: 'external-events', label: 'Workflow Events' },
    { id: 'agent-contract', label: 'Agent Contract' },
  ];
  // resolved flattens the base outcomes plus one copy per task type, so the same key recurs
  // once per type. Without the dedupe the composer lists every outcome about ten times.
  // runtime_failed is built in, so it is never in the catalog but can always be routed.
  const graphOutcomeKeys = [...new Set([...outcomeCatalog.resolved.map(outcome => outcome.outcome_key), RUNTIME_FAILED_OUTCOME])].sort();

  const scopeHelp = activeTab === 'external-events'
    ? 'Workflow event mappings are global or project-scoped. Select All Projects for global mappings, or choose a project for project-specific behavior. The workflow selector only drives workflow-aware status and outcome suggestions in the editor.'
    : 'Default policy is managed at project + workflow type scope, with optional workflow overrides. Select All Projects for the global default, or choose a project and workflow type to manage project-scoped rules. Pick a workflow only when you need workflow-level exceptions on top.';

  return (
    <div className="space-y-6">
      {/* Header */}
      <div>
        <div className="flex items-center gap-2 mb-1">
          <GitBranch className="w-5 h-5 text-amber-400" />
          <h1 className="text-2xl font-bold text-white">Task Routing</h1>
        </div>
        <p className="text-slate-400 text-sm">
          Workflow configuration: workflow-scoped task policy for assignment, transitions, gate requirements, and event mappings
        </p>
      </div>

      {(workflowScopedTabs.includes(activeTab) || activeTab === 'external-events') && (
        <Card className={SCOPE_CARD_CLASS}>
          <div className="flex flex-col gap-3 lg:flex-row lg:items-end lg:justify-between">
            <div className="flex items-center gap-2 lg:pb-3">
              <p className="text-[11px] font-semibold uppercase tracking-[0.22em] text-amber-300">
                {activeTab === 'external-events' ? 'Project Scope' : 'Workflow Scope'}
              </p>
              {/* The explanation lives behind the info icon so the scope bar stays one row tall. */}
              <span
                tabIndex={0}
                aria-label={scopeHelp}
                className="group relative inline-flex cursor-help text-slate-500 hover:text-slate-300 focus:text-slate-300 focus:outline-none"
              >
                <Info className="h-3.5 w-3.5" />
                <span
                  role="tooltip"
                  className="pointer-events-none absolute left-0 top-6 z-40 hidden w-80 rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-left text-xs font-normal normal-case leading-snug tracking-normal text-slate-300 shadow-xl group-hover:block group-focus:block"
                >
                  {scopeHelp}
                </span>
              </span>
            </div>
            <div className="grid gap-3 sm:grid-cols-3 lg:min-w-[860px]">
              <div>
                <p className="mb-1 text-xs font-medium uppercase tracking-[0.16em] text-slate-500">Project</p>
                <div className="relative">
                  <select
                    className="appearance-none w-full bg-slate-800 border border-slate-700 rounded-lg pl-3 pr-8 py-2.5 text-sm text-slate-200 focus:outline-none focus:border-amber-500"
                    value={selectedProjectId ?? ''}
                    onChange={e => {
                      setSelectedProjectId(e.target.value ? Number(e.target.value) : null);
                      setSelectedWorkflowId(null);
                    }}
                  >
                    <option value="">All Projects</option>
                    {projects.map(project => (
                      <option key={project.id} value={project.id}>
                        {project.name}
                      </option>
                    ))}
                  </select>
                  <ChevronDown className="pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-500" />
                </div>
              </div>
              <div>
                <p className="mb-1 text-xs font-medium uppercase tracking-[0.16em] text-slate-500">Workflow type</p>
                <div className="relative">
                  <select
                    className="appearance-none w-full bg-slate-800 border border-slate-700 rounded-lg pl-3 pr-8 py-2.5 text-sm text-slate-200 focus:outline-none focus:border-amber-500 disabled:opacity-60"
                    value={scopedWorkflowType ?? ''}
                    onChange={e => {
                      setSelectedWorkflowType(e.target.value);
                      setSelectedWorkflowId(null);
                    }}
                    disabled={availableWorkflowTypes.length === 0}
                  >
                    <option value="">Select workflow type…</option>
                    {availableWorkflowTypes.map(type => (
                      <option key={type.key} value={type.key}>
                        {type.name || formatWorkflowTypeLabel(type.key)}
                      </option>
                    ))}
                  </select>
                  <ChevronDown className="pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-500" />
                </div>
              </div>
              <div>
                <p className="mb-1 text-xs font-medium uppercase tracking-[0.16em] text-slate-500">Workflow</p>
                <div className="relative">
                  <select
                    className="appearance-none w-full bg-slate-800 border border-slate-700 rounded-lg pl-3 pr-8 py-2.5 text-sm text-slate-200 focus:outline-none focus:border-amber-500 disabled:opacity-60"
                    value={scopedWorkflowId ?? ''}
                    onChange={e => setSelectedWorkflowId(e.target.value ? Number(e.target.value) : null)}
                    disabled={filteredWorkflows.length === 0}
                  >
                    <option value="">{scopedWorkflowType ? 'All (default)' : 'Select workflow type first…'}</option>
                    {filteredWorkflows.map(workflow => (
                      <option key={workflow.id} value={workflow.id}>
                        {formatWorkflowNumber(workflow.id)} · {workflow.name}
                      </option>
                    ))}
                  </select>
                  <ChevronDown className="pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-500" />
                </div>
              </div>
            </div>
          </div>
        </Card>
      )}

      {/* Tabs — scrollable on mobile */}
      <div className="border-b border-slate-700/50 overflow-x-auto scrollbar-none" data-tour-target="routing-tabs">
        <div className="flex gap-1 min-w-max">
          {tabs.map(tab => (
            <button
              key={tab.id}
              onClick={() => setActiveTab(tab.id)}
              className={`px-4 py-2.5 text-sm font-medium transition-colors border-b-2 -mb-px whitespace-nowrap ${
                activeTab === tab.id
                  ? 'border-amber-400 text-amber-300'
                  : 'border-transparent text-slate-400 hover:text-slate-200'
              }`}
            >
              {tab.label}
              {tab.count !== undefined && (
                <span className={`ml-1.5 text-xs px-1.5 py-0.5 rounded-full ${
                  activeTab === tab.id ? 'bg-amber-500/20 text-amber-300' : 'bg-slate-700 text-slate-500'
                }`}>
                  {tab.count}
                </span>
              )}
            </button>
          ))}
        </div>
      </div>

      {/* Tab Content */}
      {activeTab === 'graph' && (
        <WorkflowGraphSection
          projectId={selectedProjectId}
          workflowId={scopedWorkflowId}
          workflowName={scopedWorkflowName}
          workflowType={scopedWorkflowType}
          outcomeCatalog={graphOutcomeKeys}
          workflowCount={filteredWorkflows.length}
          historicalTrace={historicalTrace}
          onClearHistoricalTrace={() => {
            setHistoricalTrace(null);
            // Drop only the replay; the filters in the address must survive.
            window.history.replaceState(null, '', withSearchParam(window.location.href, 'trace_task', null));
          }}
        />
      )}

      {activeTab === 'rules' && (
        <RoutingRulesSection projectId={selectedProjectId} workflowId={scopedWorkflowId} workflowName={scopedWorkflowName} workflowType={scopedWorkflowType} />
      )}

      {activeTab === 'transitions' && (
        <TransitionsSection
          projectId={selectedProjectId}
          workflowId={scopedWorkflowId}
          workflowName={scopedWorkflowName}
          workflowType={scopedWorkflowType}
          outcomeCatalog={outcomeCatalog}
        />
      )}

      {activeTab === 'transition-reqs' && (
        <TransitionRequirementsSection
          projectId={selectedProjectId}
          workflowId={scopedWorkflowId}
          workflowType={scopedWorkflowType}
          workflowName={scopedWorkflowName}
          outcomeCatalog={outcomeCatalog}
        />
      )}

      {activeTab === 'external-events' && (
        <ExternalEventsRoutingSection
          projectId={selectedProjectId}
          projectName={selectedProject?.name ?? null}
          workflowId={scopedWorkflowId}
          workflowType={scopedWorkflowType}
        />
      )}

      {activeTab === 'agent-contract' && (
        <AgentContractSection />
      )}
    </div>
  );
}
