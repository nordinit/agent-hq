# Migration 32 – workflow terminology

Migration 32 renamed existing tables and columns to match the workflow terminology in the API, UI, and MCP tools. The November 12, 2026 schema baseline includes this migration. For a fresh install or an upgrade from an older database, follow the [database migration runbook](database-migration-runbook.md#the-whole-schema-baseline).

The matching application release removed the old aliases. Clients upgrading from an earlier release had to switch to `/api/v1/workflows` and the fields `workflow_id`, `workflow_type`, `workflow_type_key`, and `source_workflow_id`. Exported collections and references changed as well. MCP clients needed to refresh their tool catalog.

The migration updated triggers, stored MCP capability grants, runtime policies, and installed agent and skill instructions. It preserved primary keys, relationships, telemetry generation IDs and coverage cursors, historical event payloads and revision hashes, and user-authored project data.

The original cutover required a verified database backup, a pause in writes, and deployment of migration 32 with its matching application release. Rolling back that release required restoring both the previous application and its database backup.
