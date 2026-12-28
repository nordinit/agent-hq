import type { RuntimeEndEvent, RuntimeEndEventType, RuntimeEventCallbacks } from './runtimeEvents';
import { type Db } from "../db/adapter/types";
import type { RuntimeBoundaryV1 } from './runtimeBoundary';
import type { RuntimeFailureCode } from './runtimeFailure';

export type { RuntimeEndEvent, RuntimeEndEventType, RuntimeEventCallbacks } from './runtimeEvents';

export interface DispatchParams extends RuntimeEventCallbacks {
  /** Dedicated question run, with no task ownership or chat session reuse. */
  requestId?: number;
  /** Explicit escape for boundaryless local diagnostics; durable fields must be absent. */
  dispatchMode?: 'ad-hoc' | null;
  message: string;
  agentSlug: string;
  sessionKey: string;
  timeoutSeconds: number;
  name: string;
  model?: string | null;
  /** Auth/provider slug used to resolve runtime-specific credentials. */
  preferredProvider?: string | null;
  /** Runtime-owned provider connection selected for this agent. */
  providerConnectionId?: number | null;
  thinking?: string | null;
  /** Latency-vs-depth override. Null/undefined leaves the runtime default unchanged. */
  fastMode?: boolean | null;
  /**
   * Instance ID — required for runtimes that emit terminal runtime events.
   * Terminal runtimes must use this to persist job_instances runtime-end state
   * before or during run-end handling; dispatcher callbacks are observability
   * hooks and must not be the only path that moves a run out of running.
   */
  instanceId?: number;
  /** Durable Agent HQ run ID, stable across database restores and identity reuse. */
  durableRunId?: string | null;
  /**
   * Continue this runtime session rather than opening a new one.
   *
   * Set only by the chat send path, where consecutive turns are one conversation
   * and each turn is otherwise a cold process that has never seen the last. Task
   * dispatches leave it unset and always get a fresh session. The runtime decides
   * whether the id is still resumable and silently starts fresh when it is not.
   */
  resumeSessionId?: string | null;
  /** Task ID — forwarded to runtimes that expose it to agents via env vars. */
  taskId?: number | null;
  /**
   * Database handle — required for runtimes that write run state directly.
   * Runtimes that know a process/session has ended must persist
   * runtime_ended_at, runtime_end_success/source/error, completed_at, and the
   * derived terminal instance status when instanceId and db are available.
   */
  db?: Db;
  /** Repo source mode used for this run, when dispatch prepared a repo-backed workspace. */
  repoAccessMode?: 'worktree' | 'clone' | null;
  /** Truthful descriptor of the repo source used for this run, e.g. worktree:/repo or clone:https://... */
  repoSource?: string | null;
  /** Effective repo-backed workspace path used for this run. */
  repoWorkspacePath?: string | null;
  /** Effective branch prepared for this run. */
  repoBranch?: string | null;
  /** Runtime-specific config override assembled by dispatcher. */
  runtimeConfig?: unknown;
  /**
   * Credentials resolved at dispatch, for this run only.
   *
   * Deliberately separate from runtimeConfig: these values are layered straight
   * into the spawned process environment and are never stored on the agent
   * record, hashed into the boundary revision, or shown in an operator view.
   * Only their key names reach durable state, via the launch spec's envKeys.
   *
   * Runtimes that dispatch to an already-running process rather than spawning
   * one — OpenClaw over the gateway websocket — cannot deliver these at all.
   */
  secretEnv?: Record<string, string> | null;
  /** Versioned, secret-free driver boundary persisted for recovery/resume. */
  runtimeBoundary?: RuntimeBoundaryV1 | null;
  /**
   * Parent workspace container root for this agent (normally agents.workspace_path).
   * This remains the broader allowed container boundary when the active repo is a
   * task worktree nested under a larger workspace.
   * Never treat this value as the repo cwd when activeRepoRoot is present.
   */
  workspaceRoot?: string | null;
  /**
   * Authoritative active repo root for this dispatched run.
   * When a task worktree exists, this must point at the worktree repo root so the
   * runtime cwd, prompt context, metadata, and any repo-file assumptions all agree
   * on the same path.
   */
  activeRepoRoot?: string | null;
  /**
   * Optional dispatch metadata describing how the active repo root and workspace
   * boundary were resolved. This is for observability only and must not be used
   * to override activeRepoRoot/workspaceRoot semantics.
   */
  pathMetadata?: {
    pathMode?: 'worktree' | 'runtime-config' | 'workspace';
    repoRootSource?: 'worktree' | 'runtime-config' | 'workspace' | 'none';
    workspaceRootSource?: 'workspace' | 'active-repo-root' | 'none';
    worktreeRoot?: string | null;
    runtimeConfigWorkingDirectory?: string | null;
  } | null;
  /**
   * OpenClaw MCP readiness contract produced by dispatch-time materialization.
   * OpenClawRuntime uses this to verify assigned MCP tools have reached the
   * session-effective catalog before it sends the first agent turn.
   */
  openClawMcpReadiness?: {
    serverNames: string[];
    requiredToolNames: string[];
    requiredToolsByServerName?: Record<string, string[]>;
    materializedCount: number;
    bundlePath?: string | null;
    bundleRevision?: string;
    agentId?: number;
    configPath?: string;
    workingDirectory?: string | null;
  } | null;
  /**
   * Legacy container hook metadata.
   * OpenClawRuntime ignores hook transport and dispatches via the runtime WS path.
   * Kept here for compatibility with existing dispatcher/job records.
   */
  hooksUrl?: string | null;
  /** Legacy per-agent hook auth header; retained for compatibility only. */
  hooksAuthHeader?: string | null;
}

