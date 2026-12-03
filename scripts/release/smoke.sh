#!/usr/bin/env bash
# Run on a fresh Actions runner with the release images already loaded.
set -euo pipefail
cd "${RUNNER_TEMP:?}/release"
npm install --global --prefix "$RUNNER_TEMP/cli" "./nordinit-agent-hq-${VERSION:?}.tgz"
export PATH="$RUNNER_TEMP/cli/bin:$PATH"
test "$(agent-hq --version)" = "$VERSION"
cmp "$GITHUB_WORKSPACE/LICENSE" "$(npm root -g --prefix "$RUNNER_TEMP/cli")/@nordinit/agent-hq/LICENSE"
agent-hq help | grep -q onboard
agent-hq init --dry-run
# Pin the expected image IDs before startup so a different image cannot pass the check.
for component in api ui; do
  docker image inspect --format '{{.Id}}' "nordinit/agent-hq-$component:$VERSION" > "$RUNNER_TEMP/release/$component.id"
done
agent-hq start
for component in api ui; do
  test "$(docker inspect --format '{{.Image}}' "agent-hq-$component")" = "$(cat "$RUNNER_TEMP/release/$component.id")"
done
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
agent-hq stop
