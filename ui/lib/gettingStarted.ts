export type GettingStartedStatus = 'not_started' | 'choosing' | 'active' | 'dismissed' | 'completed';

export type GettingStartedPartId = 'essentials' | 'advanced';

export interface GettingStartedStep {
  id: string;
  route: string;
  // Short page name for the "Opening …" state while the route loads.
  pageLabel: string;
  // Tried in order; the first one that renders with a visible size gets the spotlight.
  // When none render, the card shows centered without a spotlight.
  selectors: string[];
  title: string;
  description: string;
  continueLabel?: string;
  preferredCardSide?: 'left' | 'right';
}

export interface GettingStartedPart {
  id: GettingStartedPartId;
  label: string;
  title: string;
  summary: string;
  steps: GettingStartedStep[];
}

export interface GettingStartedSnapshot {
  status: GettingStartedStatus;
  partId: GettingStartedPartId;
  stepIndex: number;
  completedParts: GettingStartedPartId[];
}

export const INITIAL_GETTING_STARTED_SNAPSHOT: GettingStartedSnapshot = {
  status: 'not_started', partId: 'essentials', stepIndex: 0, completedParts: [],
};

const STATUS_KEY = 'agent-hq:getting-started:status';
const PART_KEY = 'agent-hq:getting-started:part';
const STEP_KEY = 'agent-hq:getting-started:step';
const STEP_ID_KEY = 'agent-hq:getting-started:step-id';
const COMPLETED_PARTS_KEY = 'agent-hq:getting-started:completed-parts';

// Older installs stored the position in these original tours. Keep their order fixed.
const LEGACY_STEPS: Record<GettingStartedPartId, string[]> = {
  essentials: ['dashboard', 'projects', 'agents', 'providers', 'workflows', 'routing', 'tasks', 'chat', 'workspaces', 'connect-assistant'],
  advanced: ['workflow-definitions', 'routing-automation', 'model-routing', 'capabilities', 'teams', 'recurring-tasks', 'metrics', 'dashboard-editing', 'settings', 'settings-mcp', 'tenants'],
};

export const GETTING_STARTED_CHANGED_EVENT = 'agent-hq:getting-started:changed';

const target = (name: string) => `[data-tour-target="${name}"]`;

