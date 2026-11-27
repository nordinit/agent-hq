import {
  defaultAgentModelForProvider,
  getConnectedProviderSlugs,
  resolveSchemaSafePreferredProvider,
  validateAgentProviderSelection,
} from '../domains/agents/providerSelection';
import { seedWorkflowTaskPolicy, seedWorkflowTypeTaskStatuses } from '../domains/routing/policy/seed';
import { readRuntimeConnectionConfig } from './runtimeOnboarding';
import {
  RECOMMENDED_STARTER_RUNTIME,
  STARTER_RUNTIME_TYPES,
  detectStarterRuntime,
  isStarterRuntimeType,
  type StarterRuntimeOption,
  type StarterRuntimeType,
} from './starterRuntimes';
import {
  STARTER_WORKFLOW_TYPE_SEEDS,
  STARTER_WORKFLOW_OUTCOME_SEEDS,
  STARTER_FIELD_SCHEMA_SEEDS,
  getStarterTaskTypesForWorkflowType,
  type StarterFieldDefinition,
} from './starterCatalog';
import { buildCanonicalAgentMainSessionKey, slugifySessionKeyPart } from './sessionKeys';
import { grantAgentMcpCapabilities } from './mcpApiAuth';
import { OperatorApproval, type ApprovalResult } from '../domains/execution/operatorApproval';
import { type Db } from "../db/adapter/types";
import { DEFAULT_RUN_MAX_DURATION_SECONDS } from '../domains/runs/runLimits';
import { tableExists as sharedTableExists, columnExists as sharedColumnExists, tableColumns as sharedTableColumns, indexExists as sharedIndexExists } from "../db/introspection";

export type StarterTemplateKey = 'development' | 'ops' | 'lead-generation' | 'blank';

export type StarterOwnerRole =
  | 'implementation'
  | 'review'
  | 'release'
  | 'pm'
  | 'ops'
  | 'research'
  | 'outreach'
  | 'approval';

export type StarterPlanInput = {
  template_key?: string;
  template_keys?: string[];
  project_name?: string;
  workflow_name?: string;
  workflow_names?: Record<string, string>;
  owners?: Partial<Record<StarterOwnerRole, string>>;
  routing_plan?: StarterRoutePlanInput[];
  /** The runtime the starter agents use. Claude Code when omitted. */
  runtime_type?: string;
};

export type StarterRoutePlanInput = {
  key?: string;
  template_key?: string;
  task_type?: string;
  status?: string;
  owner_role?: StarterOwnerRole;
  owner_name?: string;
  enabled?: boolean;
  priority?: number;
};

export type StarterTemplateCatalogEntry = {
  key: StarterTemplateKey;
  label: string;
  description: string;
  fully_implemented: boolean;
  owner_roles: StarterOwnerRole[];
  workflow_type: 'dev' | 'ops' | 'lead_generation' | 'generic';
};

export type StarterAgentPlan = {
  owner_role: StarterOwnerRole;
  owner_name: string;
  name: string;
  job_title: string;
  role: string;
  runtime_type: StarterRuntimeType;
  preferred_provider: string;
  model: string | null;
  skill_names: string[];
};

export type StarterRoutePlan = {
  key: string;
  template_key: StarterTemplateKey;
  task_type: string;
  status: string;
  owner_role: StarterOwnerRole;
  owner_name: string;
  enabled: boolean;
  priority: number;
};

export type StarterModelRoutingPlan = {
  label: string;
  max_points: number;
  provider: string;
  model: string;
  thinking_level: string | null;
  fast_mode: boolean | null;
  enabled: boolean;
};

export type StarterWorkflowPlan = {
  template: StarterTemplateCatalogEntry;
  workflow: { name: string; workflow_type: string; goal: string };
  statuses: string[];
  task_types: string[];
  fields: StarterFieldDefinition[];
  routes: StarterRoutePlan[];
  model_routing: StarterModelRoutingPlan[];
  verification: {
    evidence_gates: string[];
    sample_route_checks: Array<{ task_type: string; status: string; expected_owner_role: StarterOwnerRole }>;
  };
};

export type StarterSetupPlan = {
  template: StarterTemplateCatalogEntry;
  templates: StarterTemplateCatalogEntry[];
  project: { name: string; description: string };
  workflow: { name: string; workflow_type: string; goal: string };
  workflows: StarterWorkflowPlan[];
  agents: StarterAgentPlan[];
  routes: StarterRoutePlan[];
  model_routing: StarterModelRoutingPlan[];
  /** The runtime the starter agents use, and its state on this machine. */
  runtime: StarterRuntimeOption;
  compatibility: {
    ok: boolean;
    runtime: string | null;
    provider: string | null;
    errors: string[];
    warnings: string[];
  };
  preview: {
    changes: Array<{ action: 'create' | 'update' | 'skip'; resource: string; name: string; reason: string }>;
  };
  /**
   * Whether applying the plan lets the starter agents run on this machine. When the operator applies
   * it, each starter agent gets host.execute and its setup is approved as created.
   */
  execution_access: {
    host_execute: boolean;
    summary: string;
  };
  editable: {
    can_change_owner: boolean;
    can_disable_route: boolean;
    can_add_task_type: boolean;
    advanced_path: string;
  };
};

