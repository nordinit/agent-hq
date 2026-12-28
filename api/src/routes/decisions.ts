import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import type { Db } from '../db/adapter/types';
import { getDb } from '../db/client';
import { getMcpIdentityFromRequest, isTrustedMcpIdentity, resolveEffectiveAgentMcpPermissionState } from '../lib/mcpApiAuth';
import { fail } from '../domains/people/accounts';
import { requireNumericId } from '../lib/routeParams';
import { OPERATOR_ACTOR } from '../lib/operatorActor';
import { access, positive } from './people';
import {
  filtersSchema, listDecisions, previewContext, replySchema, requestDecision, requestSchema, resolveDecision, type Viewer,
} from '../domains/decisions/model';

const router = Router();
router.param('id', requireNumericId);
router.param('taskId', requireNumericId);

async function viewer(db: Db, req: Request, allowAgent: boolean): Promise<Viewer> {
  const agent = getMcpIdentityFromRequest(req);
  if (agent) {
    if (!allowAgent) fail(403, 'A human or operator account is required');
    const { enabledCapabilities: grants } = await resolveEffectiveAgentMcpPermissionState(db, agent);
    return {
      actor: 'agent:' + agent.agentId,
      tenantId: agent.tenantId,
      owner: false,
      grants: [],
      agent: {
        trusted: isTrustedMcpIdentity(agent), projectId: req.assignedRequestProjectId ?? null,
        delegate: grants.has('tasks.delegate_requests'),
      },
    };
  }
  if (!req.person && req.apiCredential !== 'operator') fail(403, 'Sign in to view decisions');
  const { tenantId, owner, grants, person } = await access(db, req, req.method === 'POST');
  return {
    tenantId, owner, grants, personId: person?.id,
    actor: person ? 'user:' + person.id : OPERATOR_ACTOR,
  };
}

function route(handle: (req: Request, res: Response) => Promise<void>) {
  return async (req: Request, res: Response) => {
    res.set('Cache-Control', 'private, no-store');
    try {
      await handle(req, res);
    } catch (error) {
      if (error instanceof z.ZodError) {
        res.status(400).json({ error: 'Check the decision fields and try again.' });
        return;
      }
      const status = Number((error as { status?: number }).status) || 500;
      if (status >= 500) console.error('[decisions]', error);
      res.status(status).json({ error: status >= 500 ? 'Unable to process this decision' : (error as Error).message });
    }
  };
}

router.get('/', route(async (req, res) => {
  const db = getDb();
  res.json(await listDecisions(db, await viewer(db, req, false), filtersSchema.parse(req.query)));
}));

router.get('/task/:taskId', route(async (req, res) => {
  const db = getDb();
  res.json(await listDecisions(db, await viewer(db, req, true), filtersSchema.parse(req.query), positive(req.params.taskId)));
}));

router.post('/task/:taskId/context-preview', route(async (req, res) => {
  const db = getDb();
  res.json(await previewContext(db, await viewer(db, req, false), positive(req.params.taskId), req.body));
}));

router.post('/task/:taskId', route(async (req, res) => {
  if (['work', 'approval', 'handoff'].includes(req.body?.kind)) {
    fail(400, 'Only questions can be created here. Create a task for new work or use a workflow review step for sign-off.');
  }
  const input = requestSchema.parse(req.body);
  const taskId = positive(req.params.taskId);
  const result = await getDb().withTransaction(async db => requestDecision(db, await viewer(db, req, true), taskId, input));
  res.status(result.created ? 201 : 200).json(result.decision);
}));

router.post('/:id/resolve', route(async (req, res) => {
  const input = replySchema.parse(req.body);
  const id = positive(req.params.id);
  res.json(await getDb().withTransaction(async db => resolveDecision(db, await viewer(db, req, false), id, input)));
}));

export default router;
