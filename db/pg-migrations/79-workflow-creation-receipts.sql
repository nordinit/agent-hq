-- One immutable result per caller and request. Keep receipts across workflow removal
-- so a delayed network retry cannot recreate deleted work.
CREATE TABLE workflow.workflow_creation_receipts (
  tenant_id bigint NOT NULL REFERENCES core.tenants(id) ON DELETE CASCADE,
  actor text NOT NULL,
  request_key text NOT NULL,
  payload_hash text NOT NULL,
  fingerprint text NOT NULL,
  workflow_id bigint NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, actor, request_key)
);
CREATE INDEX creation_receipt_by_definition ON workflow.workflow_creation_receipts (tenant_id, fingerprint);