export const STARTER_TEMPLATE_CATALOG: StarterTemplateCatalogEntry[] = [
  {
    key: 'development',
    label: 'Development',
    description: 'Default software delivery setup with implementation, QA/review, release handoff, model defaults, and evidence gates.',
    fully_implemented: true,
    owner_roles: ['implementation', 'review', 'release', 'pm'],
    workflow_type: 'dev',
  },
  {
    key: 'ops',
    label: 'Ops',
    description: 'Business operations workflow covering issue and change-order intake, impact review, approvals, and stakeholder updates.',
    fully_implemented: true,
    owner_roles: ['ops', 'review', 'approval', 'pm'],
    workflow_type: 'ops',
  },
  {
    key: 'lead-generation',
    label: 'Lead Generation',
    description: 'Prospect intake, qualification, research, outreach/proposal draft, human approval, sent/done, and follow-up.',
    fully_implemented: true,
    owner_roles: ['research', 'outreach', 'approval', 'pm'],
    workflow_type: 'lead_generation',
  },
  {
    key: 'blank',
    label: 'Blank / manual',
    description: 'Create the project and workflow shell without starter agents or routes.',
    fully_implemented: true,
    owner_roles: [],
    workflow_type: 'generic',
  },
];

const DEFAULT_OWNER_NAMES: Record<StarterOwnerRole, string> = {
  implementation: 'Developer Agent',
  review: 'Review Agent',
  release: 'Release Agent',
  pm: 'PM Agent',
  ops: 'Ops Agent',
  research: 'Research Agent',
  outreach: 'Outreach Agent',
  approval: 'Approval Owner',
};

