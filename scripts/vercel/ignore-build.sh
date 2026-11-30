#!/usr/bin/env bash
# Vercel's Ignored Build Step, for both projects:
#
#   bash ../../scripts/vercel/ignore-build.sh @hale/web
#
# Exit 0 skips the build and exit 1 builds. Only a Preview is ever skipped; anything this
# script cannot decide builds. Production always builds, for both projects. Skipping there
# would drop a redeploy made for a changed env value, and a revert pushed while the build
# it reverts is still running. Vercel's "skip unaffected projects" setting acts before
# this script, and this script does not change it.
set -u

pkg="${1:?usage: ignore-build.sh <package>}"
# The lockfile's turbo. turbo-ignore would otherwise run whatever npm serves that day.
TURBO="2.9.15"
MAX_BUFFER_KB=65536

build() {
  echo "ignore-build: build $pkg ($1)"
  exit 1
}

skip() {
  echo "ignore-build: skip $pkg ($1)"
  exit 0
}

# The commit a branch left main at. A Vercel clone has no local main.
branch_point() {
  git fetch --quiet --no-tags --depth=200 \
    "https://github.com/${VERCEL_GIT_REPO_OWNER}/${VERCEL_GIT_REPO_SLUG}.git" main || return 1
  git merge-base HEAD FETCH_HEAD
}

[ "${VERCEL_ENV:-}" = "preview" ] || build "not a Preview"

previous="${VERCEL_GIT_PREVIOUS_SHA:-}"
if [ -n "$previous" ] && [ "$previous" = "${VERCEL_GIT_COMMIT_SHA:-}" ]; then
  build "redeploy of the same commit"
fi

case "${VERCEL_GIT_COMMIT_MESSAGE:-}" in
  *"[skip vercel]"*) skip "[skip vercel]" ;;
esac

# turbo-ignore compares with the branch's last deployment. A first push has none, and HEAD^
# would see only its last commit. A last deployment that is gone (a force-push) builds.
fallback=()
if [ -z "$previous" ]; then
  base="$(branch_point)" && [ -n "$base" ] && fallback=("--fallback=$base")
fi

# turbo-ignore reads more skip markers from this variable, and from git when it is empty.
# [skip vercel] above is the only one that counts.
export VERCEL_GIT_COMMIT_MESSAGE="marker already checked"

# The answer for an app whose packages changed is over the default buffer, and an overflow is an error.
npx --yes "turbo-ignore@$TURBO" "$pkg" "--turbo-version=$TURBO" "--max-buffer=$MAX_BUFFER_KB" \
  ${fallback[@]+"${fallback[@]}"}
case "$?" in
  0) skip "nothing it depends on changed" ;;
  *) build "affected, or turbo-ignore could not tell" ;;
esac