export interface PrepareAuthProfilesParams {
  agentSlug: string;
  /** Trusted database ownership used to isolate managed local runtime homes. */
  agentId?: number | null;
  /** Trusted database ownership used to isolate managed local runtime homes. */
  tenantId?: number | null;
  preferredProvider?: string | null;
  providerConnectionId?: number | null;
  runtimeConfig?: unknown;
}

export interface RuntimeAuthProfileSyncResult {
  ok: boolean;
  status: 'synced' | 'skipped' | 'failed';
  providersSynced: string[];
  runtimeAuthProvidersSynced: string[];
  openclawAuthProvidersSynced: string[];
  runtimeAuthPath?: string | null;
  openclawAuthPath?: string | null;
  refreshed?: boolean;
  source?: string | null;
  error?: string;
  /**
   * Why preparation failed, when the runtime can name the cause (runtimeFailure.ts). A profile
   * that is signed out must report `sign_in_required`: the dispatcher and the run record branch
   * on this, not on the wording of `error`.
   */
  failureCode?: RuntimeFailureCode;
  details?: Record<string, unknown>;
}

export function skippedRuntimeAuthProfileSync(reason: string): RuntimeAuthProfileSyncResult {
  return {
    ok: true,
    status: 'skipped',
    providersSynced: [],
    runtimeAuthProvidersSynced: [],
    openclawAuthProvidersSynced: [],
    details: { reason },
  };
}

export interface RuntimeAbortTarget {
  runtimeType: string;
  runId: string;
  sessionKey: string;
  /** Trusted provider endpoint captured at dispatch, when it differs from the default. */
  endpoint?: string;
}

export interface RuntimeAbortContext {
  /** Compatibility routing for runs created before durable abort targets existed. */
  agentSessionKey?: string | null;
  agentRuntimeSlug?: string | null;
  target?: RuntimeAbortTarget | null;
}

export type RuntimeAbortStatus = 'signalled' | 'already_gone' | 'not_found' | 'timed_out' | 'failed';

export interface RuntimeAbortResult {
  attempted: boolean;
  ok: boolean;
  status: RuntimeAbortStatus;
  /** True only when the runtime could identify the target and accept/prove the stop. */
  confirmed: boolean;
  error?: string;
}

export interface AgentRuntime {
  /** Native runtimes must persist a typed usage report for every observed termination.
   * External runtimes receive usage through their provider callbacks. */
  readonly tokenUsageReporting: 'native' | 'external' | 'unavailable';

  /**
   * prepareAuthProfiles — materialize provider credentials into the files the
   * concrete runtime reads before first dispatch.
   *
   * On failure, set `failureCode` when the cause is known. The dispatcher records it on the run
   * and raises a RuntimeLaunchError that carries it.
   */
  prepareAuthProfiles(params: PrepareAuthProfilesParams): Promise<RuntimeAuthProfileSyncResult>;

  /**
   * dispatch — fire an isolated agent run and return a handle that can be
   * used to abort the run if needed.
   *
   * If the runtime can observe its own terminal process/session event, it is
   * responsible for applying that terminal state to job_instances. The
   * optional onRuntimeEnd callback is not a substitute for persistence.
   *
   * An unsuccessful end event names its cause in `failureCode` when the runtime knows it. A
   * failure before the run starts may be thrown as a RuntimeLaunchError carrying the same code.
   */
  dispatch(params: DispatchParams): Promise<{ runId: string }>;

  /**
   * abort — request cancellation of a running agent turn.
   * Confirm only an exact-target cancellation acknowledgement or evidence that
   * that target has ended. A successful transport or missing handle is not proof.
   */
  abort(runId: string, sessionKey: string, context?: RuntimeAbortContext): Promise<RuntimeAbortResult | void>;
}
