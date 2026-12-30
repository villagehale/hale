#!/usr/bin/env bash
# Replays every apps/worker/evals/run-*.mjs from the committed cache. Shared by
# ci.yml (every PR, required) and eval-sweep.yml (weekly) so the two run the
# same loop. Cached-only means zero API calls: a cache miss fails the suite
# instead of spending. Runs every suite before failing, so one red suite does
# not hide another. A run-*.test.mjs is a vitest file, run by pnpm test.
set -uo pipefail

SCRIPT_DIR=$(cd "$(dirname "$0")" && pwd)
REPO_ROOT=$(cd "$SCRIPT_DIR/../.." && pwd)

# Never spend. Unset (not empty): worker config Zod rejects ANTHROPIC_API_KEY="".
unset ANTHROPIC_API_KEY AI_GATEWAY_API_KEY VERCEL_KEY JEV_KEY OPENAI_API_KEY
# Not a live key. A lane that checks modelConfigured skips its replay client
# without one, and the suite then fails as "the lane never called its model".
export GEMINI_API_KEY=AQ.cached-only-replay

cd "$REPO_ROOT/apps/worker"
table=""
fails=0
for f in evals/run-*.mjs; do
  case "$f" in *.test.mjs) continue ;; esac
  name=$(basename "$f" .mjs)
  echo "::group::$name"
  if node "$f" --cached-only; then
    suite_ok=1
  else
    suite_ok=0
  fi
  case "$f" in
    evals/run-household-group-eval.mjs|evals/run-first-text-friend-eval.mjs)
      if ! node "$f" --cached-only --append-off; then
        suite_ok=0
      fi
      ;;
  esac
  case "$f" in
    evals/run-first-text-friend-eval.mjs)
      if ! node "$f" --cached-only --prod; then
        suite_ok=0
      fi
      if ! node "$f" --cached-only --prod --append-off; then
        suite_ok=0
      fi
      ;;
  esac
  if [ "$suite_ok" -eq 1 ]; then
    table="${table}PASS  ${name}"$'\n'
  else
    table="${table}FAIL  ${name}"$'\n'
    fails=$((fails + 1))
  fi
  echo "::endgroup::"
done
printf '%s\n' "==== eval sweep ===="
printf '%s' "$table"
printf 'failing suites: %s\n' "$fails"
if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
  {
    printf '### Eval sweep\n\n```\n'
    printf '%s' "$table"
    printf '```\n\nfailing suites: %s\n' "$fails"
  } >> "$GITHUB_STEP_SUMMARY"
fi
test "$fails" -eq 0
