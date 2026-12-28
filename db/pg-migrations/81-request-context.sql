-- Existing requests with include_context and no snapshot keep their original delivery path.
ALTER TABLE tasks.task_decisions
  ADD COLUMN context_options jsonb,
  ADD COLUMN context_snapshot text,
  ADD CONSTRAINT request_context_selection CHECK (
    (context_options IS NULL AND context_snapshot IS NULL)
    OR (include_context AND context_options IS NOT NULL AND jsonb_typeof(context_options)='object'
        AND (kind='work' OR (kind='question' AND recipient_agent_id IS NOT NULL)))
  );
