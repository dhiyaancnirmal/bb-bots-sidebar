// The skills check in the `bb` wrapper bot threads run (lib/spawn-guard-script.ts). A worker a bot or one of
// its agents starts with `bb thread spawn|create|new` must be told which skills to load: its brief needs a
// `Skills: a, b` line (or a `## Skills` section) naming skills BB knows. On 2026-12-07, 12 of 126 Kyber and
// Pebble worker briefs named any skill and none named a design or pstack skill, so workers built UI without
// the skills written for it. The worker itself sees every skill on its host (lib/provider-skill-homes.ts).
//
// The check only reads the brief: argv is never rewritten, and a brief on stdin (`--prompt-file -`) is
// buffered and piped to the real CLI unchanged. It refuses (exit 2) a brief with no Skills line, or one
// naming a skill the worker's project lacks (`bb skill list`, for the spawn's --project, else the caller's). When the catalog cannot be read in time, it warns and lets the
// spawn go ahead. --help, a spawn with no prompt (BB refuses it) and an unreadable prompt file pass through.

/** Prints `@` for each Skills line or section, then each skill name it names, once, lowercased. */
export const SKILL_LINE_AWK = String.raw`
function items(text,   n, i, parts, item, name) {
  gsub(/\([^)]*\)/, " ", text)
  gsub(/[ \t]and[ \t]/, ",", text)
  n = split(text, parts, "[,;/+]")
  for (i = 1; i <= n; i++) {
    item = parts[i]
    gsub(/[*` + "`" + String.raw`]/, "", item)
    sub(/^[ \t]*([-*+]|[0-9]+[.)])?[ \t]*/, "", item)
    item = tolower(item)
    if (match(item, /^[a-z0-9][a-z0-9_.:-]*/)) {
      name = substr(item, 1, RLENGTH)
      sub(/[.:]+$/, "", name)
      if (name != "" && !(name in seen)) { seen[name] = 1; print name }
    }
  }
}
{
  line = $0
  low = tolower(line)
  # Fenced code (an example or a log the brief quotes) is never the worker's Skills line.
  if (low ~ /^[ \t]*(` + "```" + String.raw`|~~~)/) { fenced = !fenced; next }
  if (fenced) next
  if (section) {
    # A section is its first paragraph plus any list items; prose after a blank line
    # ("Load each skill...") names none. task-skills reads tasks the same way.
    if (low ~ /^ ? ? ?#/) section = 0
    else {
      if (low ~ /^[ \t]*$/) { if (got) after = 1 }
      else if (low ~ /^[ \t]*([-*+]|[0-9]+[.)])[ \t]/ || !after) { items(line); got = 1 }
      next
    }
  }
  if (low ~ /^ ? ? ?#+[ \t]*(required[ \t]+)?skills[ \t]*:?[ \t]*$/) { print "@"; section = 1; got = 0; after = 0; next }
  if (match(low, /^[ \t]*([-*][ \t]+)?(\*\*)?(required[ \t]+)?skills(\*\*)?[ \t]*:(\*\*)?[ \t]*[^ \t]/)) {
    print "@"
    items(substr(line, RLENGTH))
  }
}
`;

/** Every skill name in `bb skill list --json`, lowercased, without a plugin prefix (`bb-global-skills:tasks` is `tasks`). */
export const CATALOG_NAMES_AWK = String.raw`
{
  s = $0
  while (match(s, /"name"[ \t]*:[ \t]*"[^"]*"/)) {
    t = substr(s, RSTART, RLENGTH)
    s = substr(s, RSTART + RLENGTH)
    sub(/^"name"[ \t]*:[ \t]*"/, "", t)
    sub(/"$/, "", t)
    n = split(tolower(t), p, ":")
    print p[n]
  }
}
`;

/** Seconds the catalog lookup may take before the spawn goes ahead unchecked. */
export const CATALOG_TIMEOUT_SECONDS = 5;

/** `bb thread spawn` flags, besides --prompt, --prompt-file and --project, that take the next argument as their value. */
const VALUE_FLAGS = [
  "--title", "--provider", "--model", "--reasoning-level", "--service-tier", "--option", "--permission-mode",
  "--machine", "--host", "--new-machine", "--machine-inputs", "--environment", "--new-environment",
  "--environment-provider", "--environment-inputs", "--base-branch", "--parent-thread", "--parent-notifications",
  "--lifecycle-owner-thread", "--file", "--image", "--section", "--visibility", "--send-at", "--origin-kind",
  "--source-thread", "--source-seq-end",
];

