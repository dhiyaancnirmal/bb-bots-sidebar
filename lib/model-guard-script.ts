import { BOTS_THREAD_NEW_VALUE_FLAGS, SPAWN_VALUE_FLAGS } from "./skills-guard-script";

// The model check in the `bb` wrapper bot threads run (lib/spawn-guard-script.ts). A guarded
// `bb thread spawn|create|new` or `bb bots thread new` that names both --provider and --model asks the
// real CLI for that provider's catalog (`bb provider models <provider> --json`, with the launch's
// --machine/--host/--environment/--project) and refuses, with exit 2:
//
// - a model the catalog does not list, naming the IDs of its family (else the start of the list);
// - an older release when the catalog has a newer one in the same family (claude-opus-5 next to
//   claude-opus-5-5, gpt-6.1-sol next to gpt-6.2-sol), naming the newest. BB_SPAWN_ALLOW_MODEL set to
//   the exact ID lets that one release through (Dhiyaan asked for it); it never admits an unknown ID.
//
// A family is the ID with its one run of version numbers taken out: claude-opus-5-5 and claude-opus-5
// are claude-opus-#, gpt-6.2-sol and gpt-6.1-sol are gpt-#-sol, swe-2-1-medium is swe-#-medium. Date
// snapshots (8+ digits) are ignored. An ID with no version run, or more than one (Devin fusion slugs),
// is its own family, so only the catalog check applies to it.
//
// The check fails open: a catalog that cannot be read within the timeout, a non-zero exit, an empty
// list or output that is not a complete JSON array of objects with ids lets the launch through with one
// warning line on stderr. No --model, or no --provider, means no check.
//
// The catalog is read from the launch's machine: --machine/--host, else --environment, else (a spawn
// in the caller's own project, which BB puts on the caller's machine) the caller's BB_ENVIRONMENT_ID.
// A Switchable ID (harness::model) missing from its catalog only gets the age check, since that catalog
// leaves out any harness whose discovery failed.

/** Set to the exact model ID to launch an older release in its family. */
export const ALLOW_MODEL_ENV = "BB_SPAWN_ALLOW_MODEL";
/** Seconds to wait for the catalog (default 5). For tests. */
export const CATALOG_TIMEOUT_ENV = "BB_SPAWN_GUARD_CATALOG_TIMEOUT";
export const CATALOG_TIMEOUT_SECONDS = 5;

/**
 * Reads `bb provider models <provider> --json` and prints `ok`, `error`, or `refuse <message>` for
 * ENVIRON["mg_model"]. Strict POSIX awk (tested with gawk --posix, mawk, BusyBox and Apple's awk 20200816); no single quotes, so
 * the shell can quote it whole.
 */
