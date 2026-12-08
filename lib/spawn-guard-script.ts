import { modelGuardShell } from "./model-guard-script";
import { skillsGuardShell } from "./skills-guard-script";

// The `bb` a bot's thread runs. A bot conversation, and every agent below it, starts with
// BB_CLI pointing at this script. Every official `bb` entrypoint re-execs to $BB_CLI when it is not
// itself, so the agent's `bb`, `"$BB_CLI"` and a `bb` from any other folder on PATH all land here.
//
// `bb thread spawn` (and its spellings `create` and `new`, under `thread` or `threads`) gets
// --parent-self when it names no parent, so a thread a
// bot starts sits under it instead of at the top level. An explicit --parent-self or --parent-thread
// is left alone (a deliberate handoff), as are --help/-h and BB_ALLOW_UNPARENTED=1. BB defaults
// --parent-notifications to auto, so nothing else is added. Every other command, and stdin, stdout,
// stderr and the exit code, pass straight through: the script only rewrites argv and execs.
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
// Only a bot's threads run this script, so a launch reaching it with BB_THREAD_ID unset or empty is a bot
// that took its own thread ID away (`env -u BB_THREAD_ID bb thread spawn ...`), which would skip every
// check below and start a top-level thread. That launch is refused (2026-12-07: thr_fasn4697uf did this).

/** The env var that carries the host daemon's real `bb` to the script. */
export const REAL_CLI_ENV = "BB_BOT_REAL_CLI";
/** Set to 1 to let one command start a top-level thread from a bot. */
export const ALLOW_UNPARENTED_ENV = "BB_ALLOW_UNPARENTED";
/** Source bots with this value send the brief to the named bot ID. */
export const DELEGATE_WORKERS_ENV = "BB_BOT_WORKER_DELEGATE";

function shellQuote(value: string) {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

export function spawnGuardScript({ selfDir }: { selfDir: string }): string {
  return `#!/bin/sh
# Written by the Bots Sidebar plugin. It is rewritten on every bot turn, so edits do not last.
# Bot threads run with BB_CLI pointing here: \`bb thread spawn|create|new\` (or \`bb threads ...\`)
# gets --parent-self unless they already name a parent, ask for help, or ${ALLOW_UNPARENTED_ENV}=1 is set.
# Its brief must name the worker's skills (a Skills: line). A launch naming --provider and --model is
# refused when the model is not the newest in the provider's catalog for its family (BB_SPAWN_ALLOW_MODEL=<id>
# admits one older release). A launch with BB_THREAD_ID unset or empty is refused. Every other command runs unchanged.
self_dir=${shellQuote(selfDir)}
real=\${${REAL_CLI_ENV}:-}
if [ -z "$real" ] || [ -d "$real" ] || [ ! -x "$real" ] || [ "$real" = "$self_dir/bb" ] || [ "$real" -ef "$0" ]; then
  real=
  saved_ifs=$IFS
  IFS=:
  set -f
  for dir in $PATH; do
    [ -n "$dir" ] && [ "$dir" != "$self_dir" ] || continue
    [ -x "$dir/bb" ] && [ ! -d "$dir/bb" ] || continue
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
case "\${1:-} \${2:-}" in
  "thread spawn"|"thread create"|"thread new"|"threads spawn"|"threads create"|"threads new") spawning=1 ;;
  *) spawning= ;;
esac
checking=$spawning
case "\${1:-} \${2:-} \${3:-}" in
  "bots thread new") checking=1 ;;
esac
help=
for arg do
  case $arg in
    --) break ;;
    -h|--help) help=1; break ;;
  esac
done
if [ -n "$checking" ] && [ -z "$help" ] && [ -z "\${BB_THREAD_ID:-}" ]; then
  echo "bb: this bot thread's BB_THREAD_ID is unset, so the launch is refused. Keep BB_THREAD_ID; to start a top-level thread on purpose, set ${ALLOW_UNPARENTED_ENV}=1." >&2
  exit 2
fi
if [ -n "\${${DELEGATE_WORKERS_ENV}:-}" ] && [ -z "$help" ]; then
  case "\${1:-} \${2:-} \${3:-}" in
    "thread fork "*|"threads fork "*|"bots thread new") restricted=1 ;;
    *) restricted=$spawning ;;
  esac
  if [ -n "$restricted" ]; then
    printf 'This bot delegates worker launches. Send the work with bb bots message %s "<brief>".\\n' "$${DELEGATE_WORKERS_ENV}" >&2
    exit 2
  fi
fi
${modelGuardShell()}if [ -n "$checking" ]; then
  model_guard "$@" || exit $?
fi
${skillsGuardShell()}if [ -n "$spawning" ] && [ "\${${ALLOW_UNPARENTED_ENV}:-}" != 1 ]; then
  group=$1
  sub=$2
  shift 2
  inject=1
  for arg do
    case $arg in
      --) break ;;
      --parent-self|--parent-thread|--parent-thread=*|-h|--help) inject= ; break ;;
    esac
  done
  if [ -n "$inject" ]; then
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
