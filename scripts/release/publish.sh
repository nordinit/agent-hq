#!/usr/bin/env bash
# Invoked after both architectures pass the installed-package test.
set -euo pipefail
version=$(node -p "require('./cli/package.json').version")
[[ $version =~ ^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$ ]]
tag="v$version"
tested="${RUNNER_TEMP:?}/tested"
filename="nordinit-agent-hq-$version.tgz"
package="$tested/release-amd64/$filename"
cmp "$package" "$tested/release-arm64/$filename"
integrity="sha512-$(openssl dgst -sha512 -binary "$package" | openssl base64 -A)"
metadata=$(curl -fsS --retry 3 https://registry.npmjs.org/@nordinit%2fagent-hq)
latest=$(jq -er '."dist-tags".latest' <<< "$metadata")
if [[ $(printf '%s\n' "$version" "$latest" | sort -V | tail -1) != "$version" ]]; then
  echo "npm latest ($latest) is newer than this release ($version)." >&2
  exit 1
fi
existing=$(jq -r --arg v "$version" '.versions[$v].dist.integrity // empty' <<< "$metadata")
if [[ -n $existing && ( $existing != "$integrity" || $latest != "$version" ) ]]; then
  echo "npm already has a conflicting version or dist-tag for $version." >&2
  exit 1
fi

# Reserve the source revision before touching either registry. Native installs fetch this tag.
ref=$(git ls-remote --tags origin "refs/tags/$tag")
if [[ -z $ref ]]; then
  git push origin "${GITHUB_SHA:?}:refs/tags/$tag"
else
  git fetch --depth=1 origin "refs/tags/$tag"
  test "$(git rev-parse 'FETCH_HEAD^{commit}')" = "$GITHUB_SHA"
fi

# On retry, reuse any final manifest already published with the same tested image IDs. A
# registry outage must not be mistaken for a missing tag.
verify_manifest() {
  local repo=$1 component=$2 manifest=$3 arch digest config
  jq -e '([.manifests[].platform | .os + "/" + .architecture] | sort) == ["linux/amd64","linux/arm64"]' \
    <<< "$manifest" >/dev/null || return 1
  for arch in amd64 arm64; do
    digest=$(jq -er --arg arch "$arch" '.manifests[] | select(.platform.architecture == $arch) | .digest' <<< "$manifest")
    config=$(docker buildx imagetools inspect --raw "$repo@$digest" | jq -er '.config.digest')
    test "$config" = "$(cat "$tested/release-$arch/$component.id")" || return 1
  done
}

pending=()
for component in api ui; do
  image="nordinit/agent-hq-$component:$version"
  if manifest=$(docker buildx imagetools inspect --raw "$image" 2>"$RUNNER_TEMP/inspect.err"); then
    verify_manifest "nordinit/agent-hq-$component" "$component" "$manifest"
  elif grep -Eiq 'manifest unknown|not found' "$RUNNER_TEMP/inspect.err"; then
    pending+=("$component")
  else
    cat "$RUNNER_TEMP/inspect.err" >&2
    exit 1
  fi
done

if (( ${#pending[@]} )); then
  for arch in amd64 arm64; do
    docker load -i "$tested/release-$arch/images.tar.gz"
    for component in "${pending[@]}"; do
      repo="nordinit/agent-hq-$component"
      staging="$repo:build-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT-$arch"
      docker tag "$repo:$version" "$staging"
      docker push --platform "linux/$arch" "$staging"
    done
  done
  for component in "${pending[@]}"; do
    repo="nordinit/agent-hq-$component"
    build="$repo:build-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT"
    docker buildx imagetools create \
      --tag "$repo:$version" "$build-amd64" "$build-arm64"
    manifest=$(docker buildx imagetools inspect --raw "$repo:$version")
    verify_manifest "$repo" "$component" "$manifest"
  done
fi

# Point :latest at this release, so a plain `docker pull` gets it. The CLI pins its own version,
# and the npm check above refuses a release older than the current one.
for component in api ui; do
  repo="nordinit/agent-hq-$component"
  docker buildx imagetools create --tag "$repo:latest" "$repo:$version"
done

# The images and Git tag must exist before a maintainer can approve the CLI.
if [[ -z $existing ]]; then
  npm stage publish "$package" --access public --tag latest --provenance
  {
    echo "### npm approval pending for @nordinit/agent-hq@$version"
    echo "Review this version in **Staged Packages** on npmjs.com and approve with 2FA."
    echo "Expected SHA-1: $(sha1sum "$package" | cut -d ' ' -f 1)"
    echo "Expected integrity: $integrity"
  } >> "$GITHUB_STEP_SUMMARY"
fi
echo "integrity=$integrity" >> "$GITHUB_OUTPUT"
