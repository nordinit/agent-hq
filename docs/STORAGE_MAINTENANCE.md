# Storage & Maintenance

Open **Settings → Storage & Maintenance** as the host operator. Named tenant accounts and agent keys cannot see or change host storage.

## Storage usage

The first visit measures **Backups**, **Sessions** and **Workspaces**. Choose **Refresh** for a new measurement. The total and percentages use allocated file bytes from these three categories only. Backup usage combines routine dumps and any additional backup folder. The scanner skips nested links, hard links, inaccessible paths, overlapping roots and unexpected devices. A partial result is a lower bound.

The scan reads filesystem metadata and session references. It stores aggregate sizes and age counts without filenames, transcripts or task identifiers. An earlier four-category report is ignored. Release directories are no longer scanned.

## Retention

Enter whole days from 1 to 8,760. The amounts shown use the last measurement. Saving never starts a cleanup.

- **Sessions** defaults to 14 days. The estimate covers older inactive Claude sessions. Active, shared, chat-linked, incomplete and unmatched sessions, pending decisions and the first and last three examples of repeated failures stay protected. This setting flags older data for review. Session files stay in place.
- **Database backups** defaults to 7 days. The updated [PostgreSQL backup script](../scripts/backup-pg.sh) reads the saved period at its next run. It rotates only regular files matching its timestamped daily dump pattern after creating a new dump and checking the archive catalog. With `--verify`, the scratch restore and all seven row-count checks must also pass before rotation. It retains the newest dump. Manual and rollback backups stay separate. Without a saved period, the script uses `AGENT_HQ_BACKUP_RETAIN_HOURS` or 168 hours. If the policy query fails, the script takes the backup and skips rotation.

## Host setup

Apply migration 83 before using this page. No further migration is needed. Existing session thresholds use the longer period, rounded up to whole days. Update the copy of the backup script used by your scheduler together with the API. Use the same database and `AGENT_HQ_STORAGE_HOST_ID` on both processes. It defaults to the hostname. Point `AGENT_HQ_PG_BACKUP_DIR` at the daily dump folder on both processes if it differs from `backups/pg` under the repository.

The default session root is the projects directory under `CLAUDE_CONFIG_DIR` or `~/.claude`. Workspaces use the configured Agent HQ workspace parent. To override the roots, set `AGENT_HQ_STORAGE_CONFIG` to an absolute path to a private JSON file outside the scanned directories. For example

```json
{
  "roots": {
    "sessions": "/srv/claude-profile/projects",
    "workspaces": "/srv/agent-hq/workspaces",
    "databaseBackups": "/mnt/backups/daily",
    "backups": "/mnt/backups/rollbacks"
  }
}
```

The optional `devices` object maps the same keys to expected device numbers as strings. The file must be a regular file and must not be writable by group or others. Only the host can register paths.

Under `/api/v1/settings/storage`, use GET on `overview` and `policy`, PUT on `policy` with the current revision and both day values, and POST an empty object to `scans` to refresh. The former previews, history, cancellation and scheduling controls have been removed. Existing audit data stays intact.