const OWNER_AGENT_DETAILS: Record<StarterOwnerRole, Pick<StarterAgentPlan, 'job_title' | 'role' | 'skill_names'>> = {
  implementation: {
    job_title: 'Developer',
    role: 'Backend, frontend, and full-stack implementation work',
    skill_names: ['create-agent', 'create-project', 'create-task'],
  },
  review: {
    job_title: 'Review Engineer',
    role: 'Review, QA verification, risk review, and evidence-focused validation',
    skill_names: [],
  },
  release: {
    job_title: 'Release Engineer',
    role: 'Release, deployment, and environment verification work',
    skill_names: ['task-routing-rules'],
  },
  pm: {
    job_title: 'Project Manager',
    role: 'Project management, triage, planning, and operator handoff',
    skill_names: ['create-task', 'create-project'],
  },
  ops: {
    job_title: 'Operations Lead',
    role: 'Business operations execution, action plans, and stakeholder updates',
    skill_names: ['task-routing-rules'],
  },
  research: {
    job_title: 'Research Lead',
    role: 'Prospect and account research for qualification and outreach planning',
    skill_names: ['create-task'],
  },
  outreach: {
    job_title: 'Outreach Lead',
    role: 'Drafts outreach, proposal notes, and follow-up plans for human approval',
    skill_names: ['create-task'],
  },
  approval: {
    job_title: 'Approval Owner',
    role: 'Human approval checkpoint owner for sensitive operational and outreach work',
    skill_names: [],
  },
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

async function tableHasColumn(db: Db, table: string, column: string): Promise<boolean> {
    return await sharedColumnExists(db, table, column);
}

function normalizeTemplateKey(value: unknown): StarterTemplateKey {
  const raw = typeof value === 'string' && value.trim() ? value.trim().toLowerCase() : 'development';
  const key = raw === 'software-qa' ? 'development' : raw;
  const template = STARTER_TEMPLATE_CATALOG.find((entry) => entry.key === key);
  if (!template) {
    throw Object.assign(new Error(`Unknown starter template: ${key}`), { status: 400 });
  }
  return template.key;
}

function normalizeTemplateKeys(input: StarterPlanInput): StarterTemplateKey[] {
  const raw = Array.isArray(input.template_keys) && input.template_keys.length > 0
    ? input.template_keys
    : [input.template_key ?? 'development'];
  const keys: StarterTemplateKey[] = [];
  for (const value of raw) {
    const key = normalizeTemplateKey(value);
    if (!keys.includes(key)) keys.push(key);
  }
  return keys.includes('blank') && keys.length > 1 ? keys.filter((key) => key !== 'blank') : keys;
}

function normalizeOwnerRole(value: unknown): StarterOwnerRole {
  const roles: StarterOwnerRole[] = ['implementation', 'review', 'release', 'pm', 'ops', 'research', 'outreach', 'approval'];
  if (roles.includes(value as StarterOwnerRole)) return value as StarterOwnerRole;
  throw Object.assign(new Error(`owner_role must be one of: ${roles.join(', ')}`), { status: 400 });
}

function normalizeNonEmptyText(value: unknown, fallback: string): string {
  const text = typeof value === 'string' ? value.trim() : '';
  return text || fallback;
}

function routeKey(templateKey: StarterTemplateKey, taskType: string, status: string): string {
  return `${templateKey}:${taskType}:${status}`;
}

function ownerMap(input: StarterPlanInput): Record<StarterOwnerRole, string> {
  const ownerInput = isRecord(input.owners) ? input.owners : {};
  return {
    implementation: normalizeNonEmptyText(ownerInput.implementation, DEFAULT_OWNER_NAMES.implementation),
    review: normalizeNonEmptyText(ownerInput.review, DEFAULT_OWNER_NAMES.review),
    release: normalizeNonEmptyText(ownerInput.release, DEFAULT_OWNER_NAMES.release),
    pm: normalizeNonEmptyText(ownerInput.pm, DEFAULT_OWNER_NAMES.pm),
    ops: normalizeNonEmptyText(ownerInput.ops, DEFAULT_OWNER_NAMES.ops),
    research: normalizeNonEmptyText(ownerInput.research, DEFAULT_OWNER_NAMES.research),
    outreach: normalizeNonEmptyText(ownerInput.outreach, DEFAULT_OWNER_NAMES.outreach),
    approval: normalizeNonEmptyText(ownerInput.approval, DEFAULT_OWNER_NAMES.approval),
  };
}

function workflowNameFor(template: StarterTemplateCatalogEntry, input: StarterPlanInput, selectedCount: number): string {
  if (isRecord(input.workflow_names)) {
    const configured = input.workflow_names[template.key];
    if (typeof configured === 'string' && configured.trim()) return configured.trim();
  }
  if (selectedCount === 1) return normalizeNonEmptyText(input.workflow_name, template.key === 'blank' ? 'Manual Workflow' : template.label);
  return template.label;
}

function fieldsForWorkflowType(workflowType: string): StarterFieldDefinition[] {
  return STARTER_FIELD_SCHEMA_SEEDS.find((entry) => entry.workflowType === workflowType)?.schema.fields.map((field) => ({ ...field, options: field.options ? [...field.options] : undefined })) ?? [];
}

function defaultRoutesForTemplate(template: StarterTemplateCatalogEntry, owners: Record<StarterOwnerRole, string>): StarterRoutePlan[] {
  const make = (taskType: string, status: string, ownerRole: StarterOwnerRole, priority = -100): StarterRoutePlan => ({
    key: routeKey(template.key, taskType, status),
    template_key: template.key,
    task_type: taskType,
    status,
    owner_role: ownerRole,
    owner_name: owners[ownerRole],
    enabled: true,
    priority,
  });

  if (template.key === 'development') {
    const routes: StarterRoutePlan[] = [];
    for (const taskType of ['backend', 'frontend', 'fullstack']) {
      routes.push(make(taskType, 'ready', 'implementation'));
      routes.push(make(taskType, 'review', 'review'));
      routes.push(make(taskType, 'ready_to_merge', 'release'));
    }
    routes.push(make('qa', 'ready', 'review'));
    routes.push(make('adhoc', 'ready', 'pm'));
    return routes;
  }

  if (template.key === 'ops') {
    const routes: StarterRoutePlan[] = [];
    for (const taskType of ['ops', 'data', 'pm_operational', 'adhoc']) {
      routes.push(make(taskType, 'intake', 'pm'));
      routes.push(make(taskType, 'triage', 'pm'));
      routes.push(make(taskType, 'risk_review', 'review'));
      routes.push(make(taskType, 'impact_review', 'review'));
      routes.push(make(taskType, 'action_plan', 'ops'));
      routes.push(make(taskType, 'stakeholder_update', 'ops'));
      routes.push(make(taskType, 'human_approval', 'approval'));
    }
    return routes;
  }

  if (template.key === 'lead-generation') {
    return [
      make('lead', 'intake', 'pm'),
      make('lead', 'qualification', 'pm'),
      make('research', 'research', 'research'),
      make('outreach', 'outreach_draft', 'outreach'),
      make('proposal', 'outreach_draft', 'outreach'),
      make('proposal', 'human_approval', 'approval'),
      make('outreach', 'sent', 'outreach'),
      make('follow_up', 'follow_up', 'outreach'),
    ];
  }

  return [];
}

function normalizeRouteOverride(input: StarterRoutePlanInput, owners: Record<StarterOwnerRole, string>, fallbackTemplateKey: StarterTemplateKey): StarterRoutePlan {
  const taskType = normalizeNonEmptyText(input.task_type, '');
  const status = normalizeNonEmptyText(input.status, '');
  if (!taskType || !status) {
    throw Object.assign(new Error('Each routing_plan item requires task_type and status'), { status: 400 });
  }
  const ownerRole = normalizeOwnerRole(input.owner_role);
  const templateKey = input.template_key ? normalizeTemplateKey(input.template_key) : fallbackTemplateKey;
  return {
    key: normalizeNonEmptyText(input.key, routeKey(templateKey, taskType, status)),
    template_key: templateKey,
    task_type: taskType,
    status,
    owner_role: ownerRole,
    owner_name: normalizeNonEmptyText(input.owner_name, owners[ownerRole]),
    enabled: input.enabled !== false,
    priority: Number.isInteger(input.priority) ? Number(input.priority) : -100,
  };
}

function mergeRouteOverrides(defaultRoutes: StarterRoutePlan[], overrides: unknown, owners: Record<StarterOwnerRole, string>, fallbackTemplateKey: StarterTemplateKey): StarterRoutePlan[] {
  if (!Array.isArray(overrides)) return defaultRoutes;
  const byKey = new Map(defaultRoutes.map((route) => [route.key, route]));
  for (const raw of overrides) {
    if (!isRecord(raw)) {
      throw Object.assign(new Error('routing_plan must contain objects'), { status: 400 });
    }
    const normalized = normalizeRouteOverride(raw as StarterRoutePlanInput, owners, fallbackTemplateKey);
    byKey.set(normalized.key, normalized);
  }
  return Array.from(byKey.values());
}

async function connectedProviderForPlan(tenantId: number): Promise<string | null> {
  const connected = await getConnectedProviderSlugs(tenantId);
  if (connected.length === 0) return null;
  return resolveSchemaSafePreferredProvider(connected);
}

function modelRoutingFor(provider: string | null, model: string | null, labelPrefix: string): StarterModelRoutingPlan[] {
  if (!provider || !model) return [];
  return [
    {
      label: `${labelPrefix} balanced`,
      max_points: 3,
      provider,
      model,
      thinking_level: 'medium',
      fast_mode: null,
      enabled: true,
    },
    {
      label: `${labelPrefix} complex`,
      max_points: 8,
      provider,
      model,
      thinking_level: 'high',
      fast_mode: null,
      enabled: true,
    },
  ];
}

function verificationFor(template: StarterTemplateCatalogEntry): StarterWorkflowPlan['verification'] {
  if (template.key === 'development') {
    return {
      evidence_gates: ['completed_for_review: review_branch, review_commit', 'qa_pass: qa_verified_commit matches review_commit', 'live_verified: deployed_commit, live_verified_by, live_verified_at'],
      sample_route_checks: [
        { task_type: 'backend', status: 'ready', expected_owner_role: 'implementation' },
        { task_type: 'backend', status: 'review', expected_owner_role: 'review' },
        { task_type: 'backend', status: 'ready_to_merge', expected_owner_role: 'release' },
      ],
    };
  }
  if (template.key === 'ops') {
    return {
      evidence_gates: ['approval_blocked routes approval waits to stalled', 'completed from human_approval routes to done'],
      sample_route_checks: [
        { task_type: 'ops', status: 'triage', expected_owner_role: 'pm' },
        { task_type: 'ops', status: 'risk_review', expected_owner_role: 'review' },
        { task_type: 'ops', status: 'action_plan', expected_owner_role: 'ops' },
        { task_type: 'ops', status: 'human_approval', expected_owner_role: 'approval' },
      ],
    };
  }
  if (template.key === 'lead-generation') {
    return {
      evidence_gates: ['outreach/proposal drafts route through human_approval before sent/follow-up'],
      sample_route_checks: [
        { task_type: 'research', status: 'research', expected_owner_role: 'research' },
        { task_type: 'outreach', status: 'outreach_draft', expected_owner_role: 'outreach' },
        { task_type: 'proposal', status: 'human_approval', expected_owner_role: 'approval' },
      ],
    };
  }
  return { evidence_gates: [], sample_route_checks: [] };
}

export function listStarterTemplates(): StarterTemplateCatalogEntry[] {
  return STARTER_TEMPLATE_CATALOG.map((template) => ({ ...template, owner_roles: [...template.owner_roles] }));
}

export type StarterPlanOptions = {
  /** The operator applying the plan. Only the operator's plan grants host.execute and approves setups. */
  approver?: string | null;
};

export const STARTER_HOST_EXECUTION_SUMMARY = 'Applying this setup lets each starter agent run on this machine: it gets the host.execute permission, so it can start its runtime and run commands here, and its setup is approved as created. Changes you make to it later are approved when you save them. You can remove the permission on the agent\'s Capability map.';
const STARTER_HOST_EXECUTION_WITHHELD = 'The starter agents will not be able to run until the operator grants host.execute on each agent\'s Capability map and approves its setup.';

function starterRuntimeTypeFor(input: StarterPlanInput): StarterRuntimeType {
  if (input.runtime_type === undefined || input.runtime_type === null || input.runtime_type === '') return RECOMMENDED_STARTER_RUNTIME;
  if (isStarterRuntimeType(input.runtime_type)) return input.runtime_type;
  throw Object.assign(new Error(`runtime_type must be one of: ${STARTER_RUNTIME_TYPES.join(', ')}`), { status: 400 });
}

export async function buildStarterSetupPlan(db: Db, tenantId: number, input: StarterPlanInput = {}, options: StarterPlanOptions = {}): Promise<StarterSetupPlan> {
  const templateKeys = normalizeTemplateKeys(input);
  const templates = templateKeys.map((key) => STARTER_TEMPLATE_CATALOG.find((entry) => entry.key === key)!);
  const primaryTemplate = templates[0];
  const projectName = normalizeNonEmptyText(input.project_name, 'Agent HQ Project');
  const owners = ownerMap(input);

  const runtimeType = starterRuntimeTypeFor(input);
  const runtime = await detectStarterRuntime(db, runtimeType);
  const requiresAgents = templates.some((template) => template.key !== 'blank');
  const compatibilityErrors: string[] = [];
  const compatibilityWarnings: string[] = [];
  let provider: string | null;
  let model: string | null;

  if (runtimeType === 'openclaw') {
    provider = await connectedProviderForPlan(tenantId);
    model = defaultAgentModelForProvider(provider);
    if (requiresAgents && (await readRuntimeConnectionConfig(db))?.kind !== 'openclaw') {
      compatibilityErrors.push('Starter agents require a configured OpenClaw runtime. Configure runtime before applying this template.');
    }
    if (requiresAgents && !provider) {
      compatibilityErrors.push('Starter agents require at least one connected provider.');
    }
    if (requiresAgents) {
      const providerError = await validateAgentProviderSelection(tenantId, provider, model);
      if (providerError) compatibilityErrors.push(providerError);
    }
  } else {
    // A Claude Code or Codex agent runs the CLI with the operator's own login, which is its model
    // provider, and leaves the model to the CLI's default.
    provider = runtime.login?.provider_slug ?? (runtimeType === 'codex' ? 'openai-codex' : 'anthropic');
    model = null;
    if (requiresAgents && runtime.status !== 'ready') {
      compatibilityErrors.push(runtime.fix.length ? `${runtime.message} Run: ${runtime.fix.join(', then ')}.` : runtime.message);
    }
  }

  const ownerRoles = Array.from(new Set(templates.flatMap((template) => template.owner_roles)));
  const agents = requiresAgents
    ? ownerRoles.map((ownerRole) => {
        const details = OWNER_AGENT_DETAILS[ownerRole];
        return {
          owner_role: ownerRole,
          owner_name: owners[ownerRole],
          name: owners[ownerRole],
          job_title: details.job_title,
          role: details.role,
          runtime_type: runtimeType,
          preferred_provider: provider ?? 'anthropic',
          model,
          skill_names: [...details.skill_names],
        };
      })
    : [];

  const workflows = templates.map((template) => {
    const defaultRoutes = defaultRoutesForTemplate(template, owners);
    const routes = mergeRouteOverrides(
      defaultRoutes,
      input.routing_plan,
      owners,
      template.key,
    ).filter((route) => route.template_key === template.key || templateKeys.length === 1);
    const modelRouting = modelRoutingFor(provider, model, template.label);
    return {
      template,
      workflow: {
        name: workflowNameFor(template, input, templates.length),
        workflow_type: template.workflow_type,
        goal: template.key === 'blank'
          ? 'Manual setup workflow.'
          : `Template-generated ${template.label.toLowerCase()} workflow.`,
      },
      statuses: template.key === 'blank'
        ? ['todo', 'ready', 'in_progress', 'review', 'done']
        : template.key === 'development'
          ? ['todo', 'ready', 'in_progress', 'dev_deploy_queued', 'dev_deploying', 'review', 'ready_to_merge', 'deployed', 'done']
          : template.key === 'ops'
            ? ['todo', 'intake', 'triage', 'risk_review', 'impact_review', 'action_plan', 'stakeholder_update', 'human_approval', 'blocked', 'stalled', 'done']
            : ['intake', 'qualification', 'research', 'outreach_draft', 'human_approval', 'sent', 'follow_up', 'done'],
      task_types: getStarterTaskTypesForWorkflowType(template.workflow_type),
      fields: fieldsForWorkflowType(template.workflow_type),
      routes,
      model_routing: template.key === 'blank' ? [] : modelRouting,
      verification: verificationFor(template),
    };
  });

  const routes = workflows.flatMap((workflow) => workflow.routes);
  const modelRouting = workflows.flatMap((workflow) => workflow.model_routing);
  const changes: StarterSetupPlan['preview']['changes'] = [
    { action: 'create', resource: 'project', name: projectName, reason: 'starter setup creates one project for the selected templates' },
    ...workflows.map((workflow) => ({ action: 'create' as const, resource: 'workflow', name: workflow.workflow.name, reason: `${workflow.template.label} template selected` })),
    ...agents.map((agent) => ({ action: 'create' as const, resource: 'agent', name: agent.name, reason: `${agent.owner_role} owner mapping` })),
    ...(routes.length ? [{ action: 'create' as const, resource: 'routing', name: `${routes.length} route rules`, reason: 'owner answers converted into starter routing rules' }] : []),
    ...(modelRouting.length ? [{ action: 'create' as const, resource: 'model_policy', name: `${modelRouting.length} model routing defaults`, reason: 'provider-compatible default model policy' }] : []),
    ...(agents.length && runtime.login ? [{ action: 'create' as const, resource: 'provider_connection', name: runtime.login.display_name, reason: `the starter agents run ${runtime.label} with this login` }] : []),
  ];
  const grantsHostExecution = Boolean(options.approver) && agents.length > 0;
  if (grantsHostExecution) {
    for (const name of new Set(agents.map((agent) => agent.name))) {
      changes.push({ action: 'create', resource: 'permission', name: `${name}: host.execute`, reason: 'lets the agent run on this machine' });
    }
  }

  return {
    template: primaryTemplate,
    templates,
    project: {
      name: projectName,
      description: `Created from starter templates: ${templates.map((template) => template.label).join(', ')}`,
    },
    workflow: workflows[0].workflow,
    workflows,
    agents,
    routes,
    model_routing: modelRouting,
    runtime,
    compatibility: {
      ok: compatibilityErrors.length === 0,
      runtime: runtimeType,
      provider,
      errors: compatibilityErrors,
      warnings: compatibilityWarnings,
    },
    preview: { changes },
    execution_access: {
      host_execute: grantsHostExecution,
      summary: agents.length === 0 ? '' : grantsHostExecution ? STARTER_HOST_EXECUTION_SUMMARY : STARTER_HOST_EXECUTION_WITHHELD,
    },
    editable: {
      can_change_owner: true,
      can_disable_route: true,
      can_add_task_type: true,
      advanced_path: '/routing',
    },
  };
}

async function insertProject(db: Db, tenantId: number, plan: StarterSetupPlan): Promise<number> {
  const result = await db.run(`
    INSERT INTO projects (tenant_id, name, description, context_md)
    VALUES (?, ?, ?, ?)
  `, tenantId, plan.project.name, plan.project.description, '');
  return Number(result.lastInsertId);
}

async function insertWorkflow(db: Db, tenantId: number, projectId: number, workflow: StarterWorkflowPlan): Promise<number> {
  const result = await db.run(`
    INSERT INTO workflows (tenant_id, project_id, name, goal, workflow_type, status, length_kind, length_value)
    VALUES (?, ?, ?, ?, ?, 'active', 'time', 'ongoing')
  `, tenantId, projectId, workflow.workflow.name, workflow.workflow.goal, workflow.workflow.workflow_type);
  const workflowId = Number(result.lastInsertId);
  await seedWorkflowTaskPolicy(db, workflowId);
  return workflowId;
}

async function tenantPredicate(db: Db, table: string, tenantId: number): Promise<{ sql: string; params: unknown[] }> {
  if (!await tableHasColumn(db, table, 'tenant_id')) return { sql: '', params: [] };
  return { sql: ' AND tenant_id = ?', params: [tenantId] };
}

async function tenantInsert(db: Db, table: string, tenantId: number): Promise<{ columns: string; placeholders: string; params: unknown[] }> {
  if (!await tableHasColumn(db, table, 'tenant_id')) return { columns: '', placeholders: '', params: [] };
  return { columns: 'tenant_id, ', placeholders: '?, ', params: [tenantId] };
}

async function ensureStarterWorkflowTypeRegistry(db: Db, tenantId: number, workflow: StarterWorkflowPlan): Promise<void> {
  const workflowType = workflow.workflow.workflow_type;
  const workflowTypeSeed = STARTER_WORKFLOW_TYPE_SEEDS.find((seed) => seed.key === workflowType);
  if (!workflowTypeSeed) return;

  const typeTenant = await tenantPredicate(db, 'workflow_types', tenantId);
  const existingType = await db.get(`
    SELECT key, is_system
    FROM workflow_types
    WHERE key = ?
      ${typeTenant.sql}
    LIMIT 1
  `, workflowType, ...typeTenant.params) as { key: string; is_system: number } | undefined;

  if (!existingType) {
    const insert = await tenantInsert(db, 'workflow_types', tenantId);
    await db.run(`
      INSERT INTO workflow_types (${insert.columns}key, name, description, is_system, created_at, updated_at)
      VALUES (${insert.placeholders}?, ?, ?, 1, to_char(now() AT TIME ZONE 'utc', 'YYYY-MM-DD HH24:MI:SS'), to_char(now() AT TIME ZONE 'utc', 'YYYY-MM-DD HH24:MI:SS'))
    `, ...insert.params, workflowTypeSeed.key, workflowTypeSeed.name, workflowTypeSeed.description);
  } else if (existingType.is_system === 1) {
    await db.run(`
      UPDATE workflow_types
      SET name = ?, description = ?, is_system = 1, updated_at = to_char(now() AT TIME ZONE 'utc', 'YYYY-MM-DD HH24:MI:SS')
      WHERE key = ?
        ${typeTenant.sql}
    `, workflowTypeSeed.name, workflowTypeSeed.description, workflowType, ...typeTenant.params);
  }

  const taskTypes = getStarterTaskTypesForWorkflowType(workflowType);
  const taskTypeTenant = await tenantPredicate(db, 'workflow_type_task_types', tenantId);
  if (taskTypes.length > 0) {
    await db.run(`
      DELETE FROM workflow_type_task_types
      WHERE workflow_type_key = ?
        ${taskTypeTenant.sql}
        AND COALESCE(is_system, 0) = 1
        AND task_type NOT IN (${taskTypes.map(() => '?').join(', ')})
    `, workflowType, ...taskTypeTenant.params, ...taskTypes);
  }
  const taskTypeInsert = await tenantInsert(db, 'workflow_type_task_types', tenantId);
  const taskTypeExistingSql = `
    SELECT id, is_system
    FROM workflow_type_task_types
    WHERE workflow_type_key = ? AND task_type = ?
      ${taskTypeTenant.sql}
    LIMIT 1
  `;
  const taskTypeCreateSql = `
    INSERT INTO workflow_type_task_types (${taskTypeInsert.columns}workflow_type_key, task_type, is_system, created_at, updated_at)
    VALUES (${taskTypeInsert.placeholders}?, ?, 1, to_char(now() AT TIME ZONE 'utc', 'YYYY-MM-DD HH24:MI:SS'), to_char(now() AT TIME ZONE 'utc', 'YYYY-MM-DD HH24:MI:SS'))
  `;
  const taskTypeUpdateSql = `
    UPDATE workflow_type_task_types
    SET is_system = 1, updated_at = to_char(now() AT TIME ZONE 'utc', 'YYYY-MM-DD HH24:MI:SS')
    WHERE workflow_type_key = ? AND task_type = ?
      ${taskTypeTenant.sql}
  `;
  for (const taskType of taskTypes) {
    const existing = await db.get(taskTypeExistingSql, workflowType, taskType, ...taskTypeTenant.params) as { id: number; is_system: number } | undefined;
    if (!existing) await db.run(taskTypeCreateSql, ...taskTypeInsert.params, workflowType, taskType);
    else if (existing.is_system === 1) await db.run(taskTypeUpdateSql, workflowType, taskType, ...taskTypeTenant.params);
  }

  const fieldSeed = STARTER_FIELD_SCHEMA_SEEDS.find((seed) => seed.workflowType === workflowType);
  if (fieldSeed) {
    const schemaJson = JSON.stringify(fieldSeed.schema);
    const fieldTenant = await tenantPredicate(db, 'task_field_schemas', tenantId);
    const existing = await db.get(`
      SELECT id, is_system
      FROM task_field_schemas
      WHERE workflow_type_key = ? AND task_type IS NULL
        ${fieldTenant.sql}
      LIMIT 1
    `, workflowType, ...fieldTenant.params) as { id: number; is_system: number } | undefined;
    if (!existing) {
      const insert = await tenantInsert(db, 'task_field_schemas', tenantId);
      await db.run(`
        INSERT INTO task_field_schemas (${insert.columns}workflow_type_key, task_type, schema_json, is_system, created_at, updated_at)
        VALUES (${insert.placeholders}?, NULL, ?, 1, to_char(now() AT TIME ZONE 'utc', 'YYYY-MM-DD HH24:MI:SS'), to_char(now() AT TIME ZONE 'utc', 'YYYY-MM-DD HH24:MI:SS'))
      `, ...insert.params, workflowType, schemaJson);
    } else if (existing.is_system === 1) {
      await db.run(`
        UPDATE task_field_schemas
        SET schema_json = ?, is_system = 1, updated_at = to_char(now() AT TIME ZONE 'utc', 'YYYY-MM-DD HH24:MI:SS')
        WHERE workflow_type_key = ? AND task_type IS NULL
          ${fieldTenant.sql}
      `, schemaJson, workflowType, ...fieldTenant.params);
    }
  }

  await seedWorkflowTypeTaskStatuses(db, workflowType, { force: true, tenantId });

  const outcomeSeed = STARTER_WORKFLOW_OUTCOME_SEEDS.find((seed) => seed.workflowType === workflowType);
  if (!outcomeSeed) return;

  const outcomeTenant = await tenantPredicate(db, 'workflow_type_outcomes', tenantId);
  const outcomeInsert = await tenantInsert(db, 'workflow_type_outcomes', tenantId);
  const existingOutcomeSql = `
    SELECT id, is_system
    FROM workflow_type_outcomes
    WHERE workflow_type_key = ?
      AND (task_type = ? OR (task_type IS NULL AND ?::text IS NULL))
      AND outcome_key = ?
      ${outcomeTenant.sql}
    LIMIT 1
  `;
  const createOutcomeSql = `
    INSERT INTO workflow_type_outcomes (
      ${outcomeInsert.columns}workflow_type_key, task_type, outcome_key, label, description, enabled, behavior, badge_variant, stage_order, is_system, metadata_json, created_at, updated_at
    ) VALUES (${outcomeInsert.placeholders}?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, to_char(now() AT TIME ZONE 'utc', 'YYYY-MM-DD HH24:MI:SS'), to_char(now() AT TIME ZONE 'utc', 'YYYY-MM-DD HH24:MI:SS'))
  `;
  const updateOutcomeSql = `
    UPDATE workflow_type_outcomes
    SET label = ?, description = ?, enabled = ?, behavior = ?, badge_variant = ?, stage_order = ?, is_system = 1, metadata_json = ?, updated_at = to_char(now() AT TIME ZONE 'utc', 'YYYY-MM-DD HH24:MI:SS')
    WHERE workflow_type_key = ?
      AND (task_type = ? OR (task_type IS NULL AND ?::text IS NULL))
      AND outcome_key = ?
      ${outcomeTenant.sql}
  `;
  for (const outcome of outcomeSeed.outcomes) {
    const taskType = outcome.task_type ?? null;
    const enabled = outcome.enabled ?? 1;
    const behavior = outcome.behavior ?? (taskType ? 'extend' : 'base');
    const badge = outcome.badge_variant ?? null;
    const metadataJson = JSON.stringify(outcome.metadata ?? {});
    const existing = await db.get(existingOutcomeSql, workflowType, taskType, taskType, outcome.outcome_key, ...outcomeTenant.params) as { id: number; is_system: number } | undefined;
    if (!existing) {
      await db.run(createOutcomeSql, ...outcomeInsert.params, workflowType, taskType, outcome.outcome_key, outcome.label, outcome.description, enabled, behavior, badge, outcome.stage_order, metadataJson);
    } else if (existing.is_system === 1) {
      await db.run(updateOutcomeSql, outcome.label, outcome.description, enabled, behavior, badge, outcome.stage_order, metadataJson, workflowType, taskType, taskType, outcome.outcome_key, ...outcomeTenant.params);
    }
  }
}

/**
 * Records the CLI login the starter agents run with as a provider connection, so a Codex agent uses
 * that login instead of an empty per-agent profile. An existing connection is reused unchanged:
 * rewriting it would change the version other agents' approved setups recorded.
 */
async function ensureStarterLoginConnection(db: Db, tenantId: number, runtime: StarterRuntimeOption): Promise<number | null> {
  const login = runtime.login;
  if (!login) return null;
  const existing = await db.get<{ id: number; status: string }>(`
    SELECT id, status FROM provider_connections
    WHERE tenant_id = ? AND runtime_type = ? AND provider_slug = ? AND auth_mode = ? AND external_ref = ?
  `, tenantId, login.runtime_type, login.provider_slug, login.auth_mode, login.external_ref);
  if (existing) {
    if (existing.status !== 'connected') {
      await db.run(`
        UPDATE provider_connections
        SET status = 'connected', validation_error = NULL,
            last_validated_at = to_char(now() AT TIME ZONE 'utc', 'YYYY-MM-DD HH24:MI:SS'),
            updated_at = to_char(now() AT TIME ZONE 'utc', 'YYYY-MM-DD HH24:MI:SS')
        WHERE id = ? AND tenant_id = ?
      `, existing.id, tenantId);
    }
    return Number(existing.id);
  }
  const result = await db.run(`
    INSERT INTO provider_connections (
      tenant_id, provider_slug, auth_mode, runtime_type, external_ref, display_name,
      status, metadata, last_validated_at, validation_error
    ) VALUES (?, ?, ?, ?, ?, ?, 'connected', ?, to_char(now() AT TIME ZONE 'utc', 'YYYY-MM-DD HH24:MI:SS'), NULL)
  `, tenantId, login.provider_slug, login.auth_mode, login.runtime_type, login.external_ref, login.display_name,
  JSON.stringify({ credential_owner: login.runtime_type, created_by: 'starter_setup' }));
  return Number(result.lastInsertId);
}

async function insertAgent(db: Db, tenantId: number, projectId: number, projectName: string, agent: StarterAgentPlan, providerConnectionId: number | null): Promise<number> {
  const sessionKey = buildCanonicalAgentMainSessionKey({
    projectName,
    projectSlug: slugifySessionKeyPart(projectName, 'project'),
    agentName: agent.name,
    role: agent.job_title,
  });
  const result = await db.run(`
    INSERT INTO agents (
      tenant_id, name, role, session_key, workspace_path, status, runtime_type, runtime_config,
      project_id, preferred_provider, model, system_role, enabled, job_title,
      job_instructions, skill_names, timeout_seconds, stall_threshold_min, max_retries, sort_rules,
      provider_connection_id
    )
    VALUES (?, ?, ?, ?, '', 'idle', ?, NULL, ?, ?, ?, NULL, 1, ?, ?, ?, ?, 30, 3, '[]', ?)
  `, tenantId, agent.name, agent.role, sessionKey, agent.runtime_type, projectId, agent.preferred_provider, agent.model, agent.job_title, `Starter owner role: ${agent.owner_role}`, JSON.stringify(agent.skill_names), DEFAULT_RUN_MAX_DURATION_SECONDS, providerConnectionId);
  return Number(result.lastInsertId);
}

async function insertRoutingRule(db: Db, tenantId: number, workflowId: number, projectId: number, workflowType: string, route: StarterRoutePlan, agentId: number): Promise<number> {
  const result = await db.run(`
    INSERT INTO workflow_task_routing_rules (tenant_id, workflow_id, project_id, workflow_type, task_type, status, agent_id, enabled, priority, is_system, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, to_char(now() AT TIME ZONE 'utc', 'YYYY-MM-DD HH24:MI:SS'), to_char(now() AT TIME ZONE 'utc', 'YYYY-MM-DD HH24:MI:SS'))
  `, tenantId, workflowId, projectId, workflowType, route.task_type, route.status, agentId, route.enabled ? 1 : 0, route.priority);
  return Number(result.lastInsertId);
}

async function insertModelRouting(db: Db, tenantId: number, projectId: number, workflowId: number, rule: StarterModelRoutingPlan): Promise<number> {
  const hasTenant = await tableHasColumn(db, 'story_point_model_routing', 'tenant_id');
  const columns = [
    ...(hasTenant ? ['tenant_id'] : []),
    'project_id', 'workflow_id', 'workflow_type', 'max_points', 'provider', 'model', 'fallback_model',
    'max_turns', 'max_budget_usd', 'thinking_level', 'fast_mode', 'enabled', 'label',
  ];
  const values = [
    ...(hasTenant ? [tenantId] : []),
    projectId,
    workflowId,
    null,
    rule.max_points,
    rule.provider,
    rule.model,
    null,
    null,
    null,
    rule.thinking_level,
    rule.fast_mode == null ? null : (rule.fast_mode ? 1 : 0),
    rule.enabled ? 1 : 0,
    rule.label,
  ];
  const result = await db.run(`
    INSERT INTO story_point_model_routing (${columns.join(', ')})
    VALUES (${columns.map(() => '?').join(', ')})
  `, ...values);
  return Number(result.lastInsertId);
}

export async function applyStarterSetupPlan(db: Db, tenantId: number, input: StarterPlanInput = {}, options: StarterPlanOptions = {}): Promise<{
  ok: true;
  plan: StarterSetupPlan;
  project_id: number;
  workflow_id: number;
  workflow_ids: Record<string, number>;
  agent_ids: Record<string, number>;
  route_ids: number[];
  model_routing_ids: number[];
  provider_connection_id: number | null;
  execution_access: {
    host_execute_agent_ids: number[];
    approved_revisions: number;
    pending: ApprovalResult['pending'];
  };
}> {
  const plan = await buildStarterSetupPlan(db, tenantId, input, options);
  if (!plan.compatibility.ok) {
    throw Object.assign(new Error(plan.compatibility.errors.join('; ')), {
      status: 422,
      code: 'starter_template_incompatible',
      compatibility: plan.compatibility,
    });
  }

  return await db.withTransaction(async (db) => {
    const projectId = await insertProject(db, tenantId, plan);
    const workflowIds: Record<string, number> = {};
    const agentIdsByOwner = new Map<string, number>();
    const agentIds: Record<string, number> = {};
    const providerConnectionId = plan.agents.length ? await ensureStarterLoginConnection(db, tenantId, plan.runtime) : null;

    for (const agent of plan.agents) {
      const key = agent.owner_name.trim().toLowerCase();
      const id = agentIdsByOwner.get(key) ?? (await insertAgent(db, tenantId, projectId, plan.project.name, agent, providerConnectionId));
      agentIdsByOwner.set(key, id);
      agentIds[agent.owner_role] = id;
    }

    const routeIds: number[] = [];
    const routedAgents: Array<{ agent_id: number; workflow_id: number; enabled: number }> = [];
    const modelRoutingIds: number[] = [];
    for (const workflow of plan.workflows) {
      await ensureStarterWorkflowTypeRegistry(db, tenantId, workflow);
      const workflowId = await insertWorkflow(db, tenantId, projectId, workflow);
      workflowIds[workflow.template.key] = workflowId;
      for (const route of workflow.routes) {
        const agentId = agentIds[route.owner_role];
        if (!agentId) continue;
        routeIds.push(await insertRoutingRule(db, tenantId, workflowId, projectId, workflow.workflow.workflow_type, route, agentId));
        routedAgents.push({ agent_id: agentId, workflow_id: workflowId, enabled: route.enabled ? 1 : 0 });
      }
      for (const rule of workflow.model_routing) {
        modelRoutingIds.push(await insertModelRouting(db, tenantId, projectId, workflowId, rule));
      }
    }

    // The plan said so on screen: the operator's starter agents may run here, with their runtime
    // profiles and their workflows' setups approved as created.
    const starterAgentIds = [...new Set(agentIdsByOwner.values())];
    const hostExecuteAgentIds: number[] = [];
    let approval: ApprovalResult = { approved: [], pending: [] };
    if (plan.execution_access.host_execute && options.approver) {
      for (const agentId of starterAgentIds) {
        await grantAgentMcpCapabilities(db, agentId, ['host.execute'], options.approver);
        hostExecuteAgentIds.push(agentId);
      }
      const operatorApproval = (await OperatorApproval.forActor(options.approver, db, tenantId))
        .markCreated({ agents: starterAgentIds, workflows: Object.values(workflowIds) });
      approval = await (await operatorApproval.assignRoutes(routedAgents)).finish();
    }

    return {
      ok: true as const,
      plan,
      project_id: projectId,
      workflow_id: Object.values(workflowIds)[0] ?? 0,
      workflow_ids: workflowIds,
      agent_ids: agentIds,
      route_ids: routeIds,
      model_routing_ids: modelRoutingIds,
      provider_connection_id: providerConnectionId,
      execution_access: {
        host_execute_agent_ids: hostExecuteAgentIds,
        approved_revisions: approval.approved.length,
        pending: approval.pending,
      },
    };
  });
}
