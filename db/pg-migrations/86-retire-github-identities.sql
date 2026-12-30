-- Retire stored personal access tokens and the per-agent reference together.
ALTER TABLE agents.agents DROP COLUMN github_identity_id;
DROP TABLE core.github_identities;
