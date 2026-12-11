import { CLAUDE_EFFORT_LEVELS } from './claudeCode/types';
import { normalizeCodexReasoningEffort } from './codex/args';

/** Reads a setting from runtime_config, which arrives as an object or as the stored JSON text. */
function configString(runtimeConfig: unknown, key: string): string | null {
  let config = runtimeConfig;
  if (typeof config === 'string') {
    try {
      config = JSON.parse(config);
    } catch {
      return null;
    }
  }
  if (!config || typeof config !== 'object' || Array.isArray(config)) return null;
  const value = (config as Record<string, unknown>)[key];
  return typeof value === 'string' && value.trim() ? value.trim().toLowerCase() : null;
}

/**
 * The thinking level a run gets, as each runtime decides it: a model-routing rule's level where the
 * runtime takes one, otherwise the agent's own runtime setting. Recorded on the run so the level shown
 * is the one the runtime was given, whichever of the two set it. Null means the runtime's own default.
 *
 * - Codex: the rule's level when Codex accepts it, else `runtime_config.reasoningEffort`.
 * - Claude Code: only `runtime_config.effort`; it does not take a rule's level.
 * - Other runtimes: the rule's level, as before.
 */
export function resolveEffectiveThinkingLevel(
  runtimeType: string | null | undefined,
  ruleThinkingLevel: string | null | undefined,
  runtimeConfig: unknown,
): string | null {
  const ruleLevel = ruleThinkingLevel?.trim() || null;
  switch (runtimeType) {
    case 'codex':
      return normalizeCodexReasoningEffort(ruleLevel)
        ?? normalizeCodexReasoningEffort(configString(runtimeConfig, 'reasoningEffort'));
    case 'claude-code': {
      const effort = configString(runtimeConfig, 'effort');
      return effort && (CLAUDE_EFFORT_LEVELS as readonly string[]).includes(effort) ? effort : null;
    }
    default:
      return ruleLevel;
  }
}
