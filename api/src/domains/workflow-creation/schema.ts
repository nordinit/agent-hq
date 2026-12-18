import { z } from 'zod';

const key = z.string().trim().regex(/^[a-z][a-z0-9_]{0,63}$/, 'Use up to 64 lowercase letters, digits and underscores, starting with a letter.');
const id = z.number().int().positive();
const name = z.string().trim().min(1).max(120).regex(/^[^\x00]+$/);

/** The same narrow, declarative format is accepted from workflow editors and remote clients. */
export const workflowDefinitionSchema = z.object({
  project_id: id,
  name,
  goal: z.string().trim().min(1).max(2000).regex(/^[^\x00]+$/),
  workflow_type: key.describe('New workflow type key, unique in this workspace.'),
  task_type: key.describe('One stable task type throughout the process.'),
  stages: z.array(z.object({
    key,
    name,
    agent_id: id.optional().describe('Existing enabled managed agent in the project. Omit for manual or terminal stages.'),
    terminal: z.boolean().optional(),
  }).strict()).min(2).max(24).describe('The first stage is the entry point. End stages must be terminal.'),
  transitions: z.array(z.object({
    from: key,
    outcome: key,
    to: key,
    evidence: z.array(key).max(8).optional().describe('Text fields required to post this outcome. Use the same set wherever the outcome appears.'),
  }).strict()).min(1).max(64),
}).strict();

export type WorkflowDefinition = z.infer<typeof workflowDefinitionSchema>;
