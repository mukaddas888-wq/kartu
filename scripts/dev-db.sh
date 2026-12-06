#!/usr/bin/env bash
# Локальный PostgreSQL для разработки/тестов (порт 5433, trust-аутентификация, только localhost).
# Использование: scripts/dev-db.sh start|stop|reset
set -euo pipefail
BIN=${PG_BIN:-/usr/lib/postgresql/16/bin}
DIR=${PGDATA_DIR:-/tmp/kartu-pgdata}
PORT=${PGPORT:-5433}
run() { if [ "$(id -u)" = 0 ]; then runuser -u postgres -- "$@"; else "$@"; fi; }
case "${1:-start}" in
  start)
    if [ ! -d "$DIR" ]; then
      mkdir -p "$DIR"; chown postgres "$DIR" 2>/dev/null || true
      run $BIN/initdb -D "$DIR" -A trust -U postgres >/dev/null
    fi
    run $BIN/pg_ctl -D "$DIR" -o "-p $PORT -c listen_addresses=127.0.0.1 -c unix_socket_directories=/tmp" -l "$DIR/log" -w start >/dev/null || true
    $BIN/psql -h 127.0.0.1 -p $PORT -U postgres -tc "SELECT 1 FROM pg_database WHERE datname='kartu'" | grep -q 1 \
      || $BIN/createdb -h 127.0.0.1 -p $PORT -U postgres kartu
    echo "postgres://postgres@127.0.0.1:$PORT/kartu" ;;
  stop)  run $BIN/pg_ctl -D "$DIR" stop -m fast ;;
  reset) "$0" stop || true; rm -rf "$DIR"; "$0" start ;;
esac
