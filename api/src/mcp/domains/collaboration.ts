import { z } from 'zod';
import { contextFields } from '../../domains/decisions/contextOptions';
import type { McpDomainContext } from '../registrar';

export function registerCollaborationTools({ api, registerTool, wrap }: McpDomainContext) {
  const id = z.number().int().positive();
  registerTool(
    ['agent_hq_request_decision'],
    'Ask a person or managed agent a question, request human approval, or delegate linked work. Use a stable request_key. Task readers see replies. Agent targets and blocking require tasks.delegate_requests. Work also requires task creation. Blocking holds future dispatch, never the current run.',
    {
      task_id: id,
      kind: z.enum(['question', 'approval', 'work', 'handoff']),
      prompt: z.string().trim().min(1).max(2000),
      recipient_id: id.optional().describe('Person ID. Omit both recipients for any task editor.'),
      recipient_agent_id: id.optional().describe('Managed project agent for a question or work. Mutually exclusive with recipient_id.'),
      include_context: z.boolean().optional().describe('Include the source task title, status and abbreviated description with delegated questions or work.'),
      context_options: contextFields.omit({ attachments: true }).optional().describe('With include_context and task read access, select fields. Notes may be none, recent (last six) or all.'),
      blocking: z.boolean().optional().describe('Hold future task dispatch pending a question or work result.'),
      request_key: z.string().trim().min(1).max(120).optional(),
    },
    ({ task_id, ...request }) => wrap(() => api.requestDecision(task_id, request))(),
    { domain: 'tasks', rest_paths: ['/api/v1/decisions/task/:taskId'] },
  );
  registerTool(
    ['agent_hq_list_task_decisions'],
    'Read task requests and responses for one task. A response does not replace a required workflow outcome or evidence.',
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
