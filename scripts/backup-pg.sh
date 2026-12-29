#!/usr/bin/env bash
# =============================================================================
# Agent HQ PostgreSQL Backup
# =============================================================================
# Backs up the production PostgreSQL database (the system of record) to a local
# directory with retention.
#
# Usage:
#   ./scripts/backup-pg.sh              # backup + archive integrity check
#   ./scripts/backup-pg.sh --verify     # the above, plus a real restore into a
#                                       # scratch database, row counts compared
#                                       # against the source, then dropped.
#                                       # Only verified runs rotate dumps.
#
# Logs:     $AGENT_HQ_LOG_DIR/backup.log  (default <repo>/logs/backup.log)
# Schedule: run it daily from your scheduler (cron, launchd or a systemd timer)
#
# This script is version controlled on purpose. It holds no secrets and every
# path is an overridable default — and a backup script that exists only on the
# machine being backed up is not a recovery plan.
# =============================================================================

set -euo pipefail
umask 077

# ── Config ──────────────────────────────────────────────────────────────────
REPO_DIR="${AGENT_HQ_REPO_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)}"
PG_BIN="${AGENT_HQ_PG_BIN:-/opt/homebrew/opt/postgresql@17/bin}"
DB_NAME="${AGENT_HQ_PG_DATABASE:-agent_hq_prod}"
BACKUP_DIR="${AGENT_HQ_PG_BACKUP_DIR:-$REPO_DIR/backups/pg}"
LOG_DIR="${AGENT_HQ_LOG_DIR:-$REPO_DIR/logs}"
LOG_FILE="$LOG_DIR/backup.log"
RETAIN_HOURS="${AGENT_HQ_BACKUP_RETAIN_HOURS:-168}"
MIN_FREE_MB="${AGENT_HQ_BACKUP_MIN_FREE_MB:-5120}"
VERIFY="${1:-}"
TIMESTAMP=$(date +%Y-%m-%d_%H-%M)
BACKUP_FILENAME="agent-hq-pg_${TIMESTAMP}.dump"
BACKUP_PATH="$BACKUP_DIR/$BACKUP_FILENAME"

# Tables whose counts are compared source-to-restore under --verify. Operational
# core first: a restore that loses routing config is as dead as one that loses tasks.
# A restore into a database created separately does not inherit the source
# database's search_path, so verification must name each schema explicitly.
VERIFY_TABLES=(
  tasks.tasks core.projects agents.agents workflow.workflows
  workflow.workflow_task_transitions workflow.workflow_task_routing_rules
  workflow.workflow_task_transition_requirements
)

# ── Helpers ─────────────────────────────────────────────────────────────────
log() {
  local level="$1"; shift
  echo "[$(date '+%Y-%m-%d %H:%M:%S')] [$level] $*" | tee -a "$LOG_FILE"
}

die() {
  log ERROR "$*"
  exit 1
}

validate_positive_int() {
  [[ "$2" =~ ^[0-9]+$ ]] || die "$1 must be a positive integer, got: $2"
  (( $2 > 0 )) || die "$1 must be greater than zero"
}

# Use the same host key as the Settings API. Pre-migration installations and
# hosts without a saved period retain their existing environment-based window.
saved_backup_policy() {
  local storage_host
  storage_host="${AGENT_HQ_STORAGE_HOST_ID:-$(hostname)}"
  [[ -n "$storage_host" ]] || return 1
  "$PG_BIN/psql" -X -qAt -v ON_ERROR_STOP=1 -v storage_host="$storage_host" -d "$DB_NAME" <<'SQL'
SELECT to_regclass('core.storage_policies') IS NOT NULL AS available \gset
\if :available
SELECT
  CASE WHEN jsonb_typeof(policy->'backupDays')='number' THEN policy->>'backupDays' ELSE 'invalid' END,
  CASE WHEN NOT policy ? 'backupWeeks' THEN '4' WHEN jsonb_typeof(policy->'backupWeeks')='number' THEN policy->>'backupWeeks' ELSE 'invalid' END,
  CASE WHEN NOT policy ? 'backupMonths' THEN '6' WHEN jsonb_typeof(policy->'backupMonths')='number' THEN policy->>'backupMonths' ELSE 'invalid' END
FROM core.storage_policies
WHERE host=left(encode(sha256(convert_to(:'storage_host', 'UTF8')), 'hex'), 24)
ORDER BY revision DESC LIMIT 1;
\endif
SQL
}

# ── Pre-flight ──────────────────────────────────────────────────────────────
mkdir -p "$BACKUP_DIR" "$LOG_DIR"

[[ -x "$PG_BIN/pg_dump" ]]    || die "pg_dump not found at $PG_BIN/pg_dump"
[[ -x "$PG_BIN/pg_restore" ]] || die "pg_restore not found at $PG_BIN/pg_restore"
[[ -x "$PG_BIN/psql" ]]       || die "psql not found at $PG_BIN/psql"
validate_positive_int "AGENT_HQ_BACKUP_RETAIN_HOURS" "$RETAIN_HOURS"
validate_positive_int "AGENT_HQ_BACKUP_MIN_FREE_MB" "$MIN_FREE_MB"

