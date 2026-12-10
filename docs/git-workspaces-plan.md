# Versioned agent workspaces (plan)

Status: proposed 2026-12-10. Nothing here is built yet.

Every agent has a workspace folder (`~/.agent-hq/workspaces/<agent>`). Agents keep notes, memory,
downloaded files and scratch work there. Today none of these folders is a Git repository, so
nothing records what a run changed and nothing can be undone. Only workflows with a code repo
give a task its own Git checkout (`task-<id>/` inside the workspace).

This plan makes every Agent HQ-managed workspace a Git repository and has **Agent HQ itself**
commit after each run. The agent does not commit and does not need to know.

## What it gives

- **History and undo** for workspace files: any file can be restored to how it was before a run.
- **"What did this run change"**: each run gets one commit and a diff on its run page.
- **Clean attribution**: changes made between runs (by a person or a script) get their own commit,
  so a run's commit holds only that run's changes.
- Codex's Git check passes naturally. The automatic skip for agent workspaces (caa03775) stays as
  a fallback for folders that are not yet initialized.

## What it does not do

- It does not touch task checkouts (`task-<id>/`). Those are their own repositories, with their
  own branches, and stay that way.
- It never pushes anywhere. History is local to the host.
- It is not a backup. A deleted workspace loses its history with it.

## Design

### 1. Initialize

- New agents: `ensureWorkspaceScaffold` (`api/src/routes/agents.ts`) runs `git init -b main` after
  it writes the starter docs, then makes a first commit, "Workspace created".
- Existing agents: an idempotent backfill (`agent-hq workspaces init-git`, also run at API start
  behind the setting) initializes each workspace and makes a first commit, "Workspace history
  starts". 24 workspaces exist on the mac mini today.
- Skip, and record why, when the folder is already inside another repository (an operator pointed
  `workspace_path` at a repo), is not a local folder (`EmptyWorkspaceProvider`, remote agents), or
  is outside the allowed workspace roots.

### 2. Keep secrets and bulk out, where agents cannot undo it

Exclusions go in `.git/info/exclude`, not `.gitignore`. An agent can edit `.gitignore`, and
Agent HQ rewrites the managed block in `info/exclude` before every commit.

| Excluded | Why |
| --- | --- |
| `.atlas-gh-token`, `.atlas-gh-identity.env` | GitHub token files that Agent HQ writes into every workspace (`lib/githubIdentity.ts`) |
| `.env`, `.env.*`, `*.env`, `*.pem`, `*.key`, `id_*` | likely credentials |
| `.agent-hq-run-context.json`, `.agent-hq/`, `.agents/` | rewritten by Agent HQ every run (run context, skill sources, materialized skills) |
| `task-*/`, `agent-hq-task-*/` | task checkouts, which are their own repositories (Kepler 1.9 GB, Rook 988 MB, Selene 912 MB) |
| `node_modules/`, `.venv/`, `vendor/`, `__pycache__/` | dependencies |
| any single file over 10 MB | added to the exclude list by path when found, with a note on the run |

Before committing, the staged diff is scanned for token shapes (`crm_agent_`, `ghp_`, `github_pat_`,
`sk-`, `xox`, PEM headers). A matching file is unstaged, excluded by path, and the run gets a
warning. A credential must never enter history, because removing it means rewriting history.

### 3. Commit around each run

- **Before a run starts:** if the workspace has uncommitted changes, commit them as "Changes
  outside a run" (author "Agent HQ"). The run's own commit then contains only its changes.
- **After a run ends:** commit from the run-end path, after the terminal state is saved
  (`applyRuntimeEndToJobInstance`, `domains/runs/runtimeEnd.ts`) and outside its transaction:
  - message: `<agent> · task #<id> · run #<id> · <outcome or end state>`
  - trailers: `Agent-HQ-Task`, `Agent-HQ-Run`, `Agent-HQ-Agent`, `Agent-HQ-Outcome`
  - author `<Agent name> (Agent HQ) <agent-<id>@agent-hq.local>`, set per commit, never from the
    repository config
  - no commit if nothing changed
- **Never fail a run over Git.** The commit step has a 30 s limit. Any error is logged and stored
  on the run as `workspace_commit_error`.
- **Overlapping runs.** Task dispatch already runs one task per agent at a time (a busy agent falls
  through to the next routed agent), but chat runs can overlap a task run. A per-workspace lock
  serializes commits, and a commit made while another run was active in the same workspace says
  so in a trailer.

### 4. Run Git safely

Agent HQ runs Git as the API user on folders that agents write to. Every Git call therefore uses:

- `-c core.hooksPath=/dev/null`, so hooks an agent wrote never run
- `-c core.fsmonitor=false`, because fsmonitor executes a configured command
- `GIT_CONFIG_NOSYSTEM=1` and an empty `HOME`, so no user or system config applies
- explicit author and committer, with `commit.gpgsign=false`

### 5. Fix the checks that a parent repository would fool

Once the workspace is a repository, `git rev-parse --is-inside-work-tree` returns true inside any
subfolder, including a `task-<id>/` folder whose checkout failed. Three places rely on it, and
each must compare `--show-toplevel` with the folder itself. **This must ship before any workspace
is initialized.**

- `services/repoWorkspaceManager.ts:125` and `:217`: would "reuse" a broken task folder as a
  worktree, so the task would run against, and commit into, the workspace repository.
- `lib/githubIdentity.ts:80`: would write the agent's GitHub identity into the workspace
  repository's config.

`services/workspaceSafety.ts` already compares `--show-toplevel` and needs no change.

### 6. Record and show

- Migration 72: `job_instances.workspace_commit` (text, nullable) and
  `job_instances.workspace_commit_error` (text, nullable).
- API: `GET /instances/:id/workspace-changes` (files changed and a size-capped patch) and
  `GET /agents/:id/workspace/history?limit=` (commits with their task and run).
- UI: a "Workspace changes" panel on the run page, and a "Workspace history" list on the agent
  page with "Restore this file". A restore is a new commit, never a rewrite.

### 7. Setting and rollout

One tenant setting, `workspaces.git_history`: on by default for new installs. On the mac mini it
is turned on after the backfill has been checked on two agents.

## Work and effort

| Step | Contents | Effort |
| --- | --- | --- |
| 1 | Git helper (safe flags, lock, exclude block, secret scan), the three parent-repo fixes, unit tests on temporary folders | ~0.5 day |
| 2 | Initialize on create plus backfill command, commit before and after runs, migration 72, setting, dispatcher tests | ~1 day |
| 3 | API endpoints and run-page panel | ~1 day |
| 4 | Agent-page history and file restore | ~0.5 day |

Steps 1 and 2 give history and undo on the host. Steps 3 and 4 put it in the UI.

## Impact

- **Lead gen:** low. James and Miles have 56 KB workspaces each. Their real work lives in the CRM
  and in Agent HQ, which already keep history.
- **Dev agents:** low to medium. Their code is already in task checkouts. This adds history for
  their notes and the files around the checkouts.
- **Debugging and trust:** medium. "What did this run touch" becomes one click, and a bad run's
  workspace edits can be undone.
- **Open-source launch:** a clear feature: "every run's file changes are versioned and reversible".

## Open questions

1. Should the agent itself see its workspace history (for example, an `agent_hq_workspace_history`
   MCP tool), or should it stay operator-only?
2. How long should history be kept? Git compacts it on its own. A cap (for example 90 days, or
   1 GB per workspace) can come later if a workspace grows.
3. Should chat runs commit, or only task runs?
