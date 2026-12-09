// The skills check in the `bb` wrapper bot threads run (lib/spawn-guard-script.ts). A worker a bot or one of
// its agents starts with `bb thread spawn|create|new` must be told which skills to load: its brief needs a
// `Skills: a, b` line (or a `## Skills` section) naming skills BB knows. On 2026-12-07, 12 of 126 Kyber and
// Pebble worker briefs named any skill and none named a design or pstack skill, so workers built UI without
// the skills written for it. The worker itself sees every skill on its host (lib/provider-skill-homes.ts).
//
// The check only reads the brief: argv is never rewritten, and a brief on stdin (`--prompt-file -` or
// `/dev/stdin`) is buffered and piped to the real CLI unchanged. It refuses (exit 2) a brief with no Skills line,
// one naming a skill the worker's project lacks (`bb skill list`, for the spawn's --project, else the caller's),
// or a non-regular `--prompt-file` such as a FIFO / process substitution. When the catalog cannot be read in
// time, it warns and lets the spawn go ahead. --help, a spawn with no prompt (BB refuses it) and a missing or
// unreadable regular prompt file pass through.

/** Every `bb thread spawn|create|new` flag (BB 0.51.0) that takes the next argument as its value. */
export const SPAWN_VALUE_FLAGS: readonly string[] = [
  "--prompt", "--prompt-file", "--project",
  "--title", "--provider", "--model", "--reasoning-level", "--service-tier", "--option", "--permission-mode",
  "--machine", "--host", "--new-machine", "--machine-inputs", "--environment", "--new-environment",
  "--environment-provider", "--environment-inputs", "--base-branch", "--parent-thread", "--parent-notifications",
  "--lifecycle-owner-thread", "--file", "--image", "--section", "--visibility", "--send-at", "--origin-kind",
  "--source-thread", "--source-seq-end",
];

/** Every `bb thread fork` flag (BB 0.51.0) that takes the next argument as its value. */
export const FORK_VALUE_FLAGS: readonly string[] = [
  "--lifecycle-owner-thread", "--prompt", "--prompt-file", "--title", "--source-seq-end",
  "--environment", "--new-environment", "--base-branch", "--permission-mode", "--visibility",
  "--agent-context-seed", "--file", "--image",
];

/** Every `bb bots thread new` flag that takes the next argument as its value. */
export const BOTS_THREAD_NEW_VALUE_FLAGS: readonly string[] = [
  "--project", "--machine", "--base-branch", "--title", "--provider", "--model",
  "--reasoning-level", "--prompt", "--prompt-file",
];

import { PRESET_NAME_MAX_LENGTH } from "../host-contract";

export interface ParsedPromptSkills {
  hasSkillsDeclaration: boolean;
  skills: string[];
}

const OPEN_FENCE_RE = /^[ \t]*(`{3,}|~{3,})/;
const CLOSE_FENCE_RE = /^[ \t]*(`{3,}|~{3,})[ \t]*$/;
const SKILLS_HEADING_RE = /^ {0,3}#+[ \t]*(?:required[ \t]+)?skills[ \t]*:?[ \t]*$/;
const ANY_HEADING_RE = /^ {0,3}#/;
const LIST_ITEM_RE = /^[ \t]*(?:[-*+]|[0-9]+[.)])[ \t]/;
const ITEM_LIST_PREFIX_RE = /^[ \t]*(?:[-*+]|[0-9]+[.)])?[ \t]*/;
const ITEM_TOKEN_RE = /^[a-z0-9][a-z0-9_.:-]*/;
const INLINE_SKILLS_RE = /^[ \t]*(?:[-*][ \t]+)?(?:\*\*)?(?:required[ \t]+)?skills(?:\*\*)?[ \t]*:(?:\*\*)?[ \t]*([^ \t])/;
const INLINE_PRESET_RE = /^[ \t]*(?:[-*][ \t]+)?(?:\*\*)?(?:worker[ \t]+)?preset(?:\*\*)?[ \t]*:(?:\*\*)?[ \t]*(?:`([a-z0-9][a-z0-9_-]*)`|([a-z0-9][a-z0-9_-]*))[ \t]*$/;

function asciiLower(text: string): string {
  return text.replace(/[A-Z]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) + 32));
}

