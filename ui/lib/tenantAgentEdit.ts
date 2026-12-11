// What a named (tenant) operator may change on an agent. Mirrors tenantEditableAgentFields and
// tenantEditableRuntimeConfigKeys in api/src/domains/people/tenantOperator.ts, which enforces it:
// the API refuses any other field, and any runtime_config change outside these keys. Everything
// else decides what runs on the host and belongs to the installation operator (the token sign-in).
export const TENANT_EDITABLE_AGENT_FIELDS = [
  'name', 'role', 'enabled', 'status', 'project_id', 'model', 'job_instructions', 'skill_names',
  'preferred_provider', 'provider_connection_id', 'hooks_url',
  'timeout_seconds', 'startup_grace_seconds', 'heartbeat_stale_seconds', 'runtime_config',
] as const;

export const TENANT_EDITABLE_RUNTIME_CONFIG_KEYS = [
  'model', 'effort', 'reasoningEffort', 'maxTurns', 'maxBudgetUsd', 'fastMode', 'systemPromptSuffix',
] as const;

function configObject(value: unknown): Record<string, unknown> {
  let parsed = value;
  if (typeof value === 'string') {
    try { parsed = JSON.parse(value); } catch { return {}; }
  }
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? { ...(parsed as Record<string, unknown>) } : {};
}

function stable(value: unknown): string {
  if (value === undefined || value === null || value === '') return 'null';
  if (Array.isArray(value)) return '[' + value.map(stable).join(',') + ']';
  if (typeof value === 'object') {
    return '{' + Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
      .map(([key, item]) => JSON.stringify(key) + ':' + stable(item)).join(',') + '}';
  }
  return JSON.stringify(value);
}

/**
 * Narrows a full edit-form payload to what a named operator may send, and to what they changed:
 * `opened` is the same form's payload as it opened. Unchanged fields stay out, so the form's
 * defaults never overwrite a stored value (and never hold the agent for approval). runtime_config
 * keeps every stored key and takes only the changed tenant-editable keys, so the host-level keys
 * reach the API exactly as stored; an emptied field removes its key.
 */
export function tenantOperatorAgentPayload(
  full: Record<string, unknown>,
  opened: Record<string, unknown>,
  storedRuntimeConfig: unknown,
): Record<string, unknown> {
  const fields: readonly string[] = TENANT_EDITABLE_AGENT_FIELDS;
  const payload = Object.fromEntries(Object.entries(full).filter(([key, value]) =>
    fields.includes(key) && key !== 'runtime_config' && stable(value) !== stable(opened[key])));
  const formConfig = configObject(full.runtime_config), openedConfig = configObject(opened.runtime_config);
  const changed = TENANT_EDITABLE_RUNTIME_CONFIG_KEYS.filter(key => stable(formConfig[key]) !== stable(openedConfig[key]));
  if (changed.length > 0) {
    const config = configObject(storedRuntimeConfig);
    for (const key of changed) {
      const value = formConfig[key];
      if (value === undefined || value === null || value === '') delete config[key];
      else config[key] = value;
    }
    payload.runtime_config = config;
  }
  return payload;
}
