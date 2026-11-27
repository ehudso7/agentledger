#!/usr/bin/env bash
# Applies the migrations to a throwaway local Postgres 16, runs the SQL tests,
# then runs the Node integration tests (tests/integration) against it.
# Needs Postgres 16 server binaries (PGBIN) and psql. No Docker, no network.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PGBIN="${PGBIN:-/usr/lib/postgresql/16/bin}"
PORT="${TEST_PG_PORT:-54331}"
WORK="$(mktemp -d)"
AS=()
if [ "$(id -u)" = "0" ]; then chown postgres "$WORK"; AS=(runuser -u postgres --); fi
cleanup() { "${AS[@]}" "$PGBIN/pg_ctl" -D "$WORK/data" -m immediate stop >/dev/null 2>&1 || true; rm -rf "$WORK"; }
trap cleanup EXIT
"${AS[@]}" "$PGBIN/initdb" -D "$WORK/data" -U postgres -A trust >/dev/null
"${AS[@]}" "$PGBIN/pg_ctl" -D "$WORK/data" -o "-k $WORK -p $PORT -c listen_addresses='' -c max_connections=200" -l "$WORK/log" start -w >/dev/null
PSQL=(psql -h "$WORK" -p "$PORT" -U postgres -d postgres -v ON_ERROR_STOP=1 -q -X -o /dev/null)
"${PSQL[@]}" -f "$ROOT/tests/sql/00_supabase_shim.sql"
for f in "$ROOT"/supabase/migrations/*.sql; do echo "migrate: $(basename "$f")"; "${PSQL[@]}" -f "$f"; done
for f in "$ROOT"/tests/sql/[1-9]*.sql; do echo "sql test: $(basename "$f")"; "${PSQL[@]}" -f "$f"; done
echo "SQL tests passed"
export TEST_DATABASE_HOST="$WORK" TEST_DATABASE_PORT="$PORT"
cd "$ROOT" && npx vitest run --project db
