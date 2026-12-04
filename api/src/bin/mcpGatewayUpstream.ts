/**
 * The MCP tool gateway's upstream: the real server it connects to on the agent's behalf.
 * Materialization writes it as JSON into AGENT_HQ_MCP_UPSTREAM (see runtimes/mcpMaterialization.ts).
 *
 *   stdio   {command, args, cwd?, env?, allowedTools}
 *   hosted  {transport: 'streamable-http' | 'sse', url, headers?, forwardRunIdentity?, allowedTools}
 *
 * allowedTools is the approved allowlist, or null for an unfiltered server.
 */
export type GatewayUpstream =
  | { kind: 'stdio'; command: string; args: string[]; cwd?: string; env: Record<string, string>; allowedTools: string[] | null }
  | { kind: 'hosted'; transport: 'streamable-http' | 'sse'; url: string; headers: Record<string, string>; forwardRunIdentity: boolean; allowedTools: string[] | null };

const invalid = () => new Error('Invalid Agent HQ MCP gateway configuration');
const isStringArray = (value: unknown): value is string[] => Array.isArray(value) && value.every((item) => typeof item === 'string');
function stringMap(value: unknown): Record<string, string> {
  if (value == null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) throw invalid();
  const entries = Object.entries(value as Record<string, unknown>);
  if (!entries.every(([, item]) => typeof item === 'string')) throw invalid();
  return Object.fromEntries(entries) as Record<string, string>;
}

/** Parse and validate the upstream. Errors never echo the configuration: it can hold credentials. */
export function parseGatewayUpstream(raw: string | undefined): GatewayUpstream {
  let config: Record<string, unknown>;
  try {
    config = JSON.parse(raw ?? '{}');
  } catch {
    throw invalid();
  }
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw invalid();
  const allowedTools = config.allowedTools === null || config.allowedTools === undefined ? null : config.allowedTools;
  if (allowedTools !== null && !isStringArray(allowedTools)) throw invalid();

  if (typeof config.url === 'string') {
    if (config.transport !== 'streamable-http' && config.transport !== 'sse') throw invalid();
    let url: URL;
    try {
      url = new URL(config.url);
    } catch {
      throw invalid();
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw invalid();
    if (url.username || url.password) throw invalid();
    return {
      kind: 'hosted',
      transport: config.transport,
      url: url.toString(),
      headers: stringMap(config.headers),
      forwardRunIdentity: config.forwardRunIdentity === true,
      allowedTools,
    };
  }

  if (typeof config.command !== 'string' || !isStringArray(config.args)) throw invalid();
  if (config.cwd !== undefined && config.cwd !== null && typeof config.cwd !== 'string') throw invalid();
  return {
    kind: 'stdio',
    command: config.command,
    args: config.args,
    ...(typeof config.cwd === 'string' ? { cwd: config.cwd } : {}),
    env: stringMap(config.env),
    allowedTools,
  };
}
