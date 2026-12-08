import { modelGuardShell } from "./model-guard-script";
import { BOTS_THREAD_NEW_VALUE_FLAGS, FORK_VALUE_FLAGS, skillsGuardShell, SPAWN_VALUE_FLAGS } from "./skills-guard-script";

// The `bb` a bot's thread runs. A bot conversation, and every agent below it, starts with
// BB_CLI pointing at this script. Every official `bb` entrypoint re-execs to $BB_CLI when it is not
// itself, so the agent's `bb`, `"$BB_CLI"` and a `bb` from any other folder on PATH all land here.
//
// `bb thread spawn` (and its spellings `create` and `new`, under `thread` or `threads`) gets
// --parent-self when it names no non-empty parent, so a thread a
// bot starts sits under it instead of at the top level. An explicit --parent-self or non-empty
// --parent-thread is left alone (a deliberate handoff), as are --help/-h and BB_ALLOW_UNPARENTED=1.
// BB defaults --parent-notifications to auto, so nothing else is added. Every other command, and
// stdin, stdout, stderr and the exit code, pass straight through: the script only rewrites argv and execs.
//
// The real CLI is $BB_BOT_REAL_CLI (the host daemon's own BB_CLI, contributed with this one), else
// the first `bb` on PATH that is not this script. It runs with BB_CLI set to itself and
// BB_CLI_REEXEC=1, so it never re-execs back here.
//
// A spawn's brief must also name the worker's skills (lib/skills-guard-script.ts). That check only reads
// the brief; a brief on stdin is buffered and piped to the real CLI unchanged.
//
// A launch that names --provider and --model is checked against that provider's model catalog first
// (lib/model-guard-script.ts): an unknown or superseded model ID is refused.
//
// Only a bot's threads run this script, so a launch reaching it with BB_THREAD_ID unset, empty, or
// whitespace-only is a bot that took its own thread ID away (`env -u BB_THREAD_ID bb thread spawn ...`),
// which would skip every check below and start a top-level thread. That launch is refused
// (2026-12-07: thr_fasn4697uf did this).

/** The env var that carries the host daemon's real `bb` to the script. */
export const REAL_CLI_ENV = "BB_BOT_REAL_CLI";
/** Set to 1 to let one command start a top-level thread from a bot. */
export const ALLOW_UNPARENTED_ENV = "BB_ALLOW_UNPARENTED";
/** Source bots with this value send the brief to the named bot ID. */
export const DELEGATE_WORKERS_ENV = "BB_BOT_WORKER_DELEGATE";
const DEFAULT_PLUGIN_ID = "bots-sidebar";

const SPAWN_NON_PARENT_VALUE_FLAGS = SPAWN_VALUE_FLAGS.filter((flag) => flag !== "--parent-thread");