"$PG_BIN/psql" -d "$DB_NAME" -tAc 'SELECT 1' >/dev/null 2>&1 \
  || die "Cannot connect to database '$DB_NAME'"

DB_SIZE=$("$PG_BIN/psql" -d "$DB_NAME" -tAc "SELECT pg_size_pretty(pg_database_size('$DB_NAME'))")

# If the policy cannot be read, still take a backup and leave older dumps alone.
ROTATE=1
DAYS=$(( (RETAIN_HOURS + 23) / 24 ))
WEEKS=4
MONTHS=6
if ! SAVED=$(saved_backup_policy); then
  ROTATE=0
elif [[ -n "$SAVED" ]]; then
  if [[ "$SAVED" =~ ^([1-9][0-9]{0,3})\|([1-9][0-9]{0,3})\|([1-9][0-9]{0,2})$ ]] &&
     (( BASH_REMATCH[1] <= 8760 && BASH_REMATCH[2] <= 1252 && BASH_REMATCH[3] <= 288 )); then
    DAYS=${BASH_REMATCH[1]}
    WEEKS=${BASH_REMATCH[2]}
    MONTHS=${BASH_REMATCH[3]}
    RETAIN_HOURS=0
  else
    ROTATE=0
  fi
fi

log INFO "=== Agent HQ PostgreSQL Backup START ==="
log INFO "Source: $DB_NAME ($DB_SIZE)"
log INFO "Target: $BACKUP_PATH"
log INFO "Recovery points: $DAYS daily, $WEEKS weekly, $MONTHS monthly; min free-space warning: ${MIN_FREE_MB}MB"

FREE_MB=$(df -Pm "$BACKUP_DIR" | awk 'NR == 2 {print $4}')
if [[ "$FREE_MB" =~ ^[0-9]+$ ]] && (( FREE_MB < MIN_FREE_MB )); then
  log WARN "Backup volume free space is below threshold: ${FREE_MB}MB available, threshold ${MIN_FREE_MB}MB"
fi

# ── 1. Dump ─────────────────────────────────────────────────────────────────
# Custom format: compressed, restorable selectively, and readable by pg_restore -l
# without a database, which is what makes the integrity check below cheap.
(set -C; : > "$BACKUP_PATH") 2>/dev/null || die "Backup path already exists or is unavailable"
"$PG_BIN/pg_dump" --format=custom --compress=9 --file="$BACKUP_PATH" "$DB_NAME" \
  || die "pg_dump failed"

BACKUP_SIZE=$(du -sh "$BACKUP_PATH" | cut -f1)
log INFO "Backup created: $BACKUP_PATH ($BACKUP_SIZE)"

# ── 2. Archive integrity (every run, not just --verify) ─────────────────────
# A truncated or corrupt archive is the failure that looks like success. Reading
# the table of contents costs a second and catches it immediately.
TOC_ENTRIES=$("$PG_BIN/pg_restore" --list "$BACKUP_PATH" 2>/dev/null | grep -c '^[0-9]' || true)
[[ "$TOC_ENTRIES" =~ ^[0-9]+$ ]] && (( TOC_ENTRIES > 0 )) \
  || die "Archive integrity check FAILED — pg_restore could not read a table of contents from $BACKUP_PATH"
log INFO "Archive integrity OK — $TOC_ENTRIES entries in the table of contents"

# ── 3. Restore verification ─────────────────────────────────────────────────
# Restores into a scratch database and compares row counts against the source.
# "The dump file exists" is not evidence it restores; this is.
if [[ "$VERIFY" == "--verify" ]]; then
  # Bind the receipt to the file actually used in this restore drill.
  VERIFY_STAMP=""
  if command -v python3 >/dev/null; then
    VERIFY_STAMP=$(python3 - "$BACKUP_PATH" <<'PYTHON'
import json
import os
import sys
meta = os.stat(sys.argv[1], follow_symlinks=False)
print(json.dumps([meta.st_dev, meta.st_ino, meta.st_size, meta.st_mtime_ns, meta.st_ctime_ns]))
PYTHON
    )
  fi
  SCRATCH_DB="agent_hq_restore_verify_$$"
  log INFO "Restore verification: restoring into $SCRATCH_DB"

  cleanup_scratch() {
    "$PG_BIN/dropdb" --if-exists "$SCRATCH_DB" 2>/dev/null || true
  }
  "$PG_BIN/createdb" "$SCRATCH_DB" || die "Could not create scratch database $SCRATCH_DB"
  trap cleanup_scratch EXIT
  # --exit-on-error so a partial restore is a failure, not a warning we skim past.
  "$PG_BIN/pg_restore" --dbname="$SCRATCH_DB" --exit-on-error "$BACKUP_PATH" \
    || die "Restore verification FAILED — pg_restore could not load $BACKUP_PATH"

  MISMATCHES=0
  for table in "${VERIFY_TABLES[@]}"; do
    SRC=$("$PG_BIN/psql" -X -v ON_ERROR_STOP=1 -d "$DB_NAME"    -tAc "SELECT count(*) FROM $table" 2>/dev/null || echo "error")
    DST=$("$PG_BIN/psql" -X -v ON_ERROR_STOP=1 -d "$SCRATCH_DB" -tAc "SELECT count(*) FROM $table" 2>/dev/null || echo "error")
    if [[ "$SRC" == "$DST" && "$SRC" =~ ^[0-9]+$ ]]; then
      log INFO "  $table: $SRC rows — match"
    else
      log ERROR "  $table: source=$SRC restored=$DST — MISMATCH"
      MISMATCHES=$((MISMATCHES + 1))
    fi
  done

  cleanup_scratch
  trap - EXIT

  (( MISMATCHES == 0 )) || die "Restore verification FAILED — $MISMATCHES table(s) did not match"
  log INFO "Restore verification PASSED — ${#VERIFY_TABLES[@]} tables matched source counts"
