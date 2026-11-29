#!/usr/bin/env bash
# Checks that a published version is complete and consistent on npm and GitHub.
#
# Usage: verify-release.sh <version> [--snapshot]   (run from the repo root)
#
# Checks, for every public package (from `lerna ls --no-private`):
#   - <pkg>@<version> is on npm, published from one and the same commit (gitHead)
#   - the expected dist-tag points at <version> (latest / preid / next for snapshots)
#   - dedot@<version> has a provenance attestation
# and, unless --snapshot: tag v<version> is on that commit and its GitHub release exists.
#
# The registry can take a minute or two to serve a new version, so missing versions are retried
# for up to ~3 minutes before failing.
set -uo pipefail

VERSION="$1"
SNAPSHOT="${2:-}"
REPO="${REPO:-$(gh repo view --json nameWithOwner -q .nameWithOwner)}"
FAIL=0
fail() { echo "FAIL: $*"; FAIL=1; }

if [ "$SNAPSHOT" = "--snapshot" ]; then
  DIST_TAG=next
elif [[ "$VERSION" == *-* ]]; then
  DIST_TAG=$(echo "${VERSION#*-}" | cut -d. -f1)
  if [[ -z "$DIST_TAG" || "$DIST_TAG" =~ ^[0-9]+$ || "$DIST_TAG" = next || "$DIST_TAG" = latest ]]; then
    DIST_TAG=prerelease
  fi
else
  DIST_TAG=latest
fi

# The package list comes from this checkout, so it should be the released commit (or close to it)
LOCAL_VERSION=$(node -p "require('./lerna.json').version")
if [ "$SNAPSHOT" != "--snapshot" ] && [ "$LOCAL_VERSION" != "$VERSION" ]; then
  echo "WARNING: this checkout is at $LOCAL_VERSION, not $VERSION; the package list may differ (git pull main first)"
fi
PACKAGES=$(npx lerna ls --no-private --loglevel silent)
[ -n "$PACKAGES" ] || { echo "FAIL: lerna ls listed no packages"; exit 1; }

echo "== Checking $(echo "$PACKAGES" | wc -l | tr -d ' ') packages at $VERSION (dist-tag: $DIST_TAG)"
HEADS=""
for PKG in $PACKAGES; do
  HEAD=""
  for _ in $(seq 1 12); do
    HEAD=$(npm view "$PKG@$VERSION" gitHead --prefer-online 2> /dev/null || true)
    [ -n "$HEAD" ] && break
    sleep 15
  done
  TAG_VERSION=$(npm view "$PKG" "dist-tags.$DIST_TAG" --prefer-online 2> /dev/null || true)
  printf '  %-28s gitHead=%-10s %s=%s\n' "$PKG" "${HEAD:0:8}" "$DIST_TAG" "${TAG_VERSION:-none}"
  [ -n "$HEAD" ] || fail "$PKG@$VERSION not found on npm"
  [ "$TAG_VERSION" = "$VERSION" ] || fail "$PKG dist-tag $DIST_TAG is ${TAG_VERSION:-unset}, expected $VERSION"
  HEADS="$HEADS$HEAD"$'\n'
done

COMMITS=$(echo "$HEADS" | sed '/^$/d' | sort -u)
if [ "$(echo "$COMMITS" | sed '/^$/d' | wc -l | tr -d ' ')" != "1" ]; then
  fail "packages were published from different commits: $(echo $COMMITS)"
fi
COMMIT=$(echo "$COMMITS" | head -1)
echo "== Published from commit: $COMMIT"

PROV=$(npm view "dedot@$VERSION" dist.attestations.provenance.predicateType 2> /dev/null || true)
[ -n "$PROV" ] && echo "== Provenance: $PROV" || fail "dedot@$VERSION has no provenance attestation"

if [ "$SNAPSHOT" != "--snapshot" ]; then
  TAG_LINE=$(git ls-remote --tags origin "refs/tags/v$VERSION^{}" "refs/tags/v$VERSION")
  TAG_SHA=$(echo "$TAG_LINE" | grep '\^{}$' | cut -f1)
  [ -n "$TAG_SHA" ] || TAG_SHA=$(echo "$TAG_LINE" | head -1 | cut -f1)
  if [ -z "$TAG_SHA" ]; then
    fail "tag v$VERSION does not exist"
  elif [ "$TAG_SHA" != "$COMMIT" ]; then
    fail "tag v$VERSION is on $TAG_SHA, but npm packages are from $COMMIT"
  else
    echo "== Tag v$VERSION: $TAG_SHA"
  fi
  RELEASE=$(gh release view "v$VERSION" --repo "$REPO" --json url,isPrerelease -q '"\(.url) (prerelease: \(.isPrerelease))"' 2> /dev/null || true)
  [ -n "$RELEASE" ] && echo "== GitHub release: $RELEASE" || fail "GitHub release v$VERSION not found"
fi

[ "$FAIL" = 0 ] && echo "== OK: $VERSION is complete"
exit "$FAIL"
