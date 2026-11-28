#!/bin/bash
# Throwaway BB server for BOT-3, bound to 127.0.0.1, data under /dev/shm.
# Never touches the live server: own data dir, own ports, and a pinned `tbb`
# CLI wrapper that unsets the thread env vars the live `bb` uses.
#   ./up.sh start   install bb-app 0.50.1 from npm (once) and start the server
#   ./up.sh stop    stop it (kills only the PID this script recorded)
set -euo pipefail
umask 077
ROOT=${BOT3_ROOT:-/dev/shm/$USER/BOT-3}
# Parallel spikes share this machine: give each its own port pair (BOT3_PORT, BOT3_PORT+1).
PORT=${BOT3_PORT:-47301}
HPORT=$((PORT + 1))
NODE=${NODE:-$HOME/.local/opt/node/bin/node}
mkdir -p "$ROOT"/{data,logs,home,pkg,bbapp,bin}

case "${1:-}" in
start)
  if [ ! -d "$ROOT/bbapp/node_modules/bb-app" ]; then
    (cd "$ROOT/pkg" && npm pack bb-app@0.50.1 --silent)
    (cd "$ROOT/bbapp" && echo '{"name":"x","private":true}' > package.json &&
      taskset -c 0-15 npm install --no-audit --no-fund --silent "$ROOT/pkg/bb-app-0.50.1.tgz")
  fi
  cat > "$ROOT/bin/tbb" <<EOF
#!/bin/bash
exec env -u BB_THREAD_ID -u BB_PROJECT_ID -u BB_ENVIRONMENT_ID -u BB_CLI -u BB_THREAD_STORAGE \\
  BB_SERVER_URL=http://127.0.0.1:$PORT BB_HOST_DAEMON_PORT=$HPORT HOME=$ROOT/home \\
  $NODE $ROOT/bbapp/node_modules/bb-app/dist/bb.js "\$@"
EOF
  chmod 700 "$ROOT/bin/tbb"
  env HOME="$ROOT/home" taskset -c 0-15 nohup "$NODE" "$ROOT/bbapp/node_modules/bb-app/dist/bb-app.js" \
    --data-dir "$ROOT/data" --server-bind-host 127.0.0.1 --server-port $PORT --host-daemon-port $HPORT \
    --no-in-app-updates --bundled > "$ROOT/logs/server.log" 2>&1 &
  echo $! > "$ROOT/logs/server.pid"
  echo "server pid $(cat "$ROOT/logs/server.pid"); app http://127.0.0.1:$PORT; CLI: $ROOT/bin/tbb"
  ;;
stop)
  kill "$(cat "$ROOT/logs/server.pid")"
  ;;
*)
  echo "usage: $0 start|stop" >&2
  exit 2
  ;;
esac