export const GETTING_STARTED_PARTS: GettingStartedPart[] = [
  {
    id: 'essentials',
    label: 'Part 1',
    title: 'Essentials',
    summary: 'Follow one task from project setup and launch approvals to its run, recorded prompt, conversation, and output.',
    steps: [
      {
        id: 'dashboard',
        route: '/',
        pageLabel: 'Dashboard',
        selectors: [target('dashboard-overview'), target('dashboard-toolbar')],
        title: 'Start on the dashboard',
        description: 'After guided setup, the Operational overview shows active work and recent outcomes. An empty dashboard is expected before your first task. To return to this install, run agent-hq open. If prompted to sign in, paste the operator token printed by agent-hq token.',
      },
      {
        id: 'projects',
        route: '/projects',
        pageLabel: 'Projects',
        selectors: [target('projects-list')],
        title: 'Choose a project for your first task',
        description: 'Use the project created by guided setup, or select New Project. For this walkthrough, give your team a small task such as drafting a project introduction. Open the project and edit Project Context to give every dispatched agent the same background.',
      },
      {
        id: 'agents',
        route: '/agents',
        pageLabel: 'Agents',
        selectors: [target('agents-list')],
        title: 'Choose the agent that will do the work',
        description: 'Open a starter agent or use New Agent. Agent Info shows its runtime. We recommend Claude Code for a first agent. Other options include Codex, OpenClaw, Hermes, and Webhook. For Codex, Sandbox controls file access and Reasoning effort controls how much reasoning it uses. Runtime default lets Codex choose the effort unless the run overrides it.',
      },
      {
        id: 'providers',
        route: '/settings/providers',
        pageLabel: 'Providers',
        selectors: [target('settings-providers-main'), target('settings-tabs')],
        title: 'Check the login for your agent’s runtime',
        description: 'Claude Code and Codex use their own CLI login on the machine that runs the agent. If either reports a sign-in failure, reconnect that CLI there. For OpenClaw, check the connection in Settings → OpenClaw Gateway and connect its model provider here.',
      },
      {
        id: 'workflows',
        route: '/workflows',
        pageLabel: 'Workflows',
        selectors: [target('workflows-list')],
        title: 'Give the task a workflow and a goal',
        description: 'Choose an active workflow in your project, or use New Workflow and pick a Workflow Type. Set the Workflow Goal to describe what a good project introduction should cover. The agent receives that goal with each task. Clone Workflow Setup can reuse assignment rules and model routing.',
      },
      {
        id: 'routing',
        route: '/routing',
        pageLabel: 'Task Routing',
        selectors: [target('routing-tabs')],
        title: 'Find the rule that will pick up your task',
        description: 'Choose the project and workflow type on the Graph tab. In Assignment Rules, find the task type and starting status routed to your agent. Guided setup creates starter rules. On a blank project, add a rule before putting your task in that status.',
      },
      {
        id: 'approvals',
        route: '/approvals',
        pageLabel: 'Approvals',
        selectors: [target('approvals-views')],
        title: 'Check whether your agent can start',
        description: 'Needs attention lists checks that need review. If it’s empty, All agents shows each enabled agent. Check Allowed to run for machine access, Agent setup for the runtime and instructions, and Workflow setups for this workflow’s repository and setup commands. Guided setup grants starter agents machine access. For agents added later, open their row to review it.',
      },
      {
        id: 'tasks',
        route: '/tasks',
        pageLabel: 'Tasks',
        selectors: [target('tasks-board')],
        title: 'Create the task and follow its first run',
        description: 'Use Create Task, enter “Draft a project introduction,” and choose the active workflow, type, and status from your rule. Open the task’s full page. Can’t start means the task is waiting before launch. Review and approve opens the blocking check. Once a run starts, its record shows who ran it, the outcome or failure reason, and a link to its chat.',
      },
      {
        id: 'context-run',
        route: '/context',
        pageLabel: 'Context',
        selectors: [target('context-selection')],
        title: 'See the prompt Agent HQ sent',
        description: 'Select the project, the agent, and the introduction task under Recorded runs. Prompt shows the prompt Agent HQ wrote for that run. Instructions & skills and Tools explain the other sources available to the agent. Before a run is recorded, select an agent to explore its sources. Workflow & project shows the project context and the selected workflow’s goal.',
      },
      {
        id: 'chat',
        route: '/chat',
        pageLabel: 'Chat',
        selectors: [target('chat-filters'), target('chat-main-panel')],
        title: 'Talk to the agent or read the run',
        description: 'In Chats, filter by Project and then Agent. For a direct conversation, open the agent detail page and choose Chat. It opens the direct chat with both filters set. To read what happened on the introduction task, choose View beside that run on the task page.',
      },
      {
        id: 'workspaces',
        route: '/workspaces',
        pageLabel: 'Workspaces',
        selectors: [target('workspaces-main')],
        title: 'Find the agent’s output',
        description: 'Filter Workspaces by your project and open the agent’s workspace. If the introduction task produced a file there, select it to preview the result.',
      },
      {
        id: 'connect-assistant',
        route: '/settings/mcp',
        pageLabel: 'MCP',
        selectors: [target('settings-mcp-connect'), target('settings-mcp-main')],
        title: 'Connect an assistant for help with setup',
        description: 'Settings → MCP shows how to connect Claude or ChatGPT to Agent HQ with a scoped credential. Ask which base defaults your starter created and which optional manual configuration your team still needs. You can replay Essentials or start Advanced from Getting Started.',
        continueLabel: 'Finish',
      },
    ],
  },
  {
    id: 'advanced',
    label: 'Part 2',
    title: 'Advanced',
    summary: 'Workflow definitions, automation and gates, model routing, capabilities, teams, metrics, and tenants.',
    steps: [
      {
        id: 'workflow-definitions',
        route: '/workflow-definitions',
        pageLabel: 'Workflow Definitions',
        selectors: [target('workflow-definitions-main')],
        title: 'Workflow Definitions shape every workflow',
        description: 'A workflow definition is a reusable workflow type. Its tabs set the Status Labels tasks move through, the Task Fields they carry, the Relationships between tasks, the Run Outcomes agents can report, and Metrics. Base installs can seed a starter definition; customize it before relying on automation.',
      },
      {
        id: 'routing-automation',
        route: '/routing',
        pageLabel: 'Task Routing',
        selectors: [target('routing-tabs')],
        title: 'Automate transitions and add gates',
        description: 'Automatic Transitions set a task\'s next status when an agent reports a run outcome. Gate Requirements check task evidence before an outcome is accepted, and either block or warn. Workflow Events map events from outside systems to task changes. Agent Contract is the text template injected into every dispatched run for a workflow type.',
      },
      {
        id: 'model-routing',
        route: '/model-routing',
        pageLabel: 'Model Routing',
        selectors: [target('model-routing-main')],
        title: 'Model Routing sets model policy',
        description: 'Model Routing chooses the provider, model, reasoning effort, turn limits, and budget for a dispatch based on the task\'s story points. Set project or workflow-type defaults for normal work, and workflow overrides for special cases.',
      },
      {
        id: 'capabilities',
        route: '/capabilities',
        pageLabel: 'Capabilities',
        selectors: [target('capabilities-main')],
        title: 'Capabilities extend what agents can do',
        description: 'Skills teach agents repeatable procedures, Tools expose callable actions, and MCP Servers connect external systems. Assign each agent only the capabilities it needs.',
      },
      {
        id: 'teams',
        route: '/teams',
        pageLabel: 'Teams',
        selectors: [target('teams-main')],
        title: 'Teams coordinate groups of agents',
        description: 'A team gives its members a shared goal, awareness of who else is working the same problem, a default capability bundle, and a reusable routing shape. Create a team when several agents work together on one problem.',
      },
      {
        id: 'recurring-tasks',
        route: '/tasks/recurring',
        pageLabel: 'Recurring Tasks',
        selectors: [target('recurring-tasks-main')],
        title: 'Recurring Tasks automate repeat work',
        description: 'Recurring Tasks create normal tasks on a schedule inside a fixed workflow. They do not launch agents directly; the generated tasks still follow your workflow and assignment rules.',
      },
      {
        id: 'metrics',
        route: '/metrics',
        pageLabel: 'Metrics',
        selectors: [target('metrics-tabs')],
        title: 'Metrics show how work is going',
        description: 'Explorer answers ad hoc questions about tasks and runs, and Analyze digs into one metric. Save definitions you reuse in the Metric library and Reports. Coverage shows which history has recorded evidence; missing history is excluded or reported as unknown.',
      },
      {
        id: 'dashboard-editing',
        route: '/',
        pageLabel: 'Dashboard',
        selectors: [target('dashboard-toolbar')],
        title: 'Build your own dashboards',
        description: 'Use Edit layout to add sections and blocks, including saved metrics and reports from Metrics. New dashboard starts from a blank page or the Operational overview template.',
      },
      {
        id: 'settings',
        route: '/settings/notifications',
        pageLabel: 'Settings',
        selectors: [target('settings-tabs')],
        title: 'Settings covers the rest of your install',
        description: 'Notifications controls how you are alerted, GitHub holds the token agents use to open and merge pull requests, OpenClaw Gateway links an OpenClaw runtime, Logs shows system logs, and Display sets interface preferences.',
      },
      {
        id: 'settings-mcp',
        route: '/settings/mcp',
        pageLabel: 'MCP',
        selectors: [target('settings-mcp-main')],
        title: 'Connect external clients',
        description: 'The MCP tab documents the Agent HQ MCP server, so Claude, ChatGPT, and other clients can manage tasks, routing, and metrics. A connected assistant can also recommend what to tune next: definitions, gates, model policy, and metrics. The API tab is an interactive console for the REST API when you integrate scripts or services.',
      },
      {
        id: 'tenants',
        route: '/settings/tenants',
        pageLabel: 'Tenants',
        selectors: [target('settings-tenants-main')],
        title: 'Tenants keep workspaces separate',
        description: 'Each tenant is an isolated Agent HQ workspace. Create a tenant to keep a client or team separate, and choose which tenant is active here.',
        continueLabel: 'Finish',
      },
    ],
  },
];

