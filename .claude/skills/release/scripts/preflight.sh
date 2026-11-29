#!/usr/bin/env bash
# Read-only checks before a release. Prints the state of the repo and what would be released.
# Exits non-zero only when something blocks a release; warnings are printed and don't fail.
#
# Usage: preflight.sh            (run from the repo root)
set -uo pipefail

REPO="${REPO:-$(gh repo view --json nameWithOwner -q .nameWithOwner)}"
BLOCKED=0
block() { echo "BLOCKED: $*"; BLOCKED=1; }
warn() { echo "WARNING: $*"; }

echo "== Repo: $REPO"
gh auth status > /dev/null 2>&1 || block "gh is not authenticated (run: gh auth login)"

git fetch -q origin main --tags || block "could not fetch origin"
CURRENT=$(git show origin/main:lerna.json | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>console.log(JSON.parse(s).version))")
echo "== Version on origin/main: $CURRENT"

LAST_TAG=$(git describe --tags --abbrev=0 --match 'v[0-9]*' origin/main 2> /dev/null || true)
echo "== Last release tag reachable from main: ${LAST_TAG:-none}"
if [ -n "$LAST_TAG" ] && [ "$LAST_TAG" != "v$CURRENT" ]; then
  warn "lerna.json says $CURRENT but the last tag is $LAST_TAG: v$CURRENT may have been bumped but never released (run the Release workflow instead of bumping again)"
fi

PUBLISHED=$(npm view "dedot@$CURRENT" version 2> /dev/null || true)
echo "== dedot@$CURRENT on npm: ${PUBLISHED:-no}"
echo "== npm dist-tags: $(npm view dedot dist-tags --json 2> /dev/null | tr -d '\n ')"

echo
echo "== Changes on main since ${LAST_TAG:-the beginning}:"
RANGE="${LAST_TAG:+$LAST_TAG..}origin/main"
SUBJECTS=$(git log --no-merges --format='%s' "$RANGE" | grep -v '^chore(release)' || true)
if [ -z "$SUBJECTS" ]; then
  echo "  (none)"
  warn "nothing to release since ${LAST_TAG:-the last tag}"
else
  echo "$SUBJECTS" | sed 's/^/  - /'
fi

# Suggest a bump from conventional-commit prefixes
SUGGEST=patch
if echo "$SUBJECTS" | grep -qE '^[a-z]+(\([^)]*\))?!:|BREAKING CHANGE'; then
  SUGGEST=major
elif echo "$SUBJECTS" | grep -qE '^feat(\([^)]*\))?:'; then
  SUGGEST=minor
fi
if [[ "$CURRENT" == *-* ]]; then
  SUGGEST="prerelease (current version is a prerelease), or the stable bump to finish it"
fi
echo
if [ -z "$SUBJECTS" ]; then
  echo "== Suggested bump: none (nothing to release)"
else
  echo "== Suggested bump: $SUGGEST"
fi

echo
OPEN_PRS=$(gh pr list --repo "$REPO" --state open -L 200 --json number,title,url,headRefName \
  -q '.[] | select(.headRefName | startswith("release/v")) | "#\(.number) \(.title) \(.url)"')
if [ -n "$OPEN_PRS" ]; then
  echo "== Open release PRs:"
  echo "$OPEN_PRS" | sed 's/^/  /'
  block "a release PR is already open: merge or close it first"
fi

ACTIVE=$(for wf in release.yml release-prepare.yml; do
  gh run list --repo "$REPO" --workflow "$wf" --json databaseId,status,url \
    -q '.[] | select(.status != "completed") | "\(.status) \(.url)"' 2> /dev/null
done)
if [ -n "$ACTIVE" ]; then
  echo "== Release runs not finished:"
  echo "$ACTIVE" | sed 's/^/  /'
  block "a release workflow run is still in progress or waiting"
fi

[ "$BLOCKED" = 0 ] && echo "== OK: nothing blocks a release"
exit "$BLOCKED"
