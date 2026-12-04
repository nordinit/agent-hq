#!/usr/bin/env bash
# Run on a fresh Actions runner with either loaded images or a native PostgreSQL database.
set -euo pipefail
cd "${RUNNER_TEMP:?}/release"
npm install --global --prefix "$RUNNER_TEMP/cli" "./nordinit-agent-hq-${VERSION:?}.tgz"
export PATH="$RUNNER_TEMP/cli/bin:$PATH"
test "$(agent-hq --version)" = "$VERSION"
cmp "$GITHUB_WORKSPACE/LICENSE" "$(npm root -g --prefix "$RUNNER_TEMP/cli")/@nordinit/agent-hq/LICENSE"
agent-hq help | grep -q onboard
agent-hq init --dry-run
case "${1:-docker}" in
  native)
    # Model the release tag locally so an installed CLI outside the checkout must clone it.
    : "${DATABASE_URL:?A disposable PostgreSQL database is required}"
    origin="$RUNNER_TEMP/native-origin.git"
    git init --bare "$origin"
    git -C "$origin" fetch --depth=1 "$GITHUB_WORKSPACE" "HEAD:refs/tags/v$VERSION"
    export GIT_CONFIG_GLOBAL="$RUNNER_TEMP/native.gitconfig"
    git config --file "$GIT_CONFIG_GLOBAL" "url.file://$origin.insteadOf" https://github.com/nordinit/agent-hq.git
    trap 'agent-hq stop --no-docker' EXIT
    agent-hq start --no-docker
    test "$(git -C "$HOME/.agent-hq/source" rev-parse HEAD)" = "$(git -C "$GITHUB_WORKSPACE" rev-parse HEAD)"
    ;;
  docker)
    # Pin the expected image IDs before startup so a different image cannot pass the check.
    for component in api ui; do
      docker image inspect --format '{{.Id}}' "nordinit/agent-hq-$component:$VERSION" > "$RUNNER_TEMP/release/$component.id"
    done
    trap 'agent-hq stop --docker' EXIT
    agent-hq start
    for component in api ui; do
      test "$(docker inspect --format '{{.Image}}' "agent-hq-$component")" = "$(cat "$RUNNER_TEMP/release/$component.id")"
    done
    ;;
  *) echo "Unknown install mode: $1" >&2; exit 2 ;;
esac
api=http://127.0.0.1:3501
ui=http://127.0.0.1:3500
curl --fail --retry 20 --retry-all-errors --retry-delay 2 "$ui/login" -o /dev/null
curl --fail "$api/health" -o /dev/null
test "$(curl -sS -o /dev/null -w '%{http_code}' "$api/api/v1/projects")" = 401
cookie="$RUNNER_TEMP/operator-cookie"
agent-hq token | tr -d '\n' | curl -fsS -c "$cookie" --data-urlencode token@- "$ui/api/auth/login"
workflows=$(curl -fsS -b "$cookie" "$ui/api/v1/workflows")
backlog=$(jq -er 'map(select(.name == "Backlog")) | first.id' <<< "$workflows")
task=$(jq -n --argjson workflow "$backlog" '{title:"Packaged CLI smoke test",workflow_id:$workflow}')
created=$(curl -fsS -b "$cookie" --json "$task" "$ui/api/v1/tasks")
id=$(jq -er '.id' <<< "$created")
curl -fsS -b "$cookie" "$ui/api/v1/tasks/$id" | jq -e '.title == "Packaged CLI smoke test"'
