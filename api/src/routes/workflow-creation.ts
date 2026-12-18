import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { getDb } from '../db/client';
import { createPlanningWorkflow, validateDefinition } from '../domains/workflow-creation';
import { resolveTenantIdFromRequest } from '../lib/tenantContext';

const router = Router();
const approval = z.object({ definition: z.unknown(), idempotency_key: z.string().trim().min(1).max(120), fingerprint: z.string().regex(/^[0-9a-f]{64}$/) }).strict();

function operatorAction(action: (req: Request, tenant: number, res: Response) => Promise<Response>) {
  return async (req: Request, res: Response) => {
    if (req.mcpIdentity || (req.apiCredential !== 'operator' && !req.tenantOperatorAuthorized)) {
      return res.status(403).json({ error: 'Workflow review requires a human operator.' });
    }
    try {
      return await action(req, await resolveTenantIdFromRequest(getDb(), req), res);
    } catch (error) {
      const status = (error as { status?: number }).status;
      if (error instanceof Error && status && status >= 400 && status < 500) {
        return res.status(status).json({ error: error.message });
      }
      console.error('[workflow-creation] request failed', error);
      return res.status(500).json({ error: 'Could not process this definition.' });
    }
  };
}

router.post('/workflow-definitions/validate', operatorAction(async (req, tenant, res) => {
  return res.json(await validateDefinition(getDb(), tenant, req.body));
}));

router.post('/workflows/planning', operatorAction(async (req, tenant, res) => {
  const parsed = approval.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'Preview the definition before creating it.' });
  const actor = req.person ? 'user:' + req.person.id : 'operator';
  return res.status(201).json(await createPlanningWorkflow(getDb(), tenant, parsed.data, actor));
}));

export default router;
