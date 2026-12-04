# Agent HQ scripts

Run these scripts from the repository root. The database utilities under `pg/` use the dependencies installed by `npm ci --prefix api`.

## Database operations

| When to use it | Script |
| --- | --- |
| Take a PostgreSQL dump and rotate older dumps. Set `AGENT_HQ_PG_DATABASE` to the source database. Add `--verify` to restore the dump into a scratch database and compare row counts. | [backup-pg.sh](backup-pg.sh) · [Backup and restore guide](../docs/BACKUP_RESTORE.md) |
| Check a disposable copy of a populated Agent HQ database after a restore. Set `AGENT_HQ_TEST_PG_URL` and run `node scripts/pg/smoke-test.mjs`. The write checks roll back their rows, but PostgreSQL still advances identity sequences. | [smoke-test.mjs](pg/smoke-test.mjs) |
| Replace the supplemental files of an existing skill from a local directory. Supply `--database`, `--tenant`, `--skill`, and `--dir`. The sync skips the root `SKILL.md` and deletes stored files missing from the directory. An empty directory clears the supplemental files. | [sync-skill-package.mjs](pg/sync-skill-package.mjs) |

## Agent provisioning and dispatch

| When to use it | Script |
| --- | --- |
| Provision a dedicated macOS account and workspace for an agent that runs as its own OS user. Requires root. | [provision-agent-user.sh](provision-agent-user.sh) |
| Configure which account may dispatch processes as those agent users. Run as root on the dispatch host and set `DISPATCH_USER` to the dispatch account. | [setup-sudoers-dispatch.sh](setup-sudoers-dispatch.sh) |
| Give one agent a writable GitHub deploy key for a repository. Supply the agent ID, `GITHUB_OWNER`, and a `GITHUB_TOKEN` with repository key-management access. `GITHUB_REPO` defaults to `agent-hq`. | [provision-agent-ssh-key.sh](provision-agent-ssh-key.sh) |
| Report a local agent run’s start, check-in, blocker, evidence, or outcome. Set `AGENT_HQ_MCP_API_KEY` to the agent’s key and run `node scripts/agent-hq-callback help` for command arguments. | [agent-hq-callback](agent-hq-callback) |

## CI and releases

| Entry point | Purpose |
| --- | --- |
| [check-workflow-terminology.mjs](check-workflow-terminology.mjs) | CI runs `node scripts/check-workflow-terminology.mjs` to detect retired terminology. |
| [release/start.mjs](release/start.mjs) | `npm run release` requests a GitHub release workflow for the current commit on `main`. |
| [release/smoke.sh](release/smoke.sh) | CI installs the packed launcher, starts the Docker or native deployment, signs in, and creates and reads a task. Native mode uses PostgreSQL 17 and a local Git tag for the candidate source. |
| [release/publish.sh](release/publish.sh) | The release workflow publishes the tested Docker images and stages the npm tarball for maintainer approval. |
| [release/finalize.sh](release/finalize.sh) | After npm approval, the workflow verifies the public tarball and its `latest` tag, then creates the GitHub Release. |
