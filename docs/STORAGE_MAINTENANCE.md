# Storage & Maintenance

Open **Settings → Storage & Maintenance** as the host operator. Named tenant accounts and agent keys cannot view or change host storage. The page has two tabs.

## Storage usage

The first visit measures **Backups**, **Sessions** and **Workspaces**. Choose **Refresh** for a new measurement. The total and percentages use allocated file bytes. Backups includes routine dumps and the additional backup folder. Sessions includes all registered runtime session directories and the private archive folder. Database records and remote files do not contribute to the local byte total. The scanner skips nested links, hard links, inaccessible paths, overlapping roots and unexpected devices. A partial result is a lower bound.

The scan reads filesystem metadata and session references. It stores aggregate sizes and age counts without filenames, transcripts or task identifiers. Earlier measurements used different session eligibility rules and are refreshed on the next visit.

## Retention

Saving a policy never starts cleanup. Existing session and daily settings carry forward. Older settings gain the default weekly and monthly periods.

| Setting | Default | Accepted whole numbers |
| --- | ---: | ---: |
| Failed runtime sessions | 14 days | 1–8,760 days |
| Daily database backups | 7 days | 1–8,760 days |
| Weekly database backups | 4 weeks | 1–1,252 weeks |
| Monthly database backups | 6 months | 1–288 months |

**Failed runtime sessions** sets one age limit for Claude Code, Codex, Hermes, OpenClaw and webhook runs. It uses the existing `sessionDays` value. Changing the number updates two estimates from the last scan.

- **Sessions past retention** counts inactive, unshared failed sessions in Agent HQ, including failures with only a database record or remote history. The age starts at the latest known activity in the job, execution, session, messages or matching local files.
- **Local archive candidates** estimates the allocated bytes of matching files in registered directories. The first and last three local examples of a repeated incident for each runtime, agent and task stay available. The estimate can exceed the final eligible size because the host command checks file contents and open handles separately.

Active, successful, paused, chat-linked, shared and pinned sessions are protected. Pending decisions, retry holds and ambiguous records also prevent archival. The command leaves remote files, webhook data, chat messages and other database history intact.

### Database recovery points

Schedule [backup-pg.sh](../scripts/backup-pg.sh) **daily with `--verify`** and make Python 3.7+ available to the scheduler. Update the scheduled copy when deploying. The script checks the dump catalog, restores into a disposable database and compares seven table counts. A successful restore writes a private `.verified` receipt alongside the dump. A catalog-only run creates a dump and skips rotation.

The script keeps the newest verified dump in each of the last configured numbers of nonempty calendar days, Monday–Sunday weeks and calendar months. It uses the local date in the routine dump filename. The same file can satisfy several periods. Missed runs leave gaps and earlier recovery points can fill the counts. The newest dump is always protected. No additional weekly or monthly dumps are created.

Rotation only considers regular timestamped dumps with matching verification receipts. Unmarked legacy dumps, failed or partial dumps, modified files, links, manual backups and rollback copies stay untouched. Review legacy files separately. Keep an independent encrypted copy off the host and follow the [restore runbook](BACKUP_RESTORE.md).

Use the same database and `AGENT_HQ_STORAGE_HOST_ID` for the API, archive command and backup scheduler. The host ID defaults to the hostname. Set `AGENT_HQ_PG_BACKUP_DIR` on both API and scheduler if the directory differs from `backups/pg` under the repository. Without saved settings, `AGENT_HQ_BACKUP_RETAIN_HOURS` (default 168) supplies a minimum window and the rounded-up number of daily buckets. Weekly and monthly defaults still apply. A failed policy read or invalid retention value skips rotation.

## Host setup

Apply migrations **83 and 84** before starting the updated API. Set `AGENT_HQ_STORAGE_CONFIG` to an absolute path to a private JSON file outside the managed directories. Without configuration the inventory uses `CLAUDE_CONFIG_DIR/projects` or `~/.claude/projects`, the Agent HQ workspace parent and the routine dump directory.

A scan-only host needs just `roots`. Keep the existing `roots.sessions` entry for Claude Code projects if applicable. Register additional local session directories under `runtimeSessions` with a unique, stable ID per profile. These entries identify locations and share the same retention period. Omit unused profiles. Register only Agent HQ session directories and keep credentials outside these directories.

The archive pilot requires at least one registered session directory, a separate archive directory, device numbers as strings and a private key file. Replace these illustrative values on the host.

