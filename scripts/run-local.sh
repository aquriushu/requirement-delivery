#!/bin/sh
set -eu
ROOT=$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)
sh "$ROOT/scripts/setup-tools.sh"
export PATH="$ROOT/.tools/node/bin:$PATH"
rm -rf "$ROOT/backend/node_modules" "$ROOT/frontend/node_modules"
cd "$ROOT"
npm install --silent
(cd backend && node --experimental-strip-types src/server.ts) &
BACK=$!
npm run dev &
FRONT=$!
trap 'kill $BACK $FRONT 2>/dev/null || true' INT TERM
wait
