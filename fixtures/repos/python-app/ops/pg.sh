#!/bin/sh
# Starts or stops a private Postgres in ./pgdata. Works as root and as a normal user.
set -eu
here=$(cd "$(dirname "$0")/.." && pwd)
data=$here/pgdata
bin=$(ls -d /usr/lib/postgresql/*/bin /usr/pgsql-*/bin 2>/dev/null | sort -V | tail -1 || true)
if [ -z "$bin" ]; then bin=$(dirname "$(command -v pg_ctl)"); fi

run() {
  # Postgres refuses to run as root.
  if [ "$(id -u)" = 0 ]; then su postgres -s /bin/sh -c "cd / && $1"; else sh -c "$1"; fi
}

case $1 in
  start)
    mkdir -p "$data"
    if [ "$(id -u)" = 0 ]; then
      chown postgres "$data"
      # The postgres user must be able to reach the folder.
      d=$here; while [ "$d" != / ]; do chmod o+x "$d"; d=$(dirname "$d"); done
    fi
    run "$bin/initdb -D '$data' -U yaasb -A trust --no-sync >/dev/null"
    run "$bin/pg_ctl -D '$data' -w -t 60 -l '$data/log' -o '-p $PGPORT -k $data -c listen_addresses=127.0.0.1' start >/dev/null"
    run "$bin/createdb -h 127.0.0.1 -p $PGPORT -U yaasb yaasb"
    echo ready ;;
  stop) run "$bin/pg_ctl -D '$data' -m fast stop >/dev/null"; echo stopped ;;
esac
