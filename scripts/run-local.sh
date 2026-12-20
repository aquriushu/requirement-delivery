#!/bin/sh
set -eu
ROOT=$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)
sh "$ROOT/scripts/setup-tools.sh"
export PATH="$ROOT/.tools/node/bin:$PATH"
cd "$ROOT"
(cd backend && npm install --silent && node --experimental-strip-types src/server.ts) &
BACK=$!
(cd frontend && npm install --silent && npm run dev) &
FRONT=$!
trap 'kill $BACK $FRONT 2>/dev/null || true' INT TERM
wait
