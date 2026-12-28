import type { Db } from '../../db/adapter/types';
import { extractWorkingDirectoryFromRuntimeConfig, resolveDispatchPathContext } from '../../services/dispatch/prompt/workspaceContext';
import { ExecutionDenied, requirePublishedProfile } from '../execution/authority';

export interface QuestionWorkspace {
  workspace_path: string | null;
  runtime_config: unknown;
}

export const missingWorkspace = 'This agent needs a workspace or runtime working directory to answer questions.';

export function questionDirectory(agent: QuestionWorkspace) {
  // No worktree belongs to a question. Use the same precedence as ordinary agent runs.
  return resolveDispatchPathContext({
    runtimeConfigWorkingDirectory: extractWorkingDirectoryFromRuntimeConfig(agent.runtime_config),
    workspacePath: agent.workspace_path,
  }).activeRepoRoot;
}

// Only these messages may reach task readers. Raw launch errors can include
// credentials, private paths and provider details.
export class QuestionProfileError extends Error {
  readonly status = 403;
}

export async function requireQuestionProfile(db: Db, agentId: number, kind: 'agent_runtime' | 'workflow_setup', id: number) {
  try {
    await requirePublishedProfile(db, agentId, kind, id);
  } catch (error) {
    if (!(error instanceof ExecutionDenied)) throw error;
    const profile = kind === 'workflow_setup' ? 'this workflow' : 'its runtime';
    if (error.reason === 'not_approved')
      throw new QuestionProfileError('This agent has no active execution approval for ' + profile + '. Choose another agent or ask an operator to review the approval.');
    if (error.reason === 'changed_since_approval')
      throw new QuestionProfileError('The approved configuration for ' + profile + ' has changed. Ask an operator to review it.');
    if (error.reason === 'host_execute_missing')
      throw new QuestionProfileError('This agent lacks host execution permission. Choose another agent or ask an operator to review its permissions.');
    throw new QuestionProfileError('The execution check for ' + profile + ' failed. Ask an operator to review the configuration.');
  }
}
