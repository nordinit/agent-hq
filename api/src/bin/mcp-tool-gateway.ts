#!/usr/bin/env node
import {agentRunHeaders,runIdentitySourceFromEnv} from '../lib/agentRunIdentity';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createToolGateway } from '../mcp/toolGateway';
import {sanitizedRuntimeProcessEnv} from '../runtimes/environment';
import { parseGatewayUpstream, type GatewayUpstream } from './mcpGatewayUpstream';

/** The transport to the real server: its command over stdio, or its URL over Streamable HTTP or SSE. */
function upstreamTransport(config: GatewayUpstream, identity: ReturnType<typeof runIdentitySourceFromEnv>): Transport {
  if (config.kind === 'stdio') {
    const env:NodeJS.ProcessEnv={...sanitizedRuntimeProcessEnv()};
    for(const key of ['AGENT_HQ_INSTANCE_ID','AGENT_HQ_DURABLE_RUN_ID','AGENT_HQ_RUN_IDENTITY_FILE'])if(process.env[key])env[key]=process.env[key];
    Object.assign(env,config.env);
    return new StdioClientTransport({ command: config.command, args: config.args, cwd: config.cwd, env:env as Record<string,string>, stderr: 'inherit' });
  }
  // Run identity is read per request: a chat run's identity file can change between turns.
  const send: typeof fetch = (input, init) => {
    const headers = new Headers(init?.headers);
    for (const [name, value] of Object.entries(config.headers)) headers.set(name, value);
    if (config.forwardRunIdentity) for (const [name, value] of Object.entries(agentRunHeaders(identity()))) headers.set(name, value);
    return fetch(input, { ...init, headers });
  };
  const url = new URL(config.url);
  return config.transport === 'sse'
    ? new SSEClientTransport(url, { fetch: send, eventSourceInit: { fetch: send } })
    : new StreamableHTTPClientTransport(url, { fetch: send });
}

async function main() {
  const config = parseGatewayUpstream(process.env.AGENT_HQ_MCP_UPSTREAM);
  const identity=runIdentitySourceFromEnv(process.env);
  const brokerIdentity=runIdentitySourceFromEnv({AGENT_HQ_INSTANCE_ID:process.env.AGENT_HQ_BROKER_INSTANCE_ID,
    AGENT_HQ_DURABLE_RUN_ID:process.env.AGENT_HQ_BROKER_RUN_ID,AGENT_HQ_RUN_IDENTITY_FILE:process.env.AGENT_HQ_BROKER_RUN_FILE});
  const authorize=async(phase:'launch'|'call'|'upstream_unavailable',toolName?:string)=>{
    const base=process.env.AGENT_HQ_INTERNAL_BASE_URL??'http://127.0.0.1:3501';
    const url=new URL(base);if(url.protocol!=='https:'&&!['localhost','127.0.0.1','[::1]'].includes(url.hostname))throw new Error('Invalid execution broker.');
    const response=await fetch(base.replace(/\/$/,'')+'/api/v1/execution/authorize',{method:'POST',headers:{authorization:'Bearer '+process.env.AGENT_HQ_EXECUTION_API_KEY,'content-type':'application/json',...agentRunHeaders(brokerIdentity() ?? identity())},body:JSON.stringify({resource_kind:'mcp_server',resource_id:Number(process.env.AGENT_HQ_EXECUTION_SERVER_ID),revision_id:process.env.AGENT_HQ_EXECUTION_REVISION_ID,phase,tool_name:toolName}),signal:AbortSignal.timeout(10000)});
    if(!response.ok)throw new Error('MCP execution grant was denied or revoked.');
  };
  await authorize('launch');
  const upstream = new Client({ name: 'agent-hq-tool-gateway', version: '1' });
  try {
    await upstream.connect(upstreamTransport(config, identity));
  } catch (error) {
    await authorize('upstream_unavailable').catch(()=>undefined);
    throw error;
  }
  const server = createToolGateway(upstream, config.allowedTools,toolName=>authorize('call',toolName));
  await server.connect(new StdioServerTransport());
  let closing = false;
  const close = async () => {
    if (closing) return;
    closing = true;
    try { await upstream.close(); } finally { process.exit(0); }
  };
  server.onclose = () => void close();
  // StdioServerTransport never reports stdin EOF, and the upstream child keeps
  // the event loop alive. Without this, a client that exits without signalling
  // leaves this gateway and its upstream server running forever.
  process.stdin.once('end', () => void close());
  process.stdin.once('close', () => void close());
  process.on('SIGTERM', () => void close());
  process.on('SIGINT', () => void close());
}

main().catch(() => {
  // Never print launch configuration or credentials.
  console.error('Agent HQ MCP tool gateway failed to start');
  process.exitCode = 1;
});
