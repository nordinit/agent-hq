import { createHash } from 'node:crypto';
import type { Db } from '../../db/adapter/types';
import { fail } from '../people/accounts';
import { can } from '../people/policy';
import type { Viewer } from './model';
import type { RequestTask } from './delegation';
import type { ContextOptions } from './contextOptions';

const recentCount = 6;
const maxKiB = 192;

export function contextAccess(viewer: Viewer, task: RequestTask) {
  return {
    run_summaries: !!viewer.agent || can(viewer.owner, viewer.grants, 'runs.read', task),
    attachments: !viewer.agent && can(viewer.owner, viewer.grants, 'files.read', task),
  };
}

function tooLarge(options: ContextOptions) {
  fail(413, 'Selected context exceeds ' + maxKiB + ' KiB. ' +
    (options.notes === 'all' ? 'Try Recent notes or select fewer items.' : 'Select fewer items or turn off task context.'));
}

// Both preview and creation use this projection. Never accept caller-provided
// content, include private drafts or expand other requests' snapshots.
export async function sharedContext(db: Db, viewer: Viewer, task: RequestTask, options: ContextOptions) {
  const access = contextAccess(viewer, task);
  if (!viewer.agent && !can(viewer.owner, viewer.grants, 'work.read', task)) fail(403, 'Task outside your permissions');
  if (options.run_summaries && !access.run_summaries) fail(403, 'Run history access required');
  if (options.attachments && !access.attachments) fail(403, 'Attachment access required');
  const tenant = viewer.tenantId;
  const context: Record<string, unknown> = { task: task.id };
  if (options.title_description) {
    context.title = task.title.slice(0, 500);
    context.description = task.description?.slice(0, 4000) ?? '';
  }
  if (options.status) context.status = task.status;
  if (options.notes !== 'none') {
    // Avoid pulling multi-megabyte histories into the API just to reject them.
    const rows = await db.all<{ id: number; author: string; created_at: string; content: string | null }>(
      `SELECT id,author,created_at,
        CASE WHEN sum(octet_length(content)) OVER () <= ? THEN content END AS content
        FROM (SELECT id,author,created_at,content FROM task_notes WHERE tenant_id=? AND task_id=?
          ORDER BY created_at DESC,id DESC LIMIT ?) n ORDER BY created_at,id`,
      maxKiB * 1024, tenant, task.id, options.notes === 'recent' ? recentCount : null);
    if (rows.some(n => n.content === null)) tooLarge(options);
    context.notes = rows;
  }
  if (options.run_summaries) {
    context.run_summaries = await db.all(
      `SELECT j.id,j.status,j.task_outcome,a.summary FROM job_instances j
        JOIN instance_artifacts a ON a.instance_id=j.id AND a.task_id=j.task_id
        WHERE j.tenant_id=? AND j.task_id=? AND j.status IN ('done','failed') AND nullif(trim(a.summary),'') IS NOT NULL
        ORDER BY j.id`, tenant, task.id);
  }
  // Attachments and relationships inherit scope from their task. Include only
  // references, never filesystem paths, download credentials or binary data.
  if (options.attachments) {
    context.attachments = await db.all(
      'SELECT id,filename,mime_type,size FROM task_attachments WHERE task_id=? ORDER BY id', task.id);
  }
  if (options.related_tasks) {
    context.related_tasks = await db.all(
      `SELECT r.source_task_id,r.target_task_id,r.relationship_type_key,t.title,t.status
        FROM task_relationships r JOIN tasks t
          ON t.id=CASE WHEN r.source_task_id=? THEN r.target_task_id ELSE r.source_task_id END
        WHERE (r.source_task_id=? OR r.target_task_id=?) AND t.tenant_id=? AND t.project_id=? AND t.workflow_id=?
        ORDER BY r.id`, task.id, task.id, task.id, tenant, task.project_id, task.workflow_id);
  }
  if (options.requests) {
    context.requests = await db.all(
      `SELECT id,kind,prompt,action,response FROM task_decisions
        WHERE tenant_id=? AND task_id=? ORDER BY id`, tenant, task.id);
  }
  const snapshot = JSON.stringify(context);
  const bytes = Buffer.byteLength(snapshot);
  if (bytes > maxKiB * 1024) tooLarge(options);
  const digest = createHash('sha256').update(snapshot).digest('hex');
  return { context, bytes, digest, snapshot };
}
