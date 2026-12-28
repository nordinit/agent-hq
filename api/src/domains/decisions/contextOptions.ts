import { z } from 'zod';

export const contextFields = z.strictObject({
  title_description: z.boolean().default(true),
  status: z.boolean().default(true),
  notes: z.enum(['none', 'recent', 'all']).default('none'),
  run_summaries: z.boolean().default(false),
  attachments: z.boolean().default(false),
  related_tasks: z.boolean().default(false),
  requests: z.boolean().default(false),
});

export const contextOptionsSchema = contextFields.refine(o =>
  o.notes !== 'none' || o.title_description || o.status || o.attachments || o.related_tasks || o.run_summaries || o.requests);

export type ContextOptions = z.infer<typeof contextOptionsSchema>;