function stepFence(line: string, state: { char: string; length: number } | null): { next: { char: string; length: number } | null; skip: boolean } {
  if (!state) {
    const open = OPEN_FENCE_RE.exec(line);
    if (open) {
      const seq = open[1]!;
      const rest = line.slice(open[0].length);
      const ch = seq[0]!;
      if (ch !== "`" || !rest.includes("`")) {
        return { next: { char: ch, length: seq.length }, skip: true };
      }
    }
    return { next: null, skip: false };
  }
  const close = CLOSE_FENCE_RE.exec(line);
  if (close) {
    const seq = close[1]!;
    if (seq[0] === state.char && seq.length >= state.length) {
      return { next: null, skip: true };
    }
  }
  return { next: state, skip: true };
}

/** Linear-time equivalent of awk `gsub(/\([^)]*\)/, " ", text)` (avoids O(n^2) backtracking on unclosed `(`). */
function stripParentheticals(text: string): string {
  let open = text.indexOf("(");
  if (open === -1) return text;
  let out = "";
  let cursor = 0;
  while (open !== -1) {
    const close = text.indexOf(")", open + 1);
    if (close === -1) break;
    out += `${text.slice(cursor, open)} `;
    cursor = close + 1;
    open = text.indexOf("(", cursor);
  }
  return out + text.slice(cursor);
}

/** Linear-time equivalent of awk `sub(/[.:]+$/, "", name)`. */
function trimTrailingDotsAndColons(value: string): string {
  let end = value.length;
  while (end > 0) {
    const ch = value.charCodeAt(end - 1);
    if (ch !== 46 && ch !== 58) break; // '.' or ':'
    end -= 1;
  }
  return end === value.length ? value : value.slice(0, end);
}

