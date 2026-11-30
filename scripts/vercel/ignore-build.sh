#!/usr/bin/env bash
# Vercel's Ignored Build Step, for both projects:
#
#   bash ../../scripts/vercel/ignore-build.sh @hale/web
#
# Exit 0 skips the build and exit 1 builds. Anything this script cannot decide builds.
#
# - hale-web Production always builds: the migrations run inside that build.
# - `[skip vercel]` in the commit message skips a Preview build. It never skips
#   Production: a squash merge carries its branch's messages onto main.
# - Otherwise turbo-ignore decides from the package graph.
set -u

pkg="${1:?usage: ignore-build.sh <package>}"
TURBO_IGNORE="turbo-ignore@2.9.15"

build() {
  echo "ignore-build: build $pkg ($1)"
  exit 1
}

skip() {
  echo "ignore-build: skip $pkg ($1)"
  exit 0
}

# The commit a Preview branch left main at. turbo-ignore compares with the branch's last
# deployment. A branch's first push has none, and HEAD^ would see only its last commit.
branch_point() {
  git fetch --quiet --no-tags --depth=200 \
    "https://github.com/${VERCEL_GIT_REPO_OWNER}/${VERCEL_GIT_REPO_SLUG}.git" main || return 1
  git merge-base HEAD FETCH_HEAD
}

fallback=()
if [ "${VERCEL_ENV:-}" = "production" ]; then
  [ "$pkg" = "@hale/web" ] && build "Production: migrations run in this build"
else
  case "${VERCEL_GIT_COMMIT_MESSAGE:-}" in
    *"[skip vercel]"*) skip "[skip vercel] on a Preview" ;;
  esac
  base="$(branch_point)" && [ -n "$base" ] && fallback=("--fallback=$base")
fi

# turbo-ignore reads skip markers from this variable, in Production too, and falls back
# to git when it is empty. The marker rule above is the only one that applies.
export VERCEL_GIT_COMMIT_MESSAGE="marker already checked"

npx --yes "$TURBO_IGNORE" "$pkg" ${fallback[@]+"${fallback[@]}"}
case "$?" in
  0) skip "nothing it depends on changed" ;;
  *) build "affected, or turbo-ignore could not tell" ;;
esac
