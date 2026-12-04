#!/usr/bin/env bash
# This job can be retried after approval without pushing images or staging again.
set -euo pipefail
version=$(node -p "require('./cli/package.json').version")
tag="v$version"
: "${EXPECTED_INTEGRITY:?Missing integrity of the tested npm tarball}"
deadline=$((SECONDS + 1800))
while true; do
  metadata=$(curl -fsS --retry 3 https://registry.npmjs.org/@nordinit%2fagent-hq)
  integrity=$(jq -r --arg v "$version" '.versions[$v].dist.integrity // empty' <<< "$metadata")
  if [[ -n $integrity ]]; then
    latest=$(jq -er '."dist-tags".latest' <<< "$metadata")
    if [[ $integrity != "$EXPECTED_INTEGRITY" || $latest != "$version" ]]; then
      echo "The public tarball integrity or latest tag does not match the staged release." >&2
      exit 1
    fi
    break
  fi
  if (( SECONDS >= deadline )); then
    echo "Approval is still pending. After approving on npm, rerun this job." >&2
    exit 1
  fi
  sleep 30
done

if ! gh release view "$tag" >/dev/null 2>&1; then
  gh release create "$tag" --verify-tag --title "Agent HQ $version" --generate-notes \
    --notes "Install with npm install -g @nordinit/agent-hq@latest. See CHANGELOG.md at this tag for upgrade requirements."
fi
