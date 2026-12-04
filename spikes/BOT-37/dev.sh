#!/bin/bash
# BOT-37 dev BB instance on Doji. Derived from spikes/BOT-2/dev.sh, with two changes:
#  - bb-app 0.51.0 (the newest release; SDK 0.6.219 is newer than both releases).
#  - The dev HOME reaches the machine's existing Claude, Codex and Devin logins
#    through DIRECTORY symlinks only (~/.claude, ~/.codex, ~/.agents for hooks and skills, ~/.config/devin,
#    ~/.local/share/devin). No credential file is copied, linked or read by this
#    script; the CLIs read and refresh their own files in place, so no token forks.
# Everything else is BOT-2's isolation: own data dir, own ports, 127.0.0.1 only,
# env -i plus PATH/HOME/USER/LANG, so no provider token or BB_* var leaks in.
#
#   dev.sh up | down | status | install <dir> | adapters | tbb <args>
# Env: BOT37_ROOT (default ~/scratch/bot37/dev), BOT37_PORT (default 47371, daemon +1).
set -euo pipefail
umask 077
ROOT=${BOT37_ROOT:-$HOME/scratch/bot37/dev}
PORT=${BOT37_PORT:-47371}
DPORT=$((PORT + 1))
NODE=${NODE:-$(command -v node)}
BBAPP_VERSION=${BBAPP_VERSION:-0.51.0}
REAL_HOME=$HOME
mkdir -p "$ROOT"/{data,logs,home,pkg,bbapp,bin,adapters}

ALLOW_PATH="$ROOT/adapters/node_modules/.bin:$REAL_HOME/.local/bin:$(dirname "$NODE"):/usr/local/bin:/usr/bin:/bin"
CLEAN=(env -i PATH="$ALLOW_PATH" HOME="$ROOT/home" USER="$USER" LANG=C.UTF-8)
clean() { "${CLEAN[@]}" "$@"; }

link_logins() {
  mkdir -p "$ROOT/home/.config" "$ROOT/home/.local/share"
  for rel in .claude .codex .agents .config/devin .local/share/devin; do
    [ -e "$REAL_HOME/$rel" ] || continue
    [ -L "$ROOT/home/$rel" ] || ln -s "$REAL_HOME/$rel" "$ROOT/home/$rel"
  done
}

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
adapters)
  # Local installs so a harness switch never waits on npx.
  (cd "$ROOT/adapters" && [ -f package.json ] || echo '{"name":"adapters","private":true}' > "$ROOT/adapters/package.json")
  (cd "$ROOT/adapters" && clean npm install --no-audit --no-fund --silent \
    @agentclientprotocol/claude-agent-acp@0.114.0 @agentclientprotocol/codex-acp@2.13.0)
  ls "$ROOT/adapters/node_modules/.bin"
  ;;
up)
  if curl -fs "http://127.0.0.1:$PORT/health" >/dev/null 2>&1 && ! pid_alive; then
    echo "port $PORT is answered by a server that is not ours; set BOT37_PORT" >&2; exit 1
  fi
  if [ ! -d "$ROOT/bbapp/node_modules/bb-app" ]; then
    (cd "$ROOT/pkg" && clean npm pack "bb-app@$BBAPP_VERSION" --silent >/dev/null)
    (cd "$ROOT/bbapp" && echo '{"name":"x","private":true}' > package.json &&
      clean npm install --no-audit --no-fund --silent "$ROOT/pkg/bb-app-$BBAPP_VERSION.tgz")
  fi
  link_logins
  write_tbb
  if pid_alive; then echo "already running, pid $(cat "$ROOT/logs/server.pid")"; else
    "${CLEAN[@]}" setsid nohup "$NODE" "$ROOT/bbapp/node_modules/bb-app/dist/bb-app.js" \
      --data-dir "$ROOT/data" --server-bind-host 127.0.0.1 --server-port "$PORT" --host-daemon-port "$DPORT" \
      --no-in-app-updates --bundled > "$ROOT/logs/server.log" 2>&1 < /dev/null &
    echo $! > "$ROOT/logs/server.pid"
  fi
  for _ in $(seq 1 120); do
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
  [ -d "$SRC/node_modules" ] || (cd "$SRC" && clean npm install --no-audit --no-fund --silent)
  (cd "$SRC" && "$ROOT/bin/tbb" plugin build)
  (cd "$SRC" && "$ROOT/bin/tbb" plugin install . --yes)
  ;;
down)
  if pid_alive; then
    P=$(cat "$ROOT/logs/server.pid")
    kill "$P" 2>/dev/null || true
    for _ in $(seq 1 20); do kill -0 "$P" 2>/dev/null || break; sleep 0.5; done
  fi
  pkill -u "$(id -u)" -f "$ROOT/" 2>/dev/null || true
  sleep 1
  pkill -9 -u "$(id -u)" -f "$ROOT/" 2>/dev/null || true
  rm -f "$ROOT/logs/server.pid"
  echo "down"
  ;;
status)
  pid_alive && echo "pid $(cat "$ROOT/logs/server.pid")" || echo "not running"
  curl -fs "http://127.0.0.1:$PORT/health" || echo "health: no answer on $PORT"
  ;;
tbb) shift; exec "$ROOT/bin/tbb" "$@" ;;
*) sed -n '2,13p' "$0" >&2; exit 2 ;;
esac
