import type { Db } from '../../db/adapter/types';

// A question has an originating task but never owns that task. The recipient
// and tenant must match the job, including when an agent spans projects.
export const requestRunJoin = `
  LEFT JOIN task_decisions question ON ji.run_stage='request' AND ji.task_id IS NULL
    AND question.responding_instance_id=ji.id AND question.tenant_id=ji.tenant_id
    AND question.recipient_agent_id=ji.agent_id AND question.kind='question'
  LEFT JOIN tasks origin ON origin.id=question.task_id AND origin.tenant_id=ji.tenant_id`;

export const requestRunFields = `
  question.id AS request_id, origin.id AS source_task_id, origin.title AS source_task_title,
  question.prompt AS request_prompt`;

// Start from the reserved job, since it exists even before the first transcript
// event and even if launch fails. The transcript itself uses the normal session API.
export async function listRequestRuns(db: Db, filter: {
  tenantId?: number; agentId: number | null; projectId: number | null; instanceId: number | null; limit: number;
}) {
  const { tenantId, agentId, projectId, instanceId, limit } = filter;
  return db.all(`
    SELECT ji.id AS instance_id, ji.durable_run_id, ji.run_stage, ji.status AS run_status, ji.task_id,
      ${requestRunFields},
      COALESCE(s.external_key,ji.session_key,'run:' || ji.id) AS session_key,
      ji.agent_id, a.name AS agent_name, origin.project_id, p.name AS project_name,
      lower(replace(trim(p.name),' ','-')) AS project_slug, 'request' AS project_source,
      COALESCE(ji.started_at,ji.dispatched_at,ji.created_at) AS started_at,
      COALESCE(ji.completed_at,cm.last_activity,ji.started_at,ji.created_at) AS last_activity,
      greatest(coalesce(s.message_count,0),cm.message_count) AS message_count,
      question.prompt AS last_message, 'user' AS last_role
    FROM job_instances ji
    ${requestRunJoin}
    JOIN agents a ON a.id=ji.agent_id AND a.tenant_id=ji.tenant_id
    JOIN projects p ON p.id=origin.project_id AND p.tenant_id=ji.tenant_id
    LEFT JOIN LATERAL (
      SELECT external_key,message_count FROM sessions
      WHERE instance_id=ji.id AND tenant_id=ji.tenant_id AND agent_id=ji.agent_id
      ORDER BY updated_at DESC,id DESC LIMIT 1
    ) s ON TRUE
    LEFT JOIN LATERAL (
      SELECT count(*) AS message_count,max(timestamp) AS last_activity FROM chat_messages
      WHERE instance_id=ji.id AND tenant_id=ji.tenant_id AND agent_id=ji.agent_id
        AND (durable_run_id IS NULL OR durable_run_id=ji.durable_run_id)
    ) cm ON TRUE
    WHERE ji.run_stage='request' AND (?::bigint IS NULL OR ji.tenant_id=?)
      AND (?::bigint IS NULL OR ji.agent_id=?) AND (?::bigint IS NULL OR origin.project_id=?)
      AND (?::bigint IS NULL OR ji.id=?)
    ORDER BY last_activity DESC,ji.id DESC LIMIT ?`,
    tenantId ?? null, tenantId ?? null, agentId, agentId, projectId, projectId, instanceId, instanceId, limit);
}