export const MODEL_CATALOG_AWK = String.raw`
function family(id,    t, n, i, runs, inrun, key, ver) {
  n = split(id, t, "[-.]")
  key = ""; ver = ""; runs = 0; inrun = 0
  for (i = 1; i <= n; i++) {
    if (t[i] ~ /^[0-9]+$/) {
      if (length(t[i]) >= 8) continue
      if (!inrun) { runs++; inrun = 1; key = key (key == "" ? "" : "-") "#" }
      ver = ver (ver == "" ? "" : ".") (t[i] + 0)
    } else {
      inrun = 0
      key = key (key == "" ? "" : "-") t[i]
    }
  }
  if (runs != 1) { FKEY = "=" id; FVER = ""; return }
  FKEY = key; FVER = ver
}
function newer(a, b,    x, y, nx, ny, i, m, p, q) {
  nx = split(a, x, "."); ny = split(b, y, ".")
  m = nx > ny ? nx : ny
  for (i = 1; i <= m; i++) {
    p = i <= nx ? x[i] + 0 : 0
    q = i <= ny ? y[i] + 0 : 0
    if (p != q) return p > q
  }
  return 0
}
function see() { return " See the catalog: " ENVIRON["mg_see"] }
BEGIN { depth = 0; instr = 0; esc = 0; closed = 0; bad = 0; n = 0; want = 0; last = "" }
{
  len = length($0)
  for (i = 1; i <= len; i++) {
    c = substr($0, i, 1)
    if (instr) {
      if (esc) { esc = 0; str = str c }
      else if (c == "\\") esc = 1
      else if (c == "\"") {
        instr = 0
        if (depth == 2 && want) { ids[++n] = str; hasid = 1; want = 0 }
        else last = str
      }
      else str = str c
      continue
    }
    if (c == " " || c == "\t" || c == "\r") continue
    if (closed || (depth == 0 && c != "[")) { bad = 1; continue }
    if (c == "\"") { instr = 1; str = ""; continue }
    if (c == "[" || c == "{") {
      kind[++depth] = c
      if (depth == 2) { if (c != "{") bad = 1; hasid = 0 }
      want = 0
      continue
    }
    if (c == "]" || c == "}") {
      if ((c == "]") != (kind[depth] == "[")) bad = 1
      if (depth == 2 && !hasid) bad = 1
      if (--depth == 0) closed = 1
      want = 0
      continue
    }
    if (c == ":") { want = depth == 2 && last == "id"; continue }
    want = 0
  }
}
END {
  if (bad || !closed || instr || n == 0) { print "error"; exit }
  m = ENVIRON["mg_model"]; p = ENVIRON["mg_provider"]
  found = 0
  for (i = 1; i <= n; i++) if (ids[i] == m) found = 1
  family(m); mkey = FKEY; mver = FVER
  best = ""; bestver = ""; count = 0
  for (i = 1; i <= n; i++) {
    family(ids[i])
    if (mver == "" || FKEY != mkey) continue
    same[++count] = ids[i]
    if (best == "" || newer(FVER, bestver)) { best = ids[i]; bestver = FVER }
  }
  # Switchable (harness::model) catalogs are best effort: a harness whose discovery failed, or that lists
  # only aliases on a machine, is missing from them. So an ID not listed there is only checked for age.
  is_switchable = (p == "bots-switchable" && index(m, "::") > 0)
  if (!found && is_switchable && (count == 0 || !newer(bestver, mver))) { print "ok"; exit }
  if (found || is_switchable) {
    if (mver == "" || m == ENVIRON["mg_allow"] || !newer(bestver, mver)) print "ok"
    else print "refuse bb: " m " is an older " p " release. The newest in its family is " best ": use --model " best ". Only if Dhiyaan explicitly asked for " m ", rerun with BB_SPAWN_ALLOW_MODEL=" m "."
    exit
  }
  if (count > 0) {
    out = ""
    for (i = 1; i <= count; i++) if (same[i] != best) out = out ", " same[i]
    print "refuse bb: " p " has no model " m ". The newest in its family is " best (out == "" ? "" : " (also listed: " substr(out, 3) ")") ": use --model " best "." see()
    exit
  }
  out = ""
  for (i = 1; i <= n && i <= 12; i++) out = out (i > 1 ? ", " : "") ids[i]
  if (n > 12) out = out ", ... (" n " in all)"
  print "refuse bb: " p " has no model " m ". Its models: " out "." see()
}
`;

const CAPTURED_MODEL_FLAGS = new Set([
  "--provider", "--model", "--machine", "--host", "--environment", "--project", "--parent-thread",
]);
const SKIPPED_MODEL_FLAGS = [...new Set([...SPAWN_VALUE_FLAGS, ...BOTS_THREAD_NEW_VALUE_FLAGS])]
  .filter((flag) => !CAPTURED_MODEL_FLAGS.has(flag));

/**
 * The shell function `model_guard "$@"`: returns 2 after printing the refusal, else 0. It needs $real
 * (the real CLI), $cmd_skip, $bots_new, and `guard_trim`. Its variables are prefixed mg_ so they never
 * clobber the wrapper's own.
 */
