/**
 * Real failure texts that mean "the runtime login is signed out". Shared by the TypeScript
 * detector's test and the SQL failure-reason test so the two matchers cannot drift apart.
 */
export const SIGN_IN_FAILURE_SAMPLES: readonly string[] = [
  // Launch check, Claude Code (every run from 2026-11-28 22:32Z on).
  'Runtime credential preparation failed for anthropic: The operator-managed Claude Code profile is not authenticated; run `claude auth login` for its effective CLAUDE_CONFIG_DIR.',
  // The run in which the token died (2026-11-28 22:30Z).
  'CLI exited 1: Failed to authenticate: OAuth session expired and could not be refreshed',
  'Claude Code CLI is not authenticated: OAuth token has expired',
  // Launch check, Codex.
  'Runtime credential preparation failed for openai-codex: Codex has no selected provider connection and its effective CODEX_HOME is not authenticated; run `codex login` for that home or select an openai-codex connection.',
  'Codex authentication failed: Not logged in; run codex login',
];

/** Failures that mention credentials or authority but are not a signed-out runtime login. */
export const NOT_SIGN_IN_FAILURE_SAMPLES: readonly string[] = [
  'Runtime credential preparation failed for anthropic: Version probe exceeded 5000ms.',
  'Executable assignment overrides must be published as a new revision.',
  'No active grant for this published executable revision.',
  'Provider limit reached: type=five_hour status=rejected overage=rejected reason=out_of_credits',
  'Agent HQ MCP server(s) failed preflight and the agent would have been unable to reach Agent HQ',
];