fi

# ── 4. Retention ────────────────────────────────────────────────────────────
# Keep this helper embedded. Schedulers can install this file on its own.
# Only a successful scratch restore can create a receipt or trigger pruning.
if [[ "$VERIFY" != "--verify" ]]; then
  log INFO "Catalog check only. Run with --verify for retention."
elif [[ -z "$VERIFY_STAMP" ]]; then
  log WARN "Python 3 unavailable. Older backups left intact."
else
  python3 - "$BACKUP_DIR" "$BACKUP_FILENAME" "$VERIFY_STAMP" "$ROTATE" "$DAYS" "$WEEKS" "$MONTHS" "$RETAIN_HOURS" <<'PYTHON' | tee -a "$LOG_FILE"
from datetime import datetime
import json
import os
import re
import stat
import sys
import time

root, current, before_restore = sys.argv[1:4]
rotate, days, weeks, months, hours = map(int, sys.argv[4:])
os.chdir(root)  # Resolve an alias once and stay on this directory, even across a remount.


def identity(filename):
    meta = os.stat(filename, follow_symlinks=False)
    if not stat.S_ISREG(meta.st_mode) or meta.st_nlink != 1 or not meta.st_size:
        return None
    return [meta.st_dev, meta.st_ino, meta.st_size, meta.st_mtime_ns, meta.st_ctime_ns]


def verified(filename):
    try:
        receipt = filename + '.verified'
        stamp = identity(filename)
        if not stamp or not identity(receipt):
            return None
        with open(receipt, 'r') as f:
            if json.loads(f.read(512)) == stamp:
                return stamp
    except (OSError, ValueError):
        pass
    return None


stamp = identity(current)
if not stamp or stamp != json.loads(before_restore):
    sys.exit('Backup changed during verification. Rotation stopped.')
with open(current + '.verified', 'x') as receipt:
    json.dump(stamp, receipt)
    receipt.flush()
    os.fsync(receipt.fileno())
if not rotate:
    print('Retention policy unavailable or invalid. Older backups left intact.')
    sys.exit(0)

# Newest verified file in each non-empty calendar bucket. A single dump can
# protect several periods. Never infer verification from a filename or age.
limits = (days, weeks, months)
seen = [set() for _ in limits]
points = {}
keep = {current}
for name in sorted(os.listdir(), reverse=True):
    if not re.fullmatch(r'agent-hq-pg_[0-9]{4}-[0-9]{2}-[0-9]{2}_[0-9]{2}-[0-9]{2}\.dump', name):
        continue
    try:
        day = datetime.strptime(name, 'agent-hq-pg_%Y-%m-%d_%H-%M.dump').date()
    except ValueError:
        continue
    stamp = verified(name)
    if not stamp:
        continue
    points[name] = stamp
    for key, bucket, limit in zip((day, day.isocalendar()[:2], (day.year, day.month)), seen, limits):
        if key not in bucket and len(bucket) < limit:
            bucket.add(key)
            keep.add(name)

if current not in points:
    sys.exit('New backup receipt could not be verified')
keep.add(max(points, key=lambda name: points[name][3]))
cutoff = time.time_ns() - hours * 3600 * 10**9
pruned = 0
for name, stamp in points.items():
    if name in keep or stamp[3] >= cutoff:
        continue
    if any(verified(saved) != points[saved] for saved in keep) or verified(name) != stamp:
        sys.exit('Backup changed during retention. Rotation stopped.')
    os.unlink(name)
    os.unlink(name + '.verified')
    pruned += 1
print(f'Retention: pruned {pruned}, retained {len(points) - pruned} verified backups')
PYTHON
fi

log INFO "=== Agent HQ PostgreSQL Backup COMPLETE ==="
log INFO "Backup: $BACKUP_FILENAME | Size: $BACKUP_SIZE"
