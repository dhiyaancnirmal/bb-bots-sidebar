// The `bb` wrapper bot threads run, executed for real under every POSIX shell this host has. A fake
// real `bb` records the argv it gets (NUL-separated, so spaces, quotes and newlines survive), the
// variables that matter, and stdin.
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { prepareSpawnGuardFs } from "../lib/spawn-guard-fs";

const SHELLS = ([
  ["dash", ["/usr/bin/dash", "/bin/dash"], []],
  ["bash --posix", ["/bin/bash", "/usr/bin/bash"], ["--posix"]],
  ["busybox sh", ["/usr/bin/busybox", "/bin/busybox"], ["sh"]],
  ["sh", ["/bin/sh"], []],
] as const).flatMap(([label, candidates, args]) => {
  const found = candidates.find((candidate) => existsSync(candidate));
  return found ? [{ label, command: found, args: [...args] }] : [];
});

const work = mkdtempSync(path.join(tmpdir(), "spawn-guard-script-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));
let caseCounter = 0;

// Records argv, the re-exec variables and (on request) stdin, then mimics BB's own launcher: it
// re-execs to $BB_CLI unless BB_CLI_REEXEC=1 or $BB_CLI is itself.
const FAKE_BB = `#!/bin/sh
if [ "\${1:-} \${2:-}" = "skill list" ] && [ "\${BB_CLI_REEXEC:-}" = 1 ]; then
  printf x >> "$OUT/catalog-count"
  [ -n "\${FAKE_CATALOG_SLEEP:-}" ] && sleep "$FAKE_CATALOG_SLEEP"
  [ -n "\${FAKE_CATALOG_EXIT:-}" ] && exit "$FAKE_CATALOG_EXIT"
  if [ -n "\${FAKE_CATALOG:-}" ]; then printf '%s\\n' "$FAKE_CATALOG"; else cat "$OUT/../catalog.json"; fi
  exit 0
fi
printf x >> "$OUT/count"
if [ "\${BB_CLI_REEXEC:-}" != 1 ] && [ -n "\${BB_CLI:-}" ] && [ "$BB_CLI" != "$0" ]; then
  BB_CLI_REEXEC=1 exec "$BB_CLI" "$@"
fi
: > "$OUT/args"
for arg do printf '%s\\0' "$arg" >> "$OUT/args"; done
printf '%s\\n%s\\n' "\${BB_CLI:-}" "\${BB_CLI_REEXEC:-}" > "$OUT/env"
[ "\${FAKE_READ_STDIN:-}" = 1 ] && cat > "$OUT/stdin"
echo real-stdout
echo real-stderr >&2
exit "\${FAKE_EXIT:-0}"
`;

function scenario({ dirName = "host data" }: { dirName?: string } = {}) {
  const root = path.join(work, `case-${caseCounter += 1}`);
  const out = path.join(root, "out");
  const realDir = path.join(root, "real bin");
  mkdirSync(out, { recursive: true });
  mkdirSync(realDir, { recursive: true });
  const realCli = path.join(realDir, "bb");
  writeFileSync(realCli, FAKE_BB);
  const catalog = ["worker", "ui-smells", "bb-global-skills:tasks"].map((name, i) => ({ id: `skill_${i}`, name, description: "Use when it says \"name\": \"x\"", scope: "bb-user" }));
  writeFileSync(path.join(root, "catalog.json"), JSON.stringify({ skills: catalog }, null, 2));
  chmodSync(realCli, 0o755);
  const guard = prepareSpawnGuardFs({ baseDir: path.join(root, dirName), env: { BB_CLI: realCli }, platform: "linux" })!;
  return { root, out, realDir, realCli, wrapper: guard.wrapper, wrapperDir: path.dirname(guard.wrapper) };
}

type Run = { status: number | null; stdout: string; stderr: string; args: string[] | null; bbCli: string; reexec: string; stdin: string | null; count: number; catalogCount: number };

/** Run the wrapper (or, with entry "real", BB's launcher first) as a bot thread would. */
function run(
  shell: (typeof SHELLS)[number],
  s: ReturnType<typeof scenario>,
  argv: string[],
  { env = {}, input, entry = "wrapper" }: { env?: Record<string, string | undefined>; input?: string; entry?: "wrapper" | "real" },
): Run {
  const vars: Record<string, string> = { PATH: `${s.wrapperDir}:${s.realDir}:/usr/bin:/bin`, OUT: s.out, BB_THREAD_ID: "thr_bot", BB_BOT_REAL_CLI: s.realCli, BB_CLI: s.wrapper };
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined) delete vars[name];
    else vars[name] = value;
  }
  const script = entry === "wrapper" ? s.wrapper : s.realCli;
  const result = spawnSync(shell.command, [...shell.args, script, ...argv], { env: vars, input: input ?? "", encoding: "utf8", timeout: 20_000 });
  const read = (name: string) => (existsSync(path.join(s.out, name)) ? readFileSync(path.join(s.out, name), "utf8") : null);
  const args = read("args");
  const lines = (read("env") ?? "\n").split("\n");
  const out: Run = {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
    args: args === null ? null : args.split("\0").slice(0, -1),
    bbCli: lines[0] ?? "",
    reexec: lines[1] ?? "",
    stdin: read("stdin"),
    count: (read("count") ?? "").length,
    catalogCount: (read("catalog-count") ?? "").length,
  };
  for (const name of ["args", "env", "stdin", "count", "catalog-count"]) rmSync(path.join(s.out, name), { force: true });
  return out;
}

