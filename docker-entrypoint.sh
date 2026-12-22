#!/bin/sh
set -e
NODE="node --disable-warning=ExperimentalWarning"
# Agent mode: explicit "agent" command, or VAULTBASE_URL / DATABASEMENT_URL present.
if [ "$1" = "agent" ] || { [ "$1" = "server" ] && [ -n "${VAULTBASE_URL:-$DATABASEMENT_URL}" ]; }; then
  exec $NODE src/agent.js
fi
case "$1" in
  server) exec $NODE src/server.js ;;
  cli) shift; exec $NODE src/cli.js "$@" ;;
  *) exec "$@" ;;
esac