function shellQuote(value: string) {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

/**
 * The shell that runs for a spawn from a bot thread, before the parent is added. `$real` is the real CLI.
 * Sets `skills_stdin` and `skills_brief` when it buffered stdin, which the wrapper then pipes to the real CLI.
 */
export function skillsGuardShell(): string {
  return `skills_stdin=
skills_brief=
if [ -n "$spawning" ] && [ -n "\${BB_THREAD_ID:-}" ]; then
  skills_help=
  skills_kind=
  skills_value=
  skills_project=
  skills_prev=
  for arg do
    # A flag's value is only ever a value: a --title of "--prompt=x" is not the brief.
    if [ -n "$skills_prev" ]; then
      case $skills_prev in
        --prompt) skills_kind=text; skills_value=$arg ;;
        --prompt-file) skills_kind=file; skills_value=$arg ;;
        --project) skills_project=$arg ;;
      esac
      skills_prev=
      continue
    fi
    case $arg in
      --) break ;;
      -h|--help) skills_help=1; break ;;
      --prompt|--prompt-file|--project|${VALUE_FLAGS.join("|")}) skills_prev=$arg ;;
      --prompt=*) skills_kind=text; skills_value=\${arg#--prompt=} ;;
      --prompt-file=*) skills_kind=file; skills_value=\${arg#--prompt-file=} ;;
      --project=*) skills_project=\${arg#--project=} ;;
    esac
  done
  skills_check=
  if [ -z "$skills_help" ]; then
    case $skills_kind in
      text) skills_brief=$skills_value; skills_check=1 ;;
      file)
        # A terminal on stdin means the caller forgot the pipe: let BB say so instead of waiting on it.
        if [ "$skills_value" = - ] && [ -t 0 ]; then
          :
        elif [ "$skills_value" = - ]; then
          skills_brief=$(cat; printf x)
          skills_brief=\${skills_brief%x}
          skills_stdin=1
          skills_check=1
        elif [ -f "$skills_value" ] && [ -r "$skills_value" ]; then
          skills_brief=$(cat -- "$skills_value"; printf x)
          skills_brief=\${skills_brief%x}
          skills_check=1
        fi
        ;;
    esac
  fi
  if [ -n "$skills_check" ]; then
    skills_names=$(printf '%s\\n' "$skills_brief" | awk ${shellQuote(SKILL_LINE_AWK)})
    case $skills_names in
      @*) ;;
      *)
        {
          echo "bb: this worker brief names no skills. Add a line such as"
          echo "  Skills: worker, principle-prove-it-works"
          echo "naming each skill the worker must load before the work it governs, with exact names from \\\`bb skill list\\\`."
          if [ -r "\${HOME:-}/.agents/skill-routing.md" ]; then
            echo "~/.agents/skill-routing.md maps kinds of work to skills; ~/.agents/bin/skill-route <kind>... prints the line."
          fi
        } >&2
        exit 2
        ;;
    esac
    skills_wanted=$(printf '%s\\n' "$skills_names" | sed '/^@$/d')
    if [ -z "$skills_wanted" ]; then
      echo "bb: the brief's Skills line names no skill. List exact names from \\\`bb skill list\\\`, such as Skills: worker, principle-prove-it-works" >&2
      exit 2
    fi
    # The lookup writes to a file, not a pipe, so a killed CLI's children cannot hold the wrapper open.
    skills_catalog=
    skills_file=$(mktemp "\${TMPDIR:-/tmp}/bb-skills.XXXXXX" 2>/dev/null) || skills_file=
    if [ -n "$skills_file" ]; then
      # The worker's skills are its own project's: a spawn into --project <other> is checked against that catalog.
      if [ -n "$skills_project" ]; then
        BB_CLI=$real BB_CLI_REEXEC=1 "$real" skill list --project "$skills_project" --json >"$skills_file" 2>/dev/null </dev/null &
      else
        BB_CLI=$real BB_CLI_REEXEC=1 "$real" skill list --json >"$skills_file" 2>/dev/null </dev/null &
      fi
      skills_pid=$!
      ( sleep ${CATALOG_TIMEOUT_SECONDS}; kill "$skills_pid" ) >/dev/null 2>&1 </dev/null &
      skills_dog=$!
      if wait "$skills_pid"; then
        skills_catalog=$(awk ${shellQuote(CATALOG_NAMES_AWK)} "$skills_file")
      fi
      { kill "$skills_dog"; wait "$skills_dog"; } >/dev/null 2>&1
      rm -f "$skills_file"
    fi
    if [ -z "$skills_catalog" ]; then
      echo "bb: could not read the skill catalog (bb skill list), so the brief's skill names were not checked" >&2
    else
      skills_unknown=
      for skills_name in $skills_wanted; do
        skills_short=\${skills_name##*:}
        case "
$skills_catalog
" in
          *"
$skills_short
"*) ;;
          *) skills_unknown="$skills_unknown $skills_name" ;;
        esac
      done
      if [ -n "$skills_unknown" ]; then
        echo "bb: the brief's Skills line names skills BB does not have:$skills_unknown. Use exact names from \\\`bb skill list\\\`." >&2
        exit 2
      fi
    fi
  fi
fi
`;
}