/** A brief that names its skills, as every bot worker spawn must. */
const BRIEF = "Skills: worker\nx";
const TRICKY = ["--prompt", "Skills: worker, ui-smells (on the diff)\nfix the `bb` call; echo $(whoami) and $HOME, 'single' \"double\" *.ts", "--title", "two  spaces\nand a newline", "--model", ""];

it("finds at least dash or another POSIX sh to test with", () => {
  expect(SHELLS.length).toBeGreaterThan(0);
});

describe.each(SHELLS)("under $label", (shell) => {
  const s = scenario();
  const go = (argv: string[], options: Parameters<typeof run>[3] = {}) => run(shell, s, argv, options);

  // Every spelling BB 0.51.0 resolves to `thread spawn`.
  it.each(["thread", "threads"].flatMap((group) => ["spawn", "create", "new"].map((sub) => [group, sub])))(
    "adds --parent-self to `bb %s %s` that names no parent, keeping every argument byte for byte", (group, sub) => {
      const result = go([group, sub, ...TRICKY]);
      expect(result.status).toBe(0);
      expect(result.args).toEqual([group, sub, "--parent-self", ...TRICKY]);
      expect(go([group, sub, "--parent-thread", "thr_other"]).args).toEqual([group, sub, "--parent-thread", "thr_other"]);
    });

  it("passes stdin through for --prompt-file - and keeps stdout, stderr and the exit code", () => {
    const prompt = "line one\nSkills: worker\nline `two` $(three)\n\n'four'\n";
    const result = go(["thread", "spawn", "--prompt-file", "-", "--json"], { input: prompt, env: { FAKE_READ_STDIN: "1", FAKE_EXIT: "7" } });
    expect(result.args).toEqual(["thread", "spawn", "--parent-self", "--prompt-file", "-", "--json"]);
    expect(result.stdin).toBe(prompt);
    expect(result.stdout).toBe("real-stdout\n");
    expect(result.stderr).toBe("real-stderr\n");
    expect(result.status).toBe(7);
  });

  it("puts --parent-self before `--`, and ignores parent flags after it", () => {
    const argv = ["thread", "spawn", "--prompt", BRIEF, "--", "--parent-self", "--help"];
    expect(go(argv).args).toEqual(["thread", "spawn", "--parent-self", "--prompt", BRIEF, "--", "--parent-self", "--help"]);
  });

  it.each([
    [["--parent-self"]],
    [["--parent-thread", "thr_other"]],
    [["--parent-thread=thr_other"]],
    [["-h"]],
    [["--help"]],
  ])("leaves `bb thread spawn` with %j alone", (flags) => {
    const argv = ["thread", "spawn", "--prompt", BRIEF, ...flags];
    expect(go(argv).args).toEqual(argv);
    expect(go(["thread", "create", ...flags, "--prompt", BRIEF]).args).toEqual(["thread", "create", ...flags, "--prompt", BRIEF]);
  });

  it("leaves a spawn alone with BB_ALLOW_UNPARENTED=1 or outside a thread", () => {
    const argv = ["thread", "spawn", "--prompt", BRIEF];
    expect(go(argv, { env: { BB_ALLOW_UNPARENTED: "1" } }).args).toEqual(argv);
    expect(go(argv, { env: { BB_THREAD_ID: "" } }).args).toEqual(argv);
    expect(go(argv, { env: { BB_THREAD_ID: undefined } }).args).toEqual(argv);
    expect(go(argv, { env: { BB_ALLOW_UNPARENTED: "0" } }).args).toEqual(["thread", "spawn", "--parent-self", "--prompt", BRIEF]);
  });

  it("rejects direct starts for a dispatch-only bot and lets it message the orchestrator", () => {
    const env = { BB_BOT_WORKER_DELEGATE: "bot_kyber", BB_ALLOW_UNPARENTED: "1" };
    for (const argv of [
      ["thread", "spawn", "--parent-self"],
      ["threads", "create", "--parent-thread", "thr_kyber"],
      ["thread", "fork", "thr_x"],
      ["bots", "thread", "new", "bot_kyber"],
    ]) {
      const result = run(shell, scenario(), argv, { env, entry: "real" });
      expect(result.status).toBe(2);
      expect(result.stderr).toContain('bb bots message bot_kyber "<brief>"');
      expect(result.args).toBeNull();
    }
    const handoff = ["bots", "message", "bot_kyber", "Please run this brief"];
    expect(go(handoff, { env }).args).toEqual(handoff);
    expect(go(["thread", "spawn", "--help"], { env }).status).toBe(0);
  });

  it.each([
    [["status"]],
    [["thread", "list", "--json"]],
    [["thread", "tell", "thr_x", "please spawn --parent-self"]],
    [["thread", "show", "spawn"]],
    [["bots", "message", "Atlas", "thread spawn"]],
    [["spawn", "thread"]],
    [["thread"]],
    [["threads", "list"]],
    [["thread", "news"]],
    [["thread spawn"]],
    [[]],
  ])("runs %j unchanged", (argv) => {
    const result = go(argv);
    expect(result.status).toBe(0);
    expect(result.args).toEqual(argv);
  });

  it("runs the real CLI as itself with BB_CLI_REEXEC=1, so it never re-execs back to the wrapper", () => {
    const direct = go(["thread", "spawn", "--prompt", BRIEF]);
    expect(direct.bbCli).toBe(s.realCli);
    expect(direct.reexec).toBe("1");
    expect(direct.count).toBe(1);
    // The agent's `bb` is BB's launcher: it re-execs to $BB_CLI (the wrapper), which runs it once more.
    const viaLauncher = go(["thread", "spawn", "--prompt", BRIEF], { entry: "real" });
    expect(viaLauncher.count).toBe(2);
    expect(viaLauncher.args).toEqual(["thread", "spawn", "--parent-self", "--prompt", BRIEF]);
    expect(viaLauncher.status).toBe(0);
  });
});

