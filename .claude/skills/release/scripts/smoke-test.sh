#!/usr/bin/env bash
# Installs a published dedot version into a fresh temporary project and checks that it loads:
# ESM imports, CommonJS requires (including subpath exports) and the CLI.
#
# Usage: smoke-test.sh <version>
set -uo pipefail

VERSION="$1"
DIR=$(mktemp -d "${TMPDIR:-/tmp}/dedot-smoke.XXXXXX")
trap 'rm -rf "$DIR"' EXIT
cd "$DIR" || exit 1
FAIL=0
check() {
  local name="$1"
  shift
  if OUT=$("$@" 2>&1); then echo "  ok    $name: $OUT"; else echo "  FAIL  $name: $(echo "$OUT" | tail -3)"; FAIL=1; fi
}

npm init -y > /dev/null
echo "== Installing dedot@$VERSION in $DIR"
npm install "dedot@$VERSION" --no-audit --no-fund --prefer-online > install.log 2>&1 || {
  tail -20 install.log
  exit 1
}

check "ESM dedot" node --input-type=module -e \
  "import { DedotClient, WsProvider } from 'dedot'; console.log(typeof DedotClient, typeof WsProvider)"
check "ESM dedot/utils" node --input-type=module -e \
  "import { u8aToHex } from 'dedot/utils'; console.log(u8aToHex(new Uint8Array([1, 2])))"
check "CJS dedot" node -e "const { DedotClient } = require('dedot'); console.log(typeof DedotClient)"
check "CJS dedot/shape" node -e "const s = require('dedot/shape'); console.log(typeof s.u32, typeof s.object)"
check "CJS @dedot/codegen" node -e "console.log(Object.keys(require('@dedot/codegen')).length > 0)"
# Capture first, then trim: piping straight into head would hide a failing exit code
check "CLI" sh -c 'out=$(npx --no-install dedot --help 2>&1) && printf "%s\n" "$out" | head -1'

# dedot's exports map doesn't expose ./package.json, so read the file directly
INSTALLED=$(node -p "JSON.parse(require('fs').readFileSync('node_modules/dedot/package.json', 'utf8')).version")
[ "$INSTALLED" = "$VERSION" ] || { echo "  FAIL  installed dedot is $INSTALLED"; FAIL=1; }

[ "$FAIL" = 0 ] && echo "== OK: dedot@$VERSION installs and loads"
exit "$FAIL"
