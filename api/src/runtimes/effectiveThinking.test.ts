import { resolveEffectiveThinkingLevel } from './effectiveThinking';

describe('resolveEffectiveThinkingLevel', () => {
  it('gives Codex the rule level, or else the agent reasoning effort', () => {
    expect(resolveEffectiveThinkingLevel('codex', 'low', { reasoningEffort: 'high' })).toBe('low');
    expect(resolveEffectiveThinkingLevel('codex', null, { reasoningEffort: 'high' })).toBe('high');
    // Codex has no `adaptive` or `off`: it falls back to the agent's setting, as its command line does.
    expect(resolveEffectiveThinkingLevel('codex', 'adaptive', { reasoningEffort: 'medium' })).toBe('medium');
    expect(resolveEffectiveThinkingLevel('codex', null, '{"reasoningEffort":"xhigh"}')).toBe('xhigh');
    expect(resolveEffectiveThinkingLevel('codex', null, {})).toBeNull();
    expect(resolveEffectiveThinkingLevel('codex', null, { reasoningEffort: 'turbo' })).toBeNull();
  });

  it('gives Claude Code only the agent effort, which is all its command line takes', () => {
    expect(resolveEffectiveThinkingLevel('claude-code', null, { effort: 'high' })).toBe('high');
    expect(resolveEffectiveThinkingLevel('claude-code', 'low', { effort: 'max' })).toBe('max');
    expect(resolveEffectiveThinkingLevel('claude-code', 'low', {})).toBeNull();
    expect(resolveEffectiveThinkingLevel('claude-code', null, '{"effort":"Medium"}')).toBe('medium');
    expect(resolveEffectiveThinkingLevel('claude-code', null, 'not json')).toBeNull();
  });

  it('keeps the rule level for other runtimes', () => {
    expect(resolveEffectiveThinkingLevel('openclaw', 'adaptive', { effort: 'high' })).toBe('adaptive');
    expect(resolveEffectiveThinkingLevel('openclaw', null, { reasoningEffort: 'high' })).toBeNull();
    expect(resolveEffectiveThinkingLevel(null, ' high ', null)).toBe('high');
  });
});