```json
{
  "roots": {
    "sessions": "/srv/claude-profile/projects",
    "workspaces": "/srv/agent-hq/workspaces",
    "databaseBackups": "/mnt/backups/daily",
    "backups": "/mnt/backups/rollbacks",
    "sessionArchives": "/mnt/private/session-archives"
  },
  "runtimeSessions": [
    { "id": "codex-primary", "runtime": "codex", "root": "/srv/codex-profile/sessions", "device": "123" },
    { "id": "hermes-team", "runtime": "hermes", "root": "/srv/hermes/profiles/team/sessions", "device": "123" },
    { "id": "openclaw-team", "runtime": "openclaw", "root": "/srv/openclaw/agents/team/sessions", "device": "123" }
  ],
  "devices": {
    "sessions": "123",
    "sessionArchives": "456"
  },
  "archiveKeyFile": "/srv/private/session-archive.key",
  "allowSessionArchives": false,
  "pinnedSessions": []
}
```

- Use a private archive directory (mode 0700) and a 32-byte random binary key (mode 0600) outside all storage roots. Generate it once, keep an independent secure copy and never overwrite it. Losing the key prevents recovery.
- Read device numbers with `stat -f %d DIRECTORY` on macOS or `stat -c %d DIRECTORY` on Linux. The operator and the runtime must use the same user, configuration, database and mounts. Install `lsof` on the operator host. Missing or inconclusive handle checks prevent archival.
- Put full Agent HQ session keys in `pinnedSessions` to keep them local. Claude and Codex UUIDs are also accepted. New archive writes are disabled by default. Set `allowSessionArchives` to true only for an approved batch. Setting it back to false, or starting the command with `AGENT_HQ_DISABLE_ARCHIVING=1`, blocks further archival and keeps recovery available.

## Failed-session pilot

Run these commands from `api/` after `npm run build`, with the intended database URL and host configuration already set. The browser and agent API have no execution or deletion endpoint.

1. Run `npm run storage:sessions -- preview`. Review the returned instance IDs, estimated input bytes and skipped count. Preview records an expiring plan in PostgreSQL and leaves sources unchanged. Each plan is single-use and expires after 30 minutes. A policy change requires a fresh preview.
2. Select the exact run IDs from that plan. Run `npm run storage:sessions -- execute PLAN_UUID INSTANCE_ID,INSTANCE_ID`. The pilot caps batches at 25 sessions and 5 GiB of input. Each session is processed separately with a stricter limit of 16 MiB and 2,048 entries. Oversized sessions stay local. The command reports source and encrypted archive sizes separately.
3. Run `npm run storage:sessions -- list`. For sample recovery, run `npm run storage:sessions -- restore ARCHIVE_UUID`. Check the transcript and tool results, then confirm Chat displays the same history before authorizing another batch. Restored sessions stay protected. No automatic archive expiration is enabled.

The command requires a unique failed run and verifies local files by runtime.

| Runtime | Local files the command can archive |
| --- | --- |
| Claude Code | Project JSONL and its matching session folder, including tool output and empty directories |
| Codex | Dated rollout JSONL whose filename and session metadata match the thread |
| Hermes | Imported JSON whose recorded file and embedded Agent HQ context match the run |
| OpenClaw | Unindexed JSONL whose session header and complete import cursor match, with no related sidecars |
| Webhook | None. Remote and database-only history stays in place. |

The command compresses and encrypts the manifest and contents with AES-256-GCM. It reads back and verifies the archive and commits its recovery record before moving any source. Each removal rechecks the file fingerprint, policy, device, task state and open files. Interrupting a batch leaves remaining sessions local.

If interrupted, check **list**. A `verified` record can have all, some or none of its original files in place. Use **restore** for either `verified` or `archived` records. Restore verifies staged files and publishes the transcript last. Identical files are accepted on retry. A conflicting file, invalid archive, missing device, wrong project or insufficient free space stops recovery. Preserve any private `.agent-hq-<archive UUID>` quarantine folder left by an interruption until the recovered copy has been reviewed.

Chat marks archived runs and uses imported messages for Codex, Hermes and OpenClaw. Claude history can be read directly from the encrypted archive. Claude and Codex restore the original files before resuming in the registered profile. Codex still requires an authorized checkpoint for the same instance. A failed archive recovery blocks that resume. Run outcomes, task records, chat messages and session identity are preserved.

Under `/api/v1/settings/storage`, use GET on `overview` and `policy`, PUT on `policy` with the current revision and all four fields (`sessionDays`, `backupDays`, `backupWeeks`, `backupMonths`), and POST an empty object to `scans` to refresh.