function parseSkillItems(text: string, seen: Set<string>, out: string[]): void {
  const cleaned = stripParentheticals(text).replace(/[ \t]and[ \t]/g, ",");
  for (const part of cleaned.split(/[,;/+]/)) {
    const item = asciiLower(part.replace(/[*`]/g, "").replace(ITEM_LIST_PREFIX_RE, ""));
    const match = ITEM_TOKEN_RE.exec(item);
    if (!match) continue;
    const name = trimTrailingDotsAndColons(match[0]);
    if (name && !seen.has(name)) {
      seen.add(name);
      out.push(name);
    }
  }
}

/**
 * TypeScript parser matching `SKILL_LINE_AWK` CommonMark-aware semantics:
 * ignores backtick/tilde fenced code blocks (matching fence char and minimum length),
 * supports inline `Skills:` / `Required skills:` lines (with optional bullet/bold/backticks)
 * and `## Skills` / `## Required skills` sections, and returns lowercased deduplicated tokens.
 */
export function parsePromptSkills(prompt: string): ParsedPromptSkills {
  let fence: { char: string; length: number } | null = null;
  let section = false;
  let got = false;
  let after = false;
  let hasSkillsDeclaration = false;
  const seen = new Set<string>();
  const skills: string[] = [];

  for (const rawLine of prompt.split("\n")) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    const stepped = stepFence(line, fence);
    fence = stepped.next;
    if (stepped.skip) continue;

    const low = asciiLower(line);
    if (section) {
      if (ANY_HEADING_RE.test(low)) {
        section = false;
      } else {
        if (/^[ \t]*$/.test(low)) {
          if (got) after = true;
        } else if (LIST_ITEM_RE.test(low) || !after) {
          parseSkillItems(line, seen, skills);
          got = true;
        }
        continue;
      }
    }

    if (SKILLS_HEADING_RE.test(low)) {
      hasSkillsDeclaration = true;
      section = true;
      got = false;
      after = false;
      continue;
    }

    const inline = INLINE_SKILLS_RE.exec(low);
    if (inline) {
      hasSkillsDeclaration = true;
      // Start at the captured first non-whitespace char after ':', matching awk `substr(line, RLENGTH)`.
      parseSkillItems(line.slice(inline[0].length - 1), seen, skills);
    }
  }

  return { hasSkillsDeclaration, skills };
}

/** Return deduplicated lowercased skill names from unfenced `Skills:` lines/sections in `prompt`. */
export function extractPromptSkills(prompt: string): string[] {
  return parsePromptSkills(prompt).skills;
}

/**
 * Return the first unfenced explicit `Preset: <name>` (or `Worker preset: <name>`) header in `prompt`,
 * lowercased, or null when absent. Used when a brief references a `~/.agents/worker-presets.json` preset
 * without an inline `Skills:` line.
 */
export function extractPromptPreset(prompt: string): string | null {
  let fence: { char: string; length: number } | null = null;
  for (const rawLine of prompt.split("\n")) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    const stepped = stepFence(line, fence);
    fence = stepped.next;
    if (stepped.skip) continue;
    const match = INLINE_PRESET_RE.exec(asciiLower(line));
    const name = match?.[1] ?? match?.[2];
    if (name && name.length <= PRESET_NAME_MAX_LENGTH) return name;
  }
  return null;
}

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
  sub(/\r$/, "", line)
  # Fenced code (an example or a log the brief quotes) is never the worker's Skills line.
  # Match CommonMark opening/closing fence characters and minimum length without {3,} (mawk-safe).
  if (!fenced) {
    if (match(line, /^[ \t]*(` + "```" + String.raw`+|~~~+)/)) {
      fseq = substr(line, RSTART, RLENGTH)
      sub(/^[ \t]*/, "", fseq)
      fch = substr(fseq, 1, 1)
      frest = substr(line, RSTART + RLENGTH)
      if (fch != "` + "`" + String.raw`" || index(frest, "` + "`" + String.raw`") == 0) {
        fenced = 1; fchar = fch; flen = length(fseq); next
      }
    }
  } else {
    if (match(line, /^[ \t]*(` + "```" + String.raw`+|~~~+)[ \t]*$/)) {
      fseq = substr(line, RSTART, RLENGTH)
      gsub(/[ \t]/, "", fseq)
      if (substr(fseq, 1, 1) == fchar && length(fseq) >= flen) {
        fenced = 0; fchar = ""; flen = 0
      }
    }
    next
  }
  low = tolower(line)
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

/**
 * Parses `bb skill list --json` (`{"skills":[{"name":"..."},...]}`) with a strict POSIX-awk JSON depth
 * scanner (no single quotes). Prints `=<full>` (exact lowercased name) and `:<short>` (segment after the
 * last `:`) for each valid entry. Prints nothing on malformed, truncated, or non-catalog JSON.
 */
export const CATALOG_NAMES_AWK = String.raw`
BEGIN { depth = 0; instr = 0; esc = 0; closed = 0; bad = 0; n = 0; saw_skills = 0; in_skills = 0; want_skills = 0; want_name = 0 }
{
  len = length($0)
  for (i = 1; i <= len; i++) {
    c = substr($0, i, 1)
    if (instr) {
      if (esc) { esc = 0; str = str c }
      else if (c == "\\") esc = 1
      else if (c == "\"") {
        instr = 0
        if (expect_key[depth]) {
          last_key[depth] = str
        } else if (depth == 3 && in_skills && want_name) {
          names[++n] = tolower(str)
          want_name = 0
        }
      }
      else str = str c
      continue
    }
    if (c == " " || c == "\t" || c == "\r") continue
    if (closed || (depth == 0 && c != "{")) { bad = 1; continue }
    if (c == "\"") { instr = 1; str = ""; continue }
    if (c == "{" || c == "[") {
      if (depth == 1 && want_skills) {
        if (c == "[") { in_skills = 1; saw_skills = 1 }
        else bad = 1
        want_skills = 0
      } else if (depth == 2 && in_skills && c != "{") {
        bad = 1
      }
      kind[++depth] = c
      expect_key[depth] = (c == "{")
      last_key[depth] = ""
      want_name = 0
      continue
    }
    if (c == "}" || c == "]") {
      if (depth == 0 || (c == "]") != (kind[depth] == "[")) { bad = 1; continue }
      if (depth == 2 && in_skills) in_skills = 0
      depth--
      if (depth == 0) closed = 1
      want_skills = 0
      want_name = 0
      continue
    }
    if (c == ":") {
      if (depth == 0 || kind[depth] != "{") { bad = 1; continue }
      expect_key[depth] = 0
      if (depth == 1 && last_key[1] == "skills") want_skills = 1
      else if (depth == 3 && in_skills && last_key[3] == "name") want_name = 1
      continue
    }
    if (c == ",") {
      if (depth > 0 && kind[depth] == "{") { expect_key[depth] = 1; last_key[depth] = "" }
      want_skills = 0
      want_name = 0
      continue
    }
    if (depth == 1 && want_skills) { bad = 1; want_skills = 0 }
    want_name = 0
  }
}
END {
  if (bad || !closed || instr || depth != 0 || !saw_skills || n == 0) exit
  for (i = 1; i <= n; i++) {
    full = names[i]
    if (full == "") continue
    print "=" full
    k = split(full, p, ":")
    print ":" p[k]
  }
}
`;

/** Seconds the catalog lookup may take before the spawn goes ahead unchecked. */
export const CATALOG_TIMEOUT_SECONDS = 5;

function shellQuote(value: string) {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

/**
 * The shell that runs for a spawn from a bot thread, before the parent is added. `$real` is the real CLI,
 * `$cmd_skip` is the number of leading command words, `$help` is already computed respecting value flags,
 * and `guard_trim` trims POSIX whitespace into `$gt_v`.
 * Sets `skills_stdin` and `skills_brief` when it buffered stdin, which the wrapper then pipes to the real CLI.
 */
export function skillsGuardShell(): string {
  return `skills_stdin=
skills_brief=
if [ -n "$spawning" ] && [ -z "$help" ]; then
  skills_kind=
  skills_value=
  skills_project=
  skills_prev=
  skills_idx=0
  for arg do
    skills_idx=$((skills_idx + 1))
    [ "$skills_idx" -le "$cmd_skip" ] && continue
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
      ${SPAWN_VALUE_FLAGS.join("|")}) skills_prev=$arg ;;
      --prompt=*) skills_kind=text; skills_value=\${arg#--prompt=} ;;
      --prompt-file=*) skills_kind=file; skills_value=\${arg#--prompt-file=} ;;
      --project=*) skills_project=\${arg#--project=} ;;
    esac
  done
  guard_trim "$skills_project"
  skills_project=$gt_v
  skills_check=
  case $skills_kind in
    text) skills_brief=$skills_value; skills_check=1 ;;
    file)
      case $skills_value in
        -|/dev/stdin|/dev/fd/0|/proc/self/fd/0)
          # A terminal on stdin means the caller forgot the pipe: let BB say so instead of waiting on it.
          if [ ! -t 0 ]; then
            skills_brief=$(cat; printf x)
            skills_brief=\${skills_brief%x}
            skills_stdin=1
            skills_check=1
          fi
          ;;
        *)
          if [ -f "$skills_value" ] && [ -r "$skills_value" ]; then
            skills_brief=$(cat -- "$skills_value"; printf x)
            skills_brief=\${skills_brief%x}
            skills_check=1
          elif [ -p "$skills_value" ] || [ -c "$skills_value" ] || { [ -e "$skills_value" ] && [ ! -f "$skills_value" ] && [ ! -d "$skills_value" ]; }; then
            echo "bb: --prompt-file must be a regular file or - (stdin). Pass the brief as a regular file or pipe it to --prompt-file -." >&2
            exit 2
          fi
          ;;
      esac
      ;;
  esac
  if [ -n "$skills_check" ]; then
    skills_names=$(printf '%s\\n' "$skills_brief" | awk ${shellQuote(SKILL_LINE_AWK)})
    case $skills_names in
      @*) ;;
      *)
        {
          echo "bb: this worker brief has no Skills line, so the launch was refused. The worker's harness shows only the skills"
          echo "that line names, so add one with exact names from \\\`bb skill list\\\`, such as"
          echo "  Skills: worker, principle-prove-it-works"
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
      (
        if [ -n "$skills_project" ]; then
          BB_CLI=$real BB_CLI_REEXEC=1 "$real" skill list --project "$skills_project" --json >"$skills_file" &
        else
          BB_CLI=$real BB_CLI_REEXEC=1 "$real" skill list --json >"$skills_file" &
        fi
        skills_pid=$!
        (
          trap 'kill "$skills_sleep"; exit 0' TERM
          sleep ${CATALOG_TIMEOUT_SECONDS} &
          skills_sleep=$!
          wait "$skills_sleep"
          kill "$skills_pid"
        ) &
        skills_dog=$!
        wait "$skills_pid"
        skills_status=$?
        kill "$skills_dog"
        wait "$skills_dog"
        exit "$skills_status"
      ) </dev/null >/dev/null 2>&1 \\
        && skills_catalog=$(LC_ALL=C awk ${shellQuote(CATALOG_NAMES_AWK)} "$skills_file" 2>/dev/null)
      rm -f "$skills_file"
    fi
    if [ -z "$skills_catalog" ]; then
      echo "bb: could not read the skill catalog (bb skill list), so the brief's skill names were not checked" >&2
    else
      skills_unknown=
      skills_saved_ifs=$IFS
      IFS='
'
      set -f
      for skills_name in $skills_wanted; do
        case $skills_name in
          *:*) skills_needle="=$skills_name" ;;
          *) skills_needle=":$skills_name" ;;
        esac
        case "
$skills_catalog
" in
          *"
$skills_needle
"*) ;;
          *) skills_unknown="$skills_unknown $skills_name" ;;
        esac
      done
      set +f
      IFS=$skills_saved_ifs
      if [ -n "$skills_unknown" ]; then
        echo "bb: the brief's Skills line names skills BB does not have:$skills_unknown. Use exact names from \\\`bb skill list\\\`." >&2
        exit 2
      fi
    fi
  fi
fi
`;
}
