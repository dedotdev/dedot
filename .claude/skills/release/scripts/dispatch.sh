#!/usr/bin/env bash
# Starts a workflow_dispatch run and prints its run ID once GitHub has created it.
#
# Usage: dispatch.sh <workflow-file> <ref> [-f key=value ...]
#   e.g. dispatch.sh release-prepare.yml main -f bump=patch
set -euo pipefail

WORKFLOW="$1"
REF="$2"
shift 2
REPO="${REPO:-$(gh repo view --json nameWithOwner -q .nameWithOwner)}"

# Remember the newest existing run, so we can tell ours apart from it
BEFORE=$(gh run list --repo "$REPO" --workflow "$WORKFLOW" -L 1 --json databaseId -q '.[0].databaseId // 0')

gh workflow run "$WORKFLOW" --repo "$REPO" --ref "$REF" "$@" >&2

for _ in $(seq 1 30); do
  sleep 3
  ID=$(gh run list --repo "$REPO" --workflow "$WORKFLOW" --branch "$REF" -L 1 \
    --json databaseId,event -q '.[] | select(.event == "workflow_dispatch") | .databaseId')
  if [ -n "$ID" ] && [ "$ID" -gt "$BEFORE" ]; then
    echo "$ID"
    exit 0
  fi
done

echo "Dispatched $WORKFLOW on $REF, but no new run appeared within 90s" >&2
exit 1
