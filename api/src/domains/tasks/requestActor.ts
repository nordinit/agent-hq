import type { Request } from 'express';
import { getMcpIdentityFromRequest } from '../../lib/mcpApiAuth';
import { HUMAN_ACTORS } from '../../lib/taskRelease';
import { OPERATOR_ACTOR } from '../../lib/operatorActor';

export interface ResolvedTaskRequestActor {
  changedBy: string;
  authorityBy: string;
  source: 'mcp' | 'request';
  isManualOverride: boolean;
}

/** A comment can only be signed by the authenticated caller. Reserve human IDs even
 * when an agent happens to have an alias such as "operator". */
export function resolveTaskNoteAuthor(req: Request): string | null {
  if (req.person) return `user:${req.person.id}`;
  const agent = getMcpIdentityFromRequest(req);
  if (agent) {
    return /^(operator|user:\d+)$/i.test(agent.auditActor) ? `agent:${agent.agentId}` : agent.auditActor;
  }
  return req.apiCredential === 'operator' ? OPERATOR_ACTOR : null;
}

function normalizeAuthority(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  const lowered = trimmed.toLowerCase();
  if (lowered === 'operator' || lowered === 'manual' || lowered === 'atlas') return OPERATOR_ACTOR;
  if (lowered === 'user' || lowered === 'human') return 'user';
  return trimmed;
}

function isExplicitManualOverrideAuthority(value: string | undefined): boolean {
  const normalized = normalizeAuthority(value);
  if (!normalized) return false;
  if (normalized === OPERATOR_ACTOR) return true;
  if (HUMAN_ACTORS.has(normalized)) return true;
  return false;
}

export function resolveRequestActor(
  req: Request,
  fallbackChangedBy: string,
  fallbackAuthorityBy?: string,
): ResolvedTaskRequestActor {
  if (req.person) return { changedBy: 'user:' + req.person.id, authorityBy: 'user', source: 'request', isManualOverride: !!req.person.tenant_operator };
  const mcpIdentity = getMcpIdentityFromRequest(req);
  if (mcpIdentity) {
    return {
      changedBy: mcpIdentity.auditActor,
      authorityBy: mcpIdentity.authorityActor,
      source: 'mcp',
      isManualOverride: true,
    };
  }

  const authorityBy = normalizeAuthority(fallbackAuthorityBy) ?? fallbackChangedBy;
  return {
    changedBy: fallbackChangedBy,
    authorityBy,
    source: 'request',
    isManualOverride: isExplicitManualOverrideAuthority(authorityBy),
  };
}
