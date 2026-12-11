-- Agent dispatch contracts become workflow-type data: one contract per workflow type.
--
-- They used to be files named after the workflow type key. Keys are only unique per tenant, so
-- two tenants with a "dev" type read and wrote the same file. A row tied to the type's id
-- belongs to exactly one tenant and goes away with its type.
--
-- A type with no row uses the installation's default template (AGENT_CONTRACT_ROOT or the
-- shipped agent-contracts folder), as before. The API copies the existing files into these rows
-- once, on its first start after this migration.
ALTER TABLE workflow.workflow_types ADD CONSTRAINT workflow_types_tenant_id_id_key UNIQUE (tenant_id, id);

CREATE TABLE workflow.workflow_type_contracts (
  workflow_type_id bigint PRIMARY KEY,
  tenant_id bigint NOT NULL,
  content text NOT NULL,
  updated_by text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, workflow_type_id) REFERENCES workflow.workflow_types(tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX workflow_type_contracts_tenant ON workflow.workflow_type_contracts(tenant_id);
