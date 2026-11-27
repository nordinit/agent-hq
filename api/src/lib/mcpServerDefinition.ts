/**
 * How an MCP server is reached, as stored on mcp_servers: a local command (stdio) or a hosted URL
 * (Streamable HTTP or SSE). Shared by the REST routes and the Agent HQ MCP admin tools, so both
 * validate the same way.
 */
import { restoreMaskedEnvValues } from './secretMasking';

export const MCP_TRANSPORTS = ['stdio', 'streamable-http', 'sse'] as const;
export type McpTransport = typeof MCP_TRANSPORTS[number];

export interface McpLaunchTarget {
  transport: McpTransport;
  command: string | null;
  args: string;
  env: string;
  cwd: string | null;
  url: string | null;
  headers: string;
  forward_run_identity: 0 | 1;
}

export class McpDefinitionError extends Error {
  status = 400;
}

const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,128}$/;
/** Query parameters that look like credentials; those belong in headers, which are masked. */
const CREDENTIAL_PARAM = /(?:token|key|secret|password|passwd|auth|signature|sig|credential)/i;

function jsonText(value: unknown, fallback: string): string {
  if (typeof value === 'string') {
    try {
      return JSON.stringify(JSON.parse(value));
    } catch {
      return value.trim() ? value : fallback;
    }
  }
  if (value == null) return fallback;
  return JSON.stringify(value);
}

function record(value: unknown): Record<string, unknown> | null {
  if (typeof value === 'string') {
    try {
      return record(JSON.parse(value));
    } catch {
      return null;
    }
  }
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

/** Throws McpDefinitionError unless the URL is a credential-free http(s) URL. Returns it normalized. */
export function validateMcpServerUrl(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) throw new McpDefinitionError('url is required for a hosted MCP server');
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new McpDefinitionError('url must be an absolute http or https URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new McpDefinitionError('url must use http or https');
  if (url.username || url.password) throw new McpDefinitionError('url must not contain a username or password; send credentials as headers');
  for (const name of url.searchParams.keys()) {
    if (CREDENTIAL_PARAM.test(name)) throw new McpDefinitionError(`url must not carry a credential (query parameter "${name}"); send it as a header`);
  }
  return url.toString();
}

function validateHeaders(value: unknown): string {
  const headers = record(value);
  if (value != null && value !== '' && !headers) throw new McpDefinitionError('headers must be an object of header names to values');
  const entries = Object.entries(headers ?? {});
  if (entries.length > 32) throw new McpDefinitionError('at most 32 headers');
  for (const [name, item] of entries) {
    if (!HEADER_NAME.test(name)) throw new McpDefinitionError(`invalid header name: ${name.slice(0, 64)}`);
    if (typeof item !== 'string' || /[\r\n\0]/.test(item) || item.length > 8192) {
      throw new McpDefinitionError(`header ${name} needs a single-line string value up to 8192 characters`);
    }
  }
  return JSON.stringify(Object.fromEntries(entries));
}

/**
 * The launch target for a create (existing undefined) or an update (fields not in the body keep
 * their stored value). Switching transport clears the other kind's fields.
 */
export function resolveMcpLaunchTarget(body: Record<string, unknown>, existing?: Record<string, unknown>): McpLaunchTarget {
  const transport = (body.transport ?? existing?.transport ?? 'stdio') as string;
  if (!(MCP_TRANSPORTS as readonly string[]).includes(transport)) {
    throw new McpDefinitionError(`transport must be one of ${MCP_TRANSPORTS.join(', ')}`);
  }
  const sameKind = existing != null && ((existing.transport === 'stdio') === (transport === 'stdio'));
  const kept = (field: string) => (sameKind ? existing![field] : undefined);

  if (transport === 'stdio') {
    const command = typeof body.command === 'string' ? body.command.trim() : typeof kept('command') === 'string' ? String(kept('command')) : '';
    if (!command) throw new McpDefinitionError('command is required for a stdio MCP server');
    const env = body.env !== undefined ? restoreMaskedEnvValues(body.env, kept('env')) : kept('env');
    const cwd = body.cwd !== undefined ? body.cwd : kept('cwd');
    return {
      transport,
      command,
      args: body.args !== undefined ? jsonText(body.args, '[]') : jsonText(kept('args'), '[]'),
      env: jsonText(env, '{}'),
      cwd: typeof cwd === 'string' && cwd.trim() ? cwd.trim() : null,
      url: null,
      headers: '{}',
      forward_run_identity: 0,
    };
  }

  const url = validateMcpServerUrl(body.url !== undefined ? body.url : kept('url'));
  const headers = body.headers !== undefined ? restoreMaskedEnvValues(body.headers, kept('headers')) : kept('headers');
  const forward = body.forward_run_identity !== undefined ? body.forward_run_identity : kept('forward_run_identity');
  return {
    transport: transport as McpTransport,
    command: null,
    args: '[]',
    env: '{}',
    cwd: null,
    url,
    headers: validateHeaders(headers),
    forward_run_identity: forward === true || forward === 1 || forward === '1' ? 1 : 0,
  };
}