export function modelGuardShell(): string {
  return `model_guard() {
  mg_provider= mg_model= mg_machine= mg_host= mg_env= mg_project= mg_want= mg_parent= mg_parent_self=
  mg_idx=0
  for mg_arg do
    mg_idx=$((mg_idx + 1))
    [ "$mg_idx" -le "\${cmd_skip:-0}" ] && continue
    if [ -n "$mg_want" ]; then
      case $mg_want in
        provider) mg_provider=$mg_arg ;;
        model) mg_model=$mg_arg ;;
        machine) mg_machine=$mg_arg ;;
        host) mg_host=$mg_arg ;;
        environment) mg_env=$mg_arg ;;
        project) mg_project=$mg_arg ;;
        parent-thread) mg_parent=$mg_arg ;;
      esac
      mg_want=
      continue
    fi
    case $mg_arg in
      --) break ;;
      -h|--help) return 0 ;;
      --provider|--model|--machine|--host|--environment|--project|--parent-thread) mg_want=\${mg_arg#--} ;;
      ${SKIPPED_MODEL_FLAGS.join("|")}) mg_want=skip ;;
      --provider=*) mg_provider=\${mg_arg#*=} ;;
      --model=*) mg_model=\${mg_arg#*=} ;;
      --machine=*) mg_machine=\${mg_arg#*=} ;;
      --host=*) mg_host=\${mg_arg#*=} ;;
      --environment=*) mg_env=\${mg_arg#*=} ;;
      --project=*) mg_project=\${mg_arg#*=} ;;
      --parent-thread=*) mg_parent=\${mg_arg#*=} ;;
      --parent-self) mg_parent_self=1 ;;
    esac
  done
  guard_trim "$mg_provider"; mg_provider=$gt_v
  guard_trim "$mg_machine"; mg_machine=$gt_v
  guard_trim "$mg_host"; mg_host=$gt_v
  guard_trim "$mg_env"; mg_env=$gt_v
  guard_trim "$mg_project"; mg_project=$gt_v
  guard_trim "$mg_parent"; mg_parent=$gt_v
  if [ -z "$mg_parent" ] && [ -n "$mg_parent_self" ]; then
    mg_parent=$guard_thread_id
  fi
  [ -n "$mg_provider" ] && [ -n "$mg_model" ] || return 0
  # Read the catalog of the machine the launch will run on. An existing environment selects it (and the
  # catalog command refuses --project next to it). A spawn with no machine, in the caller's own project
  # and parented to the caller (the wrapper adds --parent-self), lands on the caller's machine, so read
  # the caller's environment then. Anything else keeps BB's default lookup.
  if [ -n "$mg_env" ]; then
    mg_project=
  elif [ -z "$mg_machine$mg_host" ] && [ -z "\${bots_new:-}" ] && [ -n "\${BB_ENVIRONMENT_ID:-}" ] \\
    && { [ -z "$mg_project" ] || [ "$mg_project" = "\${BB_PROJECT_ID:-}" ]; } \\
    && { [ "$mg_parent" = "$guard_thread_id" ] || { [ -z "$mg_parent" ] && [ "\${BB_ALLOW_UNPARENTED:-}" != 1 ]; }; }; then
    mg_env=$BB_ENVIRONMENT_ID mg_project=
  fi
  set -- provider models "$mg_provider"
  mg_see="bb provider models $mg_provider"
  if [ -n "$mg_machine" ]; then set -- "$@" --machine "$mg_machine"; mg_see="$mg_see --machine $mg_machine"; fi
  if [ -n "$mg_host" ]; then set -- "$@" --host "$mg_host"; mg_see="$mg_see --host $mg_host"; fi
  if [ -n "$mg_env" ]; then set -- "$@" --environment "$mg_env"; mg_see="$mg_see --environment $mg_env"; fi
  if [ -n "$mg_project" ]; then set -- "$@" --project "$mg_project"; mg_see="$mg_see --project $mg_project"; fi
  set -- "$@" --json
  mg_secs=\${${CATALOG_TIMEOUT_ENV}:-${CATALOG_TIMEOUT_SECONDS}}
  case $mg_secs in ''|*[!0-9]*) mg_secs=${CATALOG_TIMEOUT_SECONDS} ;; esac
  mg_verdict=
  if mg_dir=$(mktemp -d "\${TMPDIR:-/tmp}/bb-model-guard.XXXXXX" 2>/dev/null) && [ -n "$mg_dir" ]; then
    # The lookup runs in the background with a watchdog, since macOS has no timeout(1). Everything here
    # has stdio on /dev/null, so nothing left behind holds the caller's stdout or stdin.
    (
      BB_CLI=$real BB_CLI_REEXEC=1 "$real" "$@" >"$mg_dir/catalog" &
      mg_pid=$!
      (
        trap 'kill "$mg_sleep"; exit 0' TERM
        sleep "$mg_secs" &
        mg_sleep=$!
        wait "$mg_sleep"
        kill "$mg_pid"
      ) &
      mg_watch=$!
      wait "$mg_pid"
      mg_status=$?
      kill "$mg_watch"
      wait "$mg_watch"
      exit "$mg_status"
    ) </dev/null >/dev/null 2>&1 \\
      && mg_verdict=$(mg_model=$mg_model mg_provider=$mg_provider mg_see=$mg_see mg_allow=\${${ALLOW_MODEL_ENV}:-} LC_ALL=C \\
        awk '${MODEL_CATALOG_AWK}' "$mg_dir/catalog" 2>/dev/null)
    rm -rf "$mg_dir"
  fi
  case $mg_verdict in
    ok) return 0 ;;
    "refuse "*) printf '%s\\n' "\${mg_verdict#refuse }" >&2; return 2 ;;
  esac
  printf 'bb: could not read the %s model catalog, so --model %s was not checked; starting anyway.\\n' "$mg_provider" "$mg_model" >&2
  return 0
}
`;
}
