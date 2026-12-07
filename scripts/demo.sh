#!/bin/sh
# Runs the two-service example end to end using an isolated home directory and port.
# Usage: scripts/demo.sh        (from the repository root, after `npm run build`)
set -eu
ROOT=$(cd "$(dirname "$0")/.." && pwd)
PL="node $ROOT/dist/src/cli/main.js"
export PORTLESS_HOME=$(mktemp -d /tmp/pl-demo-XXXXXX)
export PORTLESS_PORT=${PORTLESS_PORT:-1355}
cleanup() { $PL stop --all >/dev/null 2>&1 || true; $PL shutdown >/dev/null 2>&1 || true; rm -rf "$PORTLESS_HOME"; }
trap cleanup EXIT

$PL start
cd "$ROOT/examples/two-services"
$PL run frontend -- node frontend.js > "$PORTLESS_HOME/frontend.out" 2>&1 &
$PL run api -- node api.js > "$PORTLESS_HOME/api.out" 2>&1 &
sleep 2

echo; $PL list
echo; echo "--> curl http://api.localhost:$PORTLESS_PORT/hello"
curl -sS "http://api.localhost:$PORTLESS_PORT/hello"; echo
echo; echo "--> curl http://frontend.localhost:$PORTLESS_PORT/ (title)"
curl -sS "http://frontend.localhost:$PORTLESS_PORT/" | grep -o '<title>.*</title>'
echo
