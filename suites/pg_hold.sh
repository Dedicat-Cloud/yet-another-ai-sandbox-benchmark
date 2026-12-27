#!/bin/sh
# Keeps one psql connection to Postgres open over TCP, and runs a statement on it when asked.
set -eu
cd "$(dirname "$0")"
alive() { kill -0 "$(cat pid)" 2>/dev/null; }

case $1 in
  start)
    mkfifo in
    # Holds the pipe open for writing, so that psql does not see the end of its input between statements.
    nohup sleep 2147483647 >in 2>/dev/null &
    nohup psql -X -q -t -A -h 127.0.0.1 -p "$PGPORT" -U yaasb -d yaasb <in >out 2>&1 &
    echo $! >pid
    printf '%s\n' '\timing on' >in ;;
  query)
    # psql leaves when it finds its connection gone. Writing to a pipe that nobody reads would wait for ever.
    alive || { echo client-gone; exit 0; }
    n=$(wc -l <out)
    echo 'select pg_backend_pid();' >in
    i=0
    while [ $i -lt 3000 ] && alive && ! tail -n +$((n + 1)) out | grep -q '^Time:'; do sleep 0.01; i=$((i + 1)); done
    tail -n +$((n + 1)) out ;;
esac
