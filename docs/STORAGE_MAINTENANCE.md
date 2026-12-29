# Storage & Maintenance

After backing up PostgreSQL, apply migration 83 before starting the updated API.
Sign in with the host operator account and open **Settings → Storage & Maintenance**.
Named accounts, including tenant operators, and agent keys cannot read or change host inventory.

## Run a review

1. **Scan storage** measures allocated file bytes under registered roots. The overview shows volume space, change since the previous complete measurement, missing locations and skipped entries.
2. **Preview cleanup** repeats the measurement with the saved review budget. The default budget is 5 GiB. Whole session groups are considered first, oldest first, then generated workspace files. An oversized group stays protected.
3. To compare a retention change, open **Policy**, edit a value and select **Preview draft**. This records a preview against the current revision. **Save policy** creates a new revision for future jobs. A stale editor must reload.
4. Review exclusions on each category tab. **Run safeguards** links to tasks in the current tenant. **History** records the job type, actor, result, policy revision and estimates. The two latest completed jobs keep item detail. Older jobs retain summaries.

All results are projections. This feature cannot archive, restore, rotate, delete or move source files. It never runs Git, reclaims stale workspace locks, opens transcripts or reads backup contents. A preview does not measure archive compression or verify open handles, Git state, backup restorability or exclusive ownership of disk blocks. Existing workspace pruning and task dispatch operate independently.

## Register storage on the host

By default the scanner uses the projects directory under `CLAUDE_CONFIG_DIR` or `~/.claude` and the Agent HQ workspace parent. For other profiles, releases or backups, set **AGENT_HQ_STORAGE_CONFIG** to an absolute path to a private regular JSON file. Keep it outside every scan root. The file replaces the defaults. Omit unused categories. A symlink to the configuration file or a file writable by the group or other users is rejected.

Example configuration for a host with separate application and deployment volumes

```json
{
  "roots": {
    "sessions": "/srv/claude-profile/projects",
    "workspaces": "/srv/agent-hq/workspaces",
    "releases": "/mnt/deployments/releases",
    "backups": "/mnt/deployments/rollout-backups"
  },
  "devices": {
    "sessions": "101",
    "workspaces": "101",
    "releases": "102",
    "backups": "102"
  },
  "targets": {
    "api": "0011aabb",
    "ui": "0011aabb",
    "startupApi": "0011aabb",
    "startupUi": "0011aabb",
    "rollback": "1122bbcc"
  }
}
```

Replace the example device IDs with strings obtained from `fs.statSync(root).dev` on the expected mounted volumes. Recheck them after a remount. An expected device mismatch blocks that root. A root alias is resolved once, then checked again before publication. The scanner skips overlapping roots, nested links, hard-linked files and other devices. A partial measurement is a lower bound.

The optional targets are commit IDs from the deployment system. Refresh the file atomically after a deployment or startup change. The running API uses its own `AGENT_HQ_APP_COMMIT` when present. The report compares short revisions from the registered snapshot and flags disagreement. It cannot independently verify live process, deployment or restore state. All releases and backups stay protected.

Set **AGENT_HQ_STORAGE_HOST_ID** to a stable identifier shared by processes inspecting the same storage on the same database. The default is the hostname. Changing that identifier starts a separate policy and history. Paths are host configuration only. The HTTP API accepts no filesystem locations.

## Protections and scheduling

- Claude projects use a UUID transcript and its same-ID directory as one unit. The scanner checks all matching jobs and the newest known activity. Unmatched, incomplete, shared, mixed, active, chat-linked, paused and pending-decision sessions stay protected. Failed sessions default to 48 hours. At least the first and last three examples per incident are retained. Successful sessions are excluded unless explicitly enabled.
- Workspaces are limited to managed task directories under agent folders. A workspace lock, live work or a nonterminal task prevents review. Only generated output and recognizable dependency trees with a package manifest and lockfile count toward the estimate, after 72 hours idle by default.
- Scans are manual by default. The optional schedule starts at 03:00 America/New_York unless changed. With background automation enabled the API checks every 30 seconds and starts at most one scheduled scan per local calendar day. Missed times are skipped. A preview draft cannot enable scheduling.
- The database admits one running job per host. Cancellation is cooperative. Results publish atomically. After ten minutes without a heartbeat, a job is marked interrupted on the next overview or job request. A retry starts a fresh measurement.
- For the JSON API use the signed-in proxy under `/api/v1/settings/storage`. Read `overview`, `policy`, `jobs` and `jobs/:id` with GET. Use PUT on `policy` with the current revision and full policy. POST to `scans`, `previews` or `jobs/:id/cancel` with an empty object. A draft preview takes the same body as a policy update. Job history uses the `before` cursor. Detail uses `after` with optional category, reason, review, agent, status, failure and olderHours filters.
