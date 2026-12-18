import { z } from 'zod';
import type { McpDomainContext } from '../registrar';

export function registerCollaborationTools({ api, registerTool, wrap }: McpDomainContext) {
  const id = z.number().int().positive();
  registerTool(
    ['agent_hq_request_decision'],
    'Ask a human a question, request approval, or hand off a task. Visible to task readers. This records a request only. Use a stable request_key to retry. Follow workflow rules for waiting or resuming.',
    {
      task_id: id,
      kind: z.enum(['question', 'approval', 'handoff']),
      prompt: z.string().trim().min(1).max(2000),
      recipient_id: id.optional(),
      request_key: z.string().trim().min(1).max(120).optional(),
    },
    ({ task_id, ...request }) => wrap(() => api.requestDecision(task_id, request))(),
    { domain: 'tasks', rest_paths: ['/api/v1/decisions/task/:taskId'] },
  );
  registerTool(
    ['agent_hq_list_task_decisions'],
    'Read human decision requests and responses for one task. A response does not replace a required workflow outcome or evidence.',
    {
      task_id: id,
      status: z.enum(['pending', 'resolved']).optional(),
      limit: z.number().int().min(1).max(100).optional(),
      offset: z.number().int().min(0).optional(),
    },
    ({ task_id, ...query }) => wrap(() => api.listTaskDecisions(task_id, query))(),
    { domain: 'tasks', rest_paths: ['/api/v1/decisions/task/:taskId'] },
  );
}