export function getGettingStartedPart(partId: GettingStartedPartId): GettingStartedPart {
  return GETTING_STARTED_PARTS.find(part => part.id === partId) ?? GETTING_STARTED_PARTS[0];
}

export function getNextGettingStartedPart(partId: GettingStartedPartId): GettingStartedPart | null {
  const index = GETTING_STARTED_PARTS.findIndex(part => part.id === partId);
  return GETTING_STARTED_PARTS[index + 1] ?? null;
}

function isPartId(value: unknown): value is GettingStartedPartId {
  return GETTING_STARTED_PARTS.some(part => part.id === value);
}

function clampStepIndex(partId: GettingStartedPartId, stepIndex: number): number {
  const lastIndex = Math.max(0, getGettingStartedPart(partId).steps.length - 1);
  if (!Number.isFinite(stepIndex)) return 0;
  return Math.min(Math.max(Math.trunc(stepIndex), 0), lastIndex);
}

function emitChange() {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent(GETTING_STARTED_CHANGED_EVENT, { detail: getGettingStartedSnapshot() }));
}

function readStatus(): GettingStartedStatus {
  const raw = localStorage.getItem(STATUS_KEY);
  if (raw === 'choosing' || raw === 'active' || raw === 'dismissed' || raw === 'completed') return raw;
  return 'not_started';
}

