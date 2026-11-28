#!/bin/bash
# Dev BB instance for the Bots plugin. Own data dir, own ports, 127.0.0.1 only,
# never signed in, never touches the live server. Every child runs from an empty
# environment plus PATH/HOME/USER/LANG (no tokens leak in), and the tbb CLI wrapper
# pins server URL, daemon port and HOME.
#
#   dev.sh up                start the server (installs bb-app@0.50.1 once)
#   dev.sh install <dir>     build the plugin checkout <dir> and install it
#   dev.sh down              stop the server and everything under ROOT
#   dev.sh reset             stop, then wipe data/home/seed/shots (keeps the bb-app install)
#   dev.sh status            show ports, PID, plugins
#   dev.sh tbb <args>        run the pinned CLI
# Env: BOT2_ROOT (default /dev/shm/$USER/BOT-2), BOT2_PORT (default 47331,
# daemon = PORT+1), NODE.
set -euo pipefail
umask 077
ROOT=${BOT2_ROOT:-/dev/shm/$USER/BOT-2}
PORT=${BOT2_PORT:-47331}
DPORT=$((PORT + 1))
NODE=${NODE:-$HOME/.local/opt/node/bin/node}
BBAPP_VERSION=${BBAPP_VERSION:-0.50.1}
mkdir -p "$ROOT"/{data,logs,home,pkg,bbapp,bin}

# Everything the dev instance runs starts from an empty environment plus this
# allowlist, so provider tokens, GH_TOKEN, BB_* and the agent-session variables
# of the caller's shell never reach the server, the host daemon or a spawned agent.
ALLOW_PATH="$(dirname "$NODE"):/usr/local/bin:/usr/bin:/bin"
CLEAN=(env -i PATH="$ALLOW_PATH" HOME="$ROOT/home" USER="$USER" LANG=C.UTF-8)
clean() { "${CLEAN[@]}" "$@"; }

write_tbb() {
  cat > "$ROOT/bin/tbb" <<EOT
#!/bin/bash
exec env -i PATH="$ALLOW_PATH" HOME="$ROOT/home" USER="$USER" LANG=C.UTF-8 \\
  BB_SERVER_URL=http://127.0.0.1:$PORT BB_HOST_DAEMON_PORT=$DPORT \\
  $NODE $ROOT/bbapp/node_modules/bb-app/dist/bb.js "\$@"
EOT
  chmod 700 "$ROOT/bin/tbb"
}

pid_alive() { [ -f "$ROOT/logs/server.pid" ] && kill -0 "$(cat "$ROOT/logs/server.pid")" 2>/dev/null; }

case "${1:-}" in
up)
  if curl -fs "http://127.0.0.1:$PORT/health" >/dev/null 2>&1 && ! pid_alive; then
    echo "port $PORT is answered by a server that is not ours; set BOT2_PORT" >&2; exit 1
  fi
  if [ ! -d "$ROOT/bbapp/node_modules/bb-app" ]; then
    (cd "$ROOT/pkg" && clean npm pack "bb-app@$BBAPP_VERSION" --silent >/dev/null)
    (cd "$ROOT/bbapp" && echo '{"name":"x","private":true}' > package.json &&
      clean taskset -c 0-15 npm install --no-audit --no-fund --silent "$ROOT/pkg/bb-app-$BBAPP_VERSION.tgz")
  fi
  write_tbb
  if pid_alive; then echo "already running, pid $(cat "$ROOT/logs/server.pid")"; else
    "${CLEAN[@]}" taskset -c 0-15 setsid nohup "$NODE" "$ROOT/bbapp/node_modules/bb-app/dist/bb-app.js" \
      --data-dir "$ROOT/data" --server-bind-host 127.0.0.1 --server-port "$PORT" --host-daemon-port "$DPORT" \
      --no-in-app-updates --bundled > "$ROOT/logs/server.log" 2>&1 < /dev/null &
    echo $! > "$ROOT/logs/server.pid"
  fi
  for _ in $(seq 1 90); do
    curl -fs "http://127.0.0.1:$PORT/health" >/dev/null 2>&1 && break
    pid_alive || { echo "server exited; see $ROOT/logs/server.log" >&2; tail -5 "$ROOT/logs/server.log" >&2; exit 1; }
    sleep 1
  done
  curl -fs "http://127.0.0.1:$PORT/health" >/dev/null || { echo "server not healthy" >&2; exit 1; }
  echo "up: http://127.0.0.1:$PORT  cli: $ROOT/bin/tbb  pid $(cat "$ROOT/logs/server.pid")"
  ;;
install)
  SRC=$(cd "${2:?usage: dev.sh install <plugin checkout>}" && pwd)
  [ -x "$ROOT/bin/tbb" ] || write_tbb
  # Build and install need the checkout's own dependencies.
  [ -d "$SRC/node_modules" ] || (cd "$SRC" && clean taskset -c 0-15 npm ci --no-audit --no-fund --silent)
  (cd "$SRC" && taskset -c 0-15 "$ROOT/bin/tbb" plugin build)
  (cd "$SRC" && "$ROOT/bin/tbb" plugin install . --yes)
  ;;
down)
  if pid_alive; then
    P=$(cat "$ROOT/logs/server.pid")
    kill "$P" 2>/dev/null || true
    for _ in $(seq 1 20); do kill -0 "$P" 2>/dev/null || break; sleep 0.5; done
  fi
  # bb-app's children (server, host daemon, watchers, esbuild) carry ROOT in argv.
  pkill -u "$(id -u)" -f "node.*$ROOT/" 2>/dev/null || true
  sleep 1
  pkill -9 -u "$(id -u)" -f "node.*$ROOT/" 2>/dev/null || true
  rm -f "$ROOT/logs/server.pid"
  echo "down"
  ;;
reset)
  "$0" down
  rm -rf "$ROOT"/{data,home,seed,shots} "$ROOT"/logs/*
  echo "reset"
  ;;
status)
  pid_alive && echo "pid $(cat "$ROOT/logs/server.pid")" || echo "not running"
  curl -fs "http://127.0.0.1:$PORT/health" || echo "health: no answer on $PORT"
  ;;
tbb) shift; exec "$ROOT/bin/tbb" "$@" ;;
*) sed -n '2,14p' "$0" >&2; exit 2 ;;
esac
