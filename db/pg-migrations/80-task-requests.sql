-- Upgrade in place. Legacy handoffs retain their original response semantics.
ALTER TABLE tasks.task_decisions
  DROP CONSTRAINT task_decisions_kind_check,
  DROP CONSTRAINT task_decisions_check,
  ADD COLUMN recipient_agent_id bigint,
  ADD COLUMN linked_task_id bigint,
  ADD COLUMN responding_instance_id bigint,
  ADD COLUMN entry_status text,
  ADD COLUMN blocking boolean NOT NULL DEFAULT false,
  ADD COLUMN include_context boolean NOT NULL DEFAULT false,
  ADD COLUMN delivery_error text,
  ADD COLUMN answer_draft text,
  ADD CONSTRAINT request_kind CHECK (kind IN ('question','work','approval','handoff')),
  ADD CONSTRAINT request_targets CHECK (
    num_nonnulls(recipient_id,recipient_agent_id) <= 1
    AND (recipient_agent_id IS NULL OR kind IN ('work','question'))
    AND (NOT blocking OR kind IN ('work','question'))
    AND (kind <> 'work' OR num_nonnulls(recipient_id,recipient_agent_id) = 1)
    AND (linked_task_id IS NULL OR (kind='work' AND linked_task_id <> task_id AND entry_status IS NOT NULL))
    AND (responding_instance_id IS NULL OR (kind='question' AND recipient_agent_id IS NOT NULL))
  ),
  ADD CONSTRAINT request_outcome CHECK (
    (action IS NULL AND resolved_by IS NULL AND resolved_at IS NULL AND response IS NULL)
    OR (action IS NOT NULL AND resolved_by IS NOT NULL AND resolved_at IS NOT NULL AND (
      (kind='question' AND action='answered' AND response IS NOT NULL)
      OR (kind='approval' AND action IN ('approved','changes_requested','declined'))
      OR (kind='handoff' AND action IN ('completed','declined'))
      OR (kind='work' AND action='completed' AND linked_task_id IS NOT NULL)
      OR (kind IN ('work','question') AND action='cancelled')
    ))
  );
-- Keep historical IDs after deletion. A missing target is never a broadcast.
CREATE UNIQUE INDEX request_work_task ON tasks.task_decisions(linked_task_id) WHERE linked_task_id IS NOT NULL;
CREATE UNIQUE INDEX request_question_run ON tasks.task_decisions(responding_instance_id) WHERE responding_instance_id IS NOT NULL;
CREATE INDEX request_blocks ON tasks.task_decisions(task_id) WHERE blocking AND action IS NULL;
CREATE INDEX request_context ON tasks.task_decisions(task_id,id DESC);
CREATE INDEX request_delivery ON tasks.task_decisions(id) WHERE action IS NULL AND delivery_error IS NULL AND (recipient_agent_id IS NOT NULL OR kind='work');