describe.each(SHELLS)("the skills check under $label", (shell) => {
  const s = scenario();
  const go = (argv: string[], options: Parameters<typeof run>[3] = {}) => run(shell, s, argv, options);

  it("refuses a worker brief with no Skills line, and never starts the worker", () => {
    for (const argv of [["thread", "spawn", "--prompt", "Fix the login bug."], ["threads", "new", "--parent-self", "--prompt=Fix it"]]) {
      const result = go(argv);
      expect(result.status).toBe(2);
      expect(result.stderr).toContain("names no skills");
      expect(result.stderr).toContain("Skills: worker, principle-prove-it-works");
      expect(result.args).toBeNull();
    }
  });

  it.each([
    ["an inline line with notes", "Goal: fix it.\nSkills: worker, ui-smells (on the diff) and tasks"],
    ["bold markup and backticks", "- **Skills:** `worker`; `bb-global-skills:tasks`"],
    ["a Skills section", "## Goal\nx\n## Required skills\n- worker\n- ui-smells (rendered)\n## Checks\n- y"],
    ["a section followed by prose", "## Skills\n1. worker\n2. ui-smells\n\nLoad each skill before the work it governs.\n## Goal\nx"],
    ["a section whose first paragraph is a comma list (GRAIL-30)", "## Skills\nworker, ui-smells (web). Opus high.\n\nLoad each skill first.\n- tasks\n## Acceptance\n- [ ] x"],
    ["a fenced example naming another skill", "Skills: worker\nRepro:\n```\nSkills: fake-skill\n```\n~~~\nSkills: other-fake\n~~~"],
  ])("lets %s through with argv untouched", (_label, brief) => {
    const argv = ["thread", "spawn", "--prompt", brief, "--json"];
    const result = go(argv);
    expect(result.status).toBe(0);
    expect(result.args).toEqual(["thread", "spawn", "--parent-self", ...argv.slice(2)]);
    expect(result.catalogCount).toBe(1);
    // Only the real CLI's own output: no job notices from the catalog watchdog (bash 3.2 prints them).
    expect(result.stderr).toBe("real-stderr\n");
  });

  it("refuses skill names BB does not have, naming them", () => {
    const result = go(["thread", "spawn", "--prompt", "Skills: worker, ios-development, none"]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("does not have: ios-development none");
    expect(result.args).toBeNull();
    expect(go(["thread", "spawn", "--prompt", "Skills: (none needed)"]).status).toBe(2);
    // A Skills line only inside fenced code is no Skills line.
    expect(go(["thread", "spawn", "--prompt", "Fix it.\n```\nSkills: worker\n```"]).status).toBe(2);
  });

  it("reads --prompt-file and --prompt-file=, and passes a stdin brief through byte for byte", () => {
    const file = path.join(s.root, "brief with spaces.md");
    writeFileSync(file, "Do it.\nSkills: worker\n");
    expect(go(["thread", "spawn", "--prompt-file", file]).args).toEqual(["thread", "spawn", "--parent-self", "--prompt-file", file]);
    expect(go(["thread", "create", `--prompt-file=${file}`]).status).toBe(0);
    writeFileSync(file, "Do it.\n");
    expect(go(["thread", "spawn", "--prompt-file", file]).status).toBe(2);
    const brief = "Skills: worker\n\n`$(not run)` 'q' \"dq\"\n\n\n";
    const piped = go(["thread", "spawn", "--prompt-file", "-"], { input: brief, env: { FAKE_READ_STDIN: "1", FAKE_EXIT: "5" } });
    expect(piped.stdin).toBe(brief);
    expect(piped.status).toBe(5);
    const refused = go(["thread", "spawn", "--prompt-file", "-"], { input: "no skills here\n", env: { FAKE_READ_STDIN: "1" } });
    expect(refused.status).toBe(2);
    expect(refused.args).toBeNull();
  });

  it("lets the spawn go ahead with one warning when the catalog fails or hangs", () => {
    for (const env of [{ FAKE_CATALOG_EXIT: "1" }, { FAKE_CATALOG: "[]" }, { FAKE_CATALOG_SLEEP: "30" }]) {
      const started = Date.now();
      const result = go(["thread", "spawn", "--prompt", "Skills: anything-at-all"], { env });
      expect(result.status).toBe(0);
      expect(result.stderr).toContain("could not read the skill catalog");
      expect(Date.now() - started).toBeLessThan(15_000);
    }
  }, 60_000);

  it("leaves --help, a spawn with no prompt, a missing prompt file and non-bot shells alone", () => {
    for (const argv of [["thread", "spawn", "--help", "--prompt", "x"], ["thread", "spawn", "--title", "t"], ["thread", "spawn", "--prompt-file", path.join(s.root, "missing.md")]]) {
      expect(go(argv).status).toBe(0);
    }
    expect(go(["thread", "spawn", "--prompt", "x"], { env: { BB_THREAD_ID: undefined } }).status).toBe(0);
    expect(go(["thread", "list", "--prompt", "x"]).status).toBe(0);
    expect(go(["thread", "spawn", "--prompt", "Skills: worker", "--", "--prompt", "x"]).status).toBe(0);
  });
});

describe("finding the real CLI", () => {
  const shell = SHELLS[0]!;

  it("uses the first other bb on PATH when BB_BOT_REAL_CLI is unset, missing or the wrapper itself", () => {
    const s = scenario();
    for (const value of [undefined, path.join(s.root, "gone", "bb"), s.wrapper, s.wrapperDir]) {
      const result = run(shell, s, ["status"], { env: { BB_BOT_REAL_CLI: value } });
      expect(result.status).toBe(0);
      expect(result.bbCli).toBe(path.join(s.realDir, "bb"));
      expect(result.count).toBe(1);
    }
  });

  it("skips a PATH entry that links to the wrapper", () => {
    const s = scenario();
    const alias = path.join(s.root, "alias");
    mkdirSync(alias);
    symlinkSync(s.wrapper, path.join(alias, "bb"));
    const result = run(shell, s, ["status"], { env: { BB_BOT_REAL_CLI: undefined, PATH: `${alias}:${s.wrapperDir}:${s.realDir}:/usr/bin:/bin` } });
    expect(result.bbCli).toBe(path.join(s.realDir, "bb"));
    expect(result.count).toBe(1);
  });

  it("fails clearly, without looping, when no real bb exists", () => {
    const s = scenario();
    const result = run(shell, s, ["status"], { env: { BB_BOT_REAL_CLI: undefined, PATH: `${s.wrapperDir}:/usr/bin:/bin` } });
    expect(result.status).toBe(127);
    expect(result.stderr).toContain("could not find the bb CLI");
    expect(result.count).toBe(0);
  });

  it("works from a host folder whose path has spaces and quotes", () => {
    const s = scenario({ dirName: "Application Support/it's \"bb\" $HOME" });
    const result = run(shell, s, ["thread", "spawn", "--prompt", BRIEF], { env: { BB_BOT_REAL_CLI: undefined } });
    expect(result.status).toBe(0);
    expect(result.args).toEqual(["thread", "spawn", "--parent-self", "--prompt", BRIEF]);
  });
});

