#!/usr/bin/env bash
# Waits for a workflow run to finish and prints a step-by-step result.
#
# Usage: wait-run.sh <run-id> [timeout-minutes, default 40]
#
# Exit codes:
#   0  run succeeded
#   1  run failed or was cancelled (failed steps are printed)
#   3  run is waiting for an environment approval (pending deployment) - ask the user
#   4  timed out while the run was still going
set -uo pipefail

RUN_ID="$1"
TIMEOUT_MIN="${2:-40}"
REPO="${REPO:-$(gh repo view --json nameWithOwner -q .nameWithOwner)}"
URL="https://github.com/$REPO/actions/runs/$RUN_ID"
DEADLINE=$(($(date +%s) + TIMEOUT_MIN * 60))

while :; do
  STATUS=$(gh run view "$RUN_ID" --repo "$REPO" --json status -q .status 2> /dev/null || echo unknown)
  case "$STATUS" in
    completed) break ;;
    waiting)
      PENDING=$(gh api "repos/$REPO/actions/runs/$RUN_ID/pending_deployments" \
        -q '.[] | "\(.environment.name) (can approve: \(.current_user_can_approve))"' 2> /dev/null)
      if [ -n "$PENDING" ]; then
        echo "WAITING FOR APPROVAL: $PENDING"
        echo "$URL"
        exit 3
      fi
      ;;
  esac
  if [ "$(date +%s)" -ge "$DEADLINE" ]; then
    echo "TIMEOUT: run still '$STATUS' after $TIMEOUT_MIN min: $URL"
    exit 4
  fi
  sleep 10
done

CONCLUSION=$(gh run view "$RUN_ID" --repo "$REPO" --json conclusion -q .conclusion)
echo "RESULT: $CONCLUSION  $URL"
gh run view "$RUN_ID" --repo "$REPO" --json jobs \
  -q '.jobs[].steps[] | select(.conclusion != "skipped") | "  \(.conclusion)\t\(.name)"'

if [ "$CONCLUSION" != "success" ]; then
  if [ "$(gh run view "$RUN_ID" --repo "$REPO" --json jobs -q '.jobs | length')" = "0" ]; then
    echo "  (no jobs ran: GitHub refused to start this run, e.g. a workflow file error or a run"
    echo "   triggered by github-actions[bot] that is not allowed to start workflows)"
    exit 1
  fi
  echo
  echo "== Log of the failed steps (last 60 lines):"
  gh run view "$RUN_ID" --repo "$REPO" --log-failed 2> /dev/null | sed 's/^[^\t]*\t[^\t]*\t[0-9T:.-]*Z //' | tail -60
  exit 1
fi