function shellQuote(value: string) {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

export function spawnGuardScript({ selfDir, pluginId = DEFAULT_PLUGIN_ID }: { selfDir: string; pluginId?: string }): string {
  return `#!/bin/sh
# Written by the Bots Sidebar plugin. It is rewritten on every bot turn, so edits do not last.
# Bot threads run with BB_CLI pointing here: \`bb thread spawn|create|new\` (or \`bb threads ...\`)
# gets --parent-self unless they already name a non-empty parent, ask for help, or ${ALLOW_UNPARENTED_ENV}=1 is set.
# Its brief must name the worker's skills (a Skills: line). A launch naming --provider and --model is
# refused when the model is not the newest in the provider's catalog for its family (BB_SPAWN_ALLOW_MODEL=<id>
# admits one older release). A launch with BB_THREAD_ID unset, empty, or blank is refused. Every other command runs unchanged.
self_dir=${shellQuote(selfDir)}
plugin_id=${shellQuote(pluginId)}
guard_trim() {
  gt_v=$1
  gt_v=\${gt_v#"\${gt_v%%[![:space:]]*}"}
  gt_v=\${gt_v%"\${gt_v##*[![:space:]]}"}
}
real=\${${REAL_CLI_ENV}:-}
if [ -z "$real" ] || [ ! -f "$real" ] || [ ! -x "$real" ] || [ "$real" = "$self_dir/bb" ] || [ "$real" -ef "$0" ]; then
  real=
  saved_ifs=$IFS
  IFS=:
  set -f
  for dir in $PATH; do
    [ -n "$dir" ] && [ "$dir" != "$self_dir" ] || continue
    [ -f "$dir/bb" ] && [ -x "$dir/bb" ] || continue
    [ "$dir/bb" -ef "$0" ] && continue
    real=$dir/bb
    break
  done
  set +f
  IFS=$saved_ifs
fi
if [ -z "$real" ]; then
  echo "bb: the Bots Sidebar wrapper could not find the bb CLI (${REAL_CLI_ENV} is unset and no other bb is on PATH)" >&2
  exit 127
fi
spawning=
forking=
bots_new=
cmd_skip=0
case "\${1:-} \${2:-}" in
  "thread spawn"|"thread create"|"thread new"|"threads spawn"|"threads create"|"threads new")
    spawning=1
    cmd_skip=2
    ;;
  "thread fork"|"threads fork")
    forking=1
    cmd_skip=2
    ;;
esac
case "\${1:-} \${2:-} \${3:-}" in
  "bots thread new")
    bots_new=1
    cmd_skip=3
    ;;
esac
if [ "\${1:-}" = plugin ] || [ "\${1:-}" = plugins ]; then
  if [ "\${2:-}" = run ] && [ "\${3:-}" = "$plugin_id" ] && [ "\${4:-}" = thread ] && [ "\${5:-}" = new ]; then
    bots_new=1
    cmd_skip=5
  fi
fi
checking=
if [ -n "$spawning" ] || [ -n "$bots_new" ]; then
  checking=1
fi
help=
if [ "$cmd_skip" -gt 0 ]; then
  h_idx=0
  h_prev=
  for arg do
    h_idx=$((h_idx + 1))
    [ "$h_idx" -le "$cmd_skip" ] && continue
    if [ -n "$h_prev" ]; then
      h_prev=
      continue
    fi
    case $arg in
      --) break ;;
      -h|--help) help=1; break ;;
      *)
        if [ -n "$spawning" ]; then
          case $arg in ${SPAWN_VALUE_FLAGS.join("|")}) h_prev=1 ;; esac
        elif [ -n "$forking" ]; then
          case $arg in ${FORK_VALUE_FLAGS.join("|")}) h_prev=1 ;; esac
        elif [ -n "$bots_new" ]; then
          case $arg in ${BOTS_THREAD_NEW_VALUE_FLAGS.join("|")}) h_prev=1 ;; esac
        fi
        ;;
    esac
  done
fi
guard_trim "\${BB_THREAD_ID:-}"
guard_thread_id=$gt_v
if [ -n "$checking" ] && [ -z "$help" ] && [ -z "$guard_thread_id" ]; then
  echo "bb: this bot thread's BB_THREAD_ID is unset, so the launch is refused. Keep BB_THREAD_ID; to start a top-level thread on purpose, set ${ALLOW_UNPARENTED_ENV}=1." >&2
  exit 2
fi
guard_trim "\${${DELEGATE_WORKERS_ENV}:-}"
guard_delegate=$gt_v
if [ -n "$guard_delegate" ] && [ -z "$help" ]; then
  if [ -n "$spawning" ] || [ -n "$forking" ] || [ -n "$bots_new" ]; then
    printf 'This bot delegates worker launches. Send the work with bb bots message %s "<brief>".\\n' "$guard_delegate" >&2
    exit 2
  fi
fi
${modelGuardShell()}if [ -n "$checking" ] && [ -z "$help" ]; then
  model_guard "$@" || exit $?
fi
${skillsGuardShell()}if [ -n "$spawning" ] && [ -z "$help" ] && [ "\${${ALLOW_UNPARENTED_ENV}:-}" != 1 ]; then
  group=$1
  sub=$2
  shift 2
  has_parent_self=
  parent_thread=
  p_prev=
  for arg do
    if [ -n "$p_prev" ]; then
      [ "$p_prev" = --parent-thread ] && parent_thread=$arg
      p_prev=
      continue
    fi
    case $arg in
      --) break ;;
      --parent-self) has_parent_self=1 ;;
      --parent-thread) p_prev=--parent-thread ;;
      --parent-thread=*) parent_thread=\${arg#--parent-thread=} ;;
      ${SPAWN_NON_PARENT_VALUE_FLAGS.join("|")}) p_prev=skip ;;
    esac
  done
  guard_trim "$parent_thread"
  if [ -z "$has_parent_self" ] && [ -z "$gt_v" ]; then
    set -- "$group" "$sub" --parent-self "$@"
  else
    set -- "$group" "$sub" "$@"
  fi
fi
BB_CLI=$real
BB_CLI_REEXEC=1
export BB_CLI BB_CLI_REEXEC
if [ -n "$skills_stdin" ]; then
  printf '%s' "$skills_brief" | "$real" "$@"
  exit $?
fi
exec "$real" "$@"
`;
}
