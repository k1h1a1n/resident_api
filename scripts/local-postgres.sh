#!/usr/bin/env bash
# Private PostgreSQL 18 instance for Nestora, owned by your user (no sudo, no Docker).
# Data: ~/.local/share/nestora/pg18 · Port: 5434 · User/password: nestora/nestora · Database: nestora_dev
# Kept apart from other local databases on purpose: the seed truncates every table.
# Usage: scripts/local-postgres.sh start | stop | status
set -euo pipefail
BIN="${PG_BIN:-/usr/lib/postgresql/18/bin}"
DATA="${PG_DATA:-$HOME/.local/share/nestora/pg18}"
PORT="${PG_PORT:-5434}"
DB=nestora_dev

if [ ! -x "$BIN/pg_ctl" ]; then
  echo "PostgreSQL 18 not found in $BIN. Install it (sudo apt install postgresql-18) or set PG_BIN." >&2
  exit 1
fi

init() {
  [ -f "$DATA/PG_VERSION" ] && return
  mkdir -p "$DATA"
  local pw; pw="$(mktemp)"; echo nestora > "$pw"
  "$BIN/initdb" -D "$DATA" -U nestora --auth=scram-sha-256 --pwfile="$pw" -E UTF8 --locale=C.UTF-8 >/dev/null
  rm -f "$pw"
  echo "Initialised $DATA"
}

case "${1:-start}" in
  start)
    init
    if "$BIN/pg_ctl" -D "$DATA" status >/dev/null 2>&1; then echo "Already running on port $PORT"; exit 0; fi
    "$BIN/pg_ctl" -D "$DATA" -l "$DATA/server.log" -w \
      -o "-p $PORT -c listen_addresses=localhost -c unix_socket_directories='$DATA'" start >/dev/null
    PGPASSWORD=nestora "$BIN/psql" -h localhost -p "$PORT" -U nestora -d postgres -tAc \
      "SELECT 1 FROM pg_database WHERE datname='$DB'" | grep -q 1 || \
      PGPASSWORD=nestora "$BIN/createdb" -h localhost -p "$PORT" -U nestora "$DB"
    echo "PostgreSQL running on localhost:$PORT (database $DB)"
    ;;
  stop) "$BIN/pg_ctl" -D "$DATA" -m fast stop ;;
  status) "$BIN/pg_ctl" -D "$DATA" status ;;
  *) echo "Usage: $0 start|stop|status"; exit 1 ;;
esac