function readPartId(): GettingStartedPartId {
  const raw = localStorage.getItem(PART_KEY);
  return isPartId(raw) ? raw : 'essentials';
}

function readCompletedParts(): GettingStartedPartId[] {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(COMPLETED_PARTS_KEY) ?? '[]');
    return Array.isArray(parsed) ? GETTING_STARTED_PARTS.map(part => part.id).filter(id => parsed.includes(id)) : [];
  } catch {
    return [];
  }
}

export function getGettingStartedSnapshot(): GettingStartedSnapshot {
  if (typeof window === 'undefined') {
    return INITIAL_GETTING_STARTED_SNAPSHOT;
  }
  const partId = readPartId();
  const legacyIndex = Number(localStorage.getItem(STEP_KEY));
  const stepId = localStorage.getItem(STEP_ID_KEY) ?? LEGACY_STEPS[partId][legacyIndex];
  const stepIndex = getGettingStartedPart(partId).steps.findIndex(step => step.id === stepId);
  return {
    status: readStatus(),
    partId,
    stepIndex: Math.max(0, stepIndex),
    completedParts: readCompletedParts(),
  };
}

export function beginGettingStartedGuide(partId: GettingStartedPartId = 'essentials', stepIndex = 0) {
  if (typeof window === 'undefined') return;
  localStorage.setItem(STATUS_KEY, 'active');
  localStorage.setItem(PART_KEY, partId);
  setGettingStartedStep(stepIndex);
}

// The sidebar's Getting Started button opens this chooser so either part can be started or replayed.
export function openGettingStartedChooser() {
  if (typeof window === 'undefined') return;
  localStorage.setItem(STATUS_KEY, 'choosing');
  emitChange();
}

export function setGettingStartedStep(stepIndex: number) {
  if (typeof window === 'undefined') return;
  const partId = readPartId();
  const step = getGettingStartedPart(partId).steps[clampStepIndex(partId, stepIndex)];
  localStorage.setItem(STEP_ID_KEY, step.id);
  localStorage.removeItem(STEP_KEY);
  emitChange();
}

export function dismissGettingStartedGuide() {
  if (typeof window === 'undefined') return;
  localStorage.setItem(STATUS_KEY, 'dismissed');
  emitChange();
}

export function completeGettingStartedPart() {
  if (typeof window === 'undefined') return;
  const partId = readPartId();
  const completed = new Set(readCompletedParts());
  completed.add(partId);
  localStorage.setItem(COMPLETED_PARTS_KEY, JSON.stringify(GETTING_STARTED_PARTS.map(part => part.id).filter(id => completed.has(id))));
  localStorage.setItem(STATUS_KEY, 'completed');
  emitChange();
}
