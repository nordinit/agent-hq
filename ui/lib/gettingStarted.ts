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
        description: 'Claude Code and Codex use their own CLI login on the machine that runs the agent. If either reports a sign-in failure, reconnect that CLI there. For OpenClaw, check the connection in Settings → Providers & runtimes → OpenClaw and connect its model provider here.',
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
        description: 'Needs attention shows missing permissions and setups to review. All agents shows every enabled agent. Allowed to run covers machine access, Tool access covers assigned tools and MCP servers, Agent setup covers the runtime and instructions, and Workflow setups covers the repository and setup commands. Guided setup grants starter agents machine access. Review it for agents you add later.',
      },
      {
        id: 'tasks',
        route: '/tasks',
        pageLabel: 'Tasks',
        selectors: [target('tasks-board')],
        title: 'Create the task and follow its first run',
        description: 'Use Create Task, enter “Draft a project introduction,” and choose the active workflow, type, and status from your rule. Choose Assignee to assign a person or agent. On the board, choose Me to see your own assignments. Open the task’s full page. Can’t start means the task is waiting before launch. Review and approve opens the blocking check. Once a run starts, its record shows who ran it, the outcome or failure reason, and a link to its chat.',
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
        id: 'people-access',
        route: '/settings/people',
        pageLabel: 'People',
        selectors: [target('settings-people'), target('settings-tabs')],
        title: 'Invite a teammate and scope their access',
        description: 'In Roles, duplicate Viewer or Contributor and choose permissions. Review the affected assignments before saving. In Users, invite a person and assign their role to one project or workflow. Check Effective access, then share their single-use invitation link privately so they can choose a password. Settings → API documents user CRUD under People. Settings → MCP lists the matching user tools and their required capabilities.',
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
    summary: 'Trace an assignment, inspect agent permissions, change the next run’s context, and investigate a result.',
    steps: [
      {
        id: 'workflow-definitions',
        route: '/workflow-definitions',
        pageLabel: 'Workflow Definitions',
        selectors: [target('workflow-definitions-main')],
        title: 'Why did this agent get the task?',
        description: 'Start with the task’s workflow type. Its Status Labels define the available stages, including terminal ones. Run Outcomes define the results an agent can report. Base installs include a starter definition. Use its fields, relationships, and metrics to describe the work you want to route and measure.',
      },
      {
        id: 'routing-automation',
        route: '/routing',
        pageLabel: 'Task Routing',
        selectors: [target('routing-tabs')],
        title: 'Trace the assignment on the graph',
        description: 'Filter by project, workflow type, and workflow. The graph marks disabled assignment rules. If a matching agent lacks launch approval, routing can try the next eligible agent. Automatic Transitions map outcomes to statuses. Gate Requirements can warn or block when evidence is missing. Workflow Events handle outside updates, and Agent Contract supplies instructions for the run.',
      },
      {
        id: 'model-routing',
        route: '/model-routing',
        pageLabel: 'Model Routing',
        selectors: [target('model-routing-main')],
        title: 'Check the model chosen for this run',
        description: 'Look up the task’s story points in Model Routing. Check the project or workflow-type defaults and any workflow override for the provider, model, reasoning effort, turn limit, or budget. On the task page, open the run to see which model it used when recorded.',
      },
      {
        id: 'recurring-tasks',
        route: '/tasks/recurring',
        pageLabel: 'Recurring Tasks',
        selectors: [target('recurring-tasks-main')],
        title: 'Apply the same rules to scheduled work',
        description: 'A recurring series creates tasks in a fixed workflow. Each new task follows the same assignment rules and launch checks as a task you create by hand. The series description template supplies the starting text for future tasks.',
      },
      {
        id: 'capabilities',
        route: '/capabilities',
        pageLabel: 'Capabilities',
        selectors: [target('capabilities-main')],
        title: 'What can this agent use?',
        description: 'Skills supply instructions, Tools expose actions, and MCP servers connect other systems. For a hosted server, register its URL under MCP Servers, assign it to the agent, and set its credential under Hosted server credentials on the agent page. Open the agent’s Capability map and use Preview tool access to inspect a permission change before saving.',
      },
      {
        id: 'teams',
        route: '/teams',
        pageLabel: 'Teams',
        selectors: [target('teams-main')],
        title: 'Trace permissions inherited from a team',
        description: 'Open a team’s Capability map to compare effective access across members. An agent may receive a skill directly or through several teams. Edit shared skills previews which members gain or lose it before you save. Claude Code and Codex deliver assigned skills through their native skill mechanisms.',
      },
      {
        id: 'settings-mcp',
        route: '/settings/mcp',
        pageLabel: 'MCP',
        selectors: [target('settings-mcp-main')],
        title: 'Give an outside assistant access to Agent HQ',
        description: 'Settings → MCP connects clients such as Claude or ChatGPT to Agent HQ. To create an agent with a project-scoped credential, check that the client is assigned to that project. In its agent’s Capability map, find Manage project agents and preview tool access before saving. Executable setup changes made with an agent key can require operator review in Approvals.',
      },
      {
        id: 'tenants',
        route: '/settings/tenants',
        pageLabel: 'Tenants',
        selectors: [target('settings-tenants-main')],
        title: 'Check which tenant you’re working in',
        description: 'A tenant isolates a team or client’s Agent HQ workspace. Check the active tenant when a client, agent, or project seems to be missing. This page lets you select or create a tenant.',
      },
      {
        id: 'publish-context',
        route: '/context',
        pageLabel: 'Context',
        selectors: [target('context-source-tabs')],
        title: 'What will change on the next run?',
        description: 'Select a project and agent. Stage an edit in Instructions & skills, Tools, Workflow & project, or Task. Review the staged changes in the footer. Publish all applies them together for future work. The Prompt tab keeps the original recorded prompt, so you can compare it with a later run.',
      },
      {
        id: 'workflow-environment',
        route: '/workflows',
        pageLabel: 'Workflows',
        selectors: [target('workflows-list')],
        title: 'Check what runs before the agent starts',
        description: 'Open a workflow to inspect its repository and environment preparation. Off skips setup. Automatic detects tooling in the folders you select. Custom runs the commands you specify. Approvals shows whether that workflow setup is approved for each routed agent.',
      },
      {
        id: 'dashboard-editing',
        route: '/',
        pageLabel: 'Dashboard',
        selectors: [target('dashboard-toolbar')],
        title: 'How do I investigate a result?',
        description: 'Select a dashboard and a Time range. Use Edit layout to add a task list that shows an outcome or task field. Choose Me in the task list’s Assignee filter to show the signed-in viewer’s tasks. Select a task to open its full page. You can also pin a saved metric or report, or start a new dashboard from the Operational overview.',
      },
      {
        id: 'metrics',
        route: '/metrics',
        pageLabel: 'Metrics',
        selectors: [target('metrics-tabs')],
        title: 'Follow the metric back to its evidence',
        description: 'Use Explorer for a question or Analyze for a saved metric. Inspect its attribution and the records behind the result. Select a task to open its page or a run to open its chat. Coverage shows where history is available. Save reusable definitions in the Metric library and group them in Reports.',
      },
      {
        id: 'settings',
        route: '/settings/notifications',
        pageLabel: 'Settings',
        selectors: [target('settings-tabs')],
        title: 'Find the settings behind a failure',
        description: 'If a run reports a signed-out runtime, check the CLI login on the execution host. For OpenClaw, check the gateway and provider connection. Settings also holds notifications, GitHub credentials, logs, and display preferences.',
      },
      {
        id: 'run-diagnostics',
        route: '/tasks',
        pageLabel: 'Tasks',
        selectors: [target('tasks-board')],
        title: 'Read the run that produced the result',
        description: 'On the task’s full page, expand a run for the agent, outcome, and failure reason. Recorded usage can distinguish fresh and cached input. The prompt estimate uses character count. For a timeout, check the agent’s two limits. The defaults are 60 minutes without an authenticated Agent HQ call for that run and 24 hours total.',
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
