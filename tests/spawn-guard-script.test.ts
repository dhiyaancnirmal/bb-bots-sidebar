// The `bb` wrapper bot threads run, executed for real under every POSIX shell this host has. A fake
// real `bb` records the argv it gets (NUL-separated, so spaces, quotes and newlines survive), the
// variables that matter, and stdin.
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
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
// `bb provider models` (the model guard's catalog lookup) prints the file $FAKE_MODELS and records its own
// argv in catalog-args, leaving args and count to the launch itself.
const FAKE_BB = `#!/bin/sh
if [ "\${1:-} \${2:-}" = "provider models" ]; then
  : > "$OUT/catalog-args"
  for arg do printf '%s\\0' "$arg" >> "$OUT/catalog-args"; done
  printf '%s\\0%s\\0' "\${BB_CLI:-}" "\${BB_CLI_REEXEC:-}" >> "$OUT/catalog-args"
  [ -n "\${FAKE_MODELS_HANG:-}" ] && sleep "$FAKE_MODELS_HANG"
  [ -n "\${FAKE_MODELS:-}" ] && cat "$FAKE_MODELS"
  exit "\${FAKE_MODELS_EXIT:-0}"
fi
if [ "\${1:-} \${2:-}" = "skill list" ] && [ "\${BB_CLI_REEXEC:-}" = 1 ]; then
  printf x >> "$OUT/catalog-count"
  [ -n "\${FAKE_CATALOG_SLEEP:-}" ] && sleep "$FAKE_CATALOG_SLEEP"
  [ -n "\${FAKE_CATALOG_EXIT:-}" ] && exit "$FAKE_CATALOG_EXIT"
  if [ -n "\${FAKE_CATALOG:-}" ]; then printf '%s\\n' "$FAKE_CATALOG"; exit 0; fi
  # Like BB: the caller's project (catalog.json) unless --project names another (catalog-<id>.json).
  project=
  prev=
  for arg do
    [ "$prev" = --project ] && project=$arg
    prev=$arg
  done
  if [ -n "$project" ]; then exec cat "$OUT/../catalog-$project.json"; fi
  exec cat "$OUT/../catalog.json"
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

type Run = { status: number | null; stdout: string; stderr: string; args: string[] | null; bbCli: string; reexec: string; stdin: string | null; count: number; catalogCount: number; catalogArgs: string[] | null; ms: number };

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
  const started = Date.now();
  const result = spawnSync(shell.command, [...shell.args, script, ...argv], { env: vars, input: input ?? "", encoding: "utf8", timeout: 20_000 });
  const ms = Date.now() - started;
  const read = (name: string) => (existsSync(path.join(s.out, name)) ? readFileSync(path.join(s.out, name), "utf8") : null);
  const args = read("args");
  const catalogArgs = read("catalog-args");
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
    catalogArgs: catalogArgs === null ? null : catalogArgs.split("\0").slice(0, -1),
    ms,
  };
  for (const name of ["args", "env", "stdin", "count", "catalog-count", "catalog-args"]) rmSync(path.join(s.out, name), { force: true });
  return out;
}

const CATALOGS = fileURLToPath(new URL("./fixtures/model-catalogs/", import.meta.url));
/** A `bb provider models <provider> --json` recorded from a real host. */
const catalog = (provider: string) => path.join(CATALOGS, `${provider}.json`);
let writtenCounter = 0;
function written(content: string) {
  const file = path.join(work, `catalog-${writtenCounter += 1}.json`);
  writeFileSync(file, content);
  return file;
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

  it("leaves a spawn alone with BB_ALLOW_UNPARENTED=1", () => {
    const argv = ["thread", "spawn", "--prompt", BRIEF];
    expect(go(argv, { env: { BB_ALLOW_UNPARENTED: "1" } }).args).toEqual(argv);
    expect(go(argv, { env: { BB_ALLOW_UNPARENTED: "0" } }).args).toEqual(["thread", "spawn", "--parent-self", "--prompt", BRIEF]);
  });

  // 2026-12-07: a worker ran `env -u BB_THREAD_ID bb thread spawn ...`, which skipped every check and started a top-level thread.
  it("refuses a launch whose BB_THREAD_ID was unset or emptied, whatever else it names", () => {
    const launches: [string[], Record<string, string>][] = [
      [["thread", "spawn", "--prompt", BRIEF], {}],
      [["threads", "create", "--prompt", BRIEF], { BB_ALLOW_UNPARENTED: "1" }],
      [["thread", "spawn", "--parent-thread", "thr_other", "--prompt", BRIEF], {}],
      [["thread", "spawn", "--prompt", "no skills line"], {}],
      [["thread", "spawn", "--provider", "claude-code", "--model", "claude-haiku-4-5", "--prompt", BRIEF], { FAKE_MODELS: catalog("claude-code") }],
      [["bots", "thread", "new", "bot_kyber", "--provider", "claude-code", "--model", "claude-haiku-4-5"], { FAKE_MODELS: catalog("claude-code") }],
      [["thread", "spawn", "--prompt", BRIEF], { BB_BOT_WORKER_DELEGATE: "bot_kyber" }],
    ];
    for (const [argv, env] of launches) {
      for (const threadId of [undefined, ""]) {
        const result = run(shell, s, argv, { env: { ...env, BB_THREAD_ID: threadId }, entry: "real" });
        expect(result.status).toBe(2);
        expect(result.stderr).toContain("BB_THREAD_ID is unset");
        expect(result.args).toBeNull();
        expect(result.catalogArgs).toBeNull();
      }
    }
    // Delegation holds for a fork too, with or without the thread ID.
    const fork = run(shell, s, ["thread", "fork", "thr_x"], { env: { BB_THREAD_ID: undefined, BB_BOT_WORKER_DELEGATE: "bot_kyber" }, entry: "real" });
    expect(fork.status).toBe(2);
    expect(fork.stderr).toContain('bb bots message bot_kyber "<brief>"');
    expect(fork.args).toBeNull();
    // Help and every other command still run.
    for (const argv of [["thread", "spawn", "--help"], ["thread", "list"], ["bots", "message", "bot_kyber", "brief"]]) {
      expect(go(argv, { env: { BB_THREAD_ID: undefined } }).args).toEqual(argv);
    }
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

  describe("model catalog guard", () => {
    const claude = { FAKE_MODELS: catalog("claude-code") };
    const spawn = (provider: string, model: string, ...rest: string[]) => ["thread", "spawn", "--provider", provider, "--model", model, ...rest];

    it("refuses a model the catalog does not list, naming its family and the catalog command", () => {
      const result = go(spawn("claude-code", "claude-haiku-4-5", "--prompt", BRIEF), { env: claude });
      expect(result.status).toBe(2);
      expect(result.args).toBeNull();
      expect(result.stdout).toBe("");
      expect(result.stderr).toBe("bb: claude-code has no model claude-haiku-4-5. The newest in its family is claude-haiku-5-5 (also listed: claude-haiku-4-5-20251001): use --model claude-haiku-5-5. See the catalog: bb provider models claude-code\n");
      expect(result.catalogArgs).toEqual(["provider", "models", "claude-code", "--json", s.realCli, "1"]);
    });

    it("refuses an older release in its family and names the newest", () => {
      const result = go(spawn("claude-code", "claude-opus-5", "--prompt", BRIEF), { env: claude });
      expect(result.status).toBe(2);
      expect(result.args).toBeNull();
      expect(result.stderr).toContain("The newest in its family is claude-opus-5-5: use --model claude-opus-5-5.");
      expect(result.stderr).toContain("Only if Dhiyaan explicitly asked for claude-opus-5, rerun with BB_SPAWN_ALLOW_MODEL=claude-opus-5.");
      const codex = go(spawn("codex", "gpt-6.1-sol"), { env: { FAKE_MODELS: catalog("codex") } });
      expect(codex.status).toBe(2);
      expect(codex.stderr).toContain("use --model gpt-6.2-sol.");
    });

    it("starts the newest release of a family, and catalog IDs with no single version", () => {
      const ok = go(spawn("claude-code", "claude-haiku-5-5", "--prompt", BRIEF), { env: claude });
      expect(ok.status).toBe(0);
      expect(ok.args).toEqual(["thread", "spawn", "--parent-self", "--provider", "claude-code", "--model", "claude-haiku-5-5", "--prompt", BRIEF]);
      expect(ok.stderr).toBe("real-stderr\n");
      expect(ok.ms).toBeLessThan(3_000);
      expect(go(spawn("codex", "gpt-6.1-terra"), { env: { FAKE_MODELS: catalog("codex") } }).status).toBe(0);
      for (const model of ["swe-2-1-medium", "fusion-claude-opus-5-5-medium-sidekick-swe-2-1-medium", "adaptive"]) {
        expect(go(spawn("acp-devin", model), { env: { FAKE_MODELS: catalog("acp-devin") } }).status).toBe(0);
      }
    });

    it("lets BB_SPAWN_ALLOW_MODEL admit that one older release, never an unknown ID", () => {
      expect(go(spawn("claude-code", "claude-opus-5"), { env: { ...claude, BB_SPAWN_ALLOW_MODEL: "claude-opus-5" } }).status).toBe(0);
      expect(go(spawn("claude-code", "claude-opus-5"), { env: { ...claude, BB_SPAWN_ALLOW_MODEL: "claude-sonnet-5" } }).status).toBe(2);
      expect(go(spawn("claude-code", "claude-haiku-4-5"), { env: { ...claude, BB_SPAWN_ALLOW_MODEL: "claude-haiku-4-5" } }).status).toBe(2);
    });

    it("reads --flag=value, asks the launch's machine, and checks `bb bots thread new`", () => {
      const result = go(["threads", "create", "--provider=claude-code", "--model=claude-opus-5", "--machine", "doji", "--project=proj_x", "--environment", "env_x"], { env: claude });
      expect(result.status).toBe(2);
      // The environment already selects the workspace, and the catalog command refuses --project next to it.
      expect(result.catalogArgs?.slice(0, -2)).toEqual(["provider", "models", "claude-code", "--machine", "doji", "--environment", "env_x", "--json"]);
      const host = go(spawn("claude-code", "nope", "--host", "doji"), { env: claude });
      expect(host.stderr).toContain("Its models: claude-opus-5-5, claude-fable-5-2,");
      expect(host.stderr).toContain("... (18 in all). See the catalog: bb provider models claude-code --host doji\n");
      const bots = go(["bots", "thread", "new", "bot_x", "--provider", "claude-code", "--model", "claude-opus-5"], { env: claude });
      expect(bots.status).toBe(2);
      expect(bots.args).toBeNull();
    });

    it("reads the caller's machine for a spawn in its own project that names no machine", () => {
      const env = { ...claude, BB_ENVIRONMENT_ID: "env_caller", BB_PROJECT_ID: "proj_caller" };
      const own = (...rest: string[]) => go(spawn("claude-code", "claude-haiku-5-5", ...rest), { env }).catalogArgs?.slice(0, -2);
      expect(own()).toEqual(["provider", "models", "claude-code", "--environment", "env_caller", "--json"]);
      expect(own("--project", "proj_caller")).toEqual(["provider", "models", "claude-code", "--environment", "env_caller", "--json"]);
      expect(own("--project", "proj_other")).toEqual(["provider", "models", "claude-code", "--project", "proj_other", "--json"]);
      expect(own("--machine", "doji")).toEqual(["provider", "models", "claude-code", "--machine", "doji", "--json"]);
      expect(own("--parent-thread", "thr_bot")).toEqual(["provider", "models", "claude-code", "--environment", "env_caller", "--json"]);
      // Another parent, or no parent, can put the launch on another machine: keep BB's default lookup.
      expect(own("--parent-thread", "thr_elsewhere")).toEqual(["provider", "models", "claude-code", "--json"]);
      expect(go(spawn("claude-code", "claude-haiku-5-5"), { env: { ...env, BB_ALLOW_UNPARENTED: "1" } }).catalogArgs?.slice(0, -2)).toEqual(["provider", "models", "claude-code", "--json"]);
      const bots = go(["bots", "thread", "new", "bot_x", "--provider", "claude-code", "--model", "claude-haiku-5-5"], { env });
      expect(bots.catalogArgs?.slice(0, -2)).toEqual(["provider", "models", "claude-code", "--json"]);
    });

    it("does not read another flag's value as --model", () => {
      const prompt = "Skills: worker\n--model=gpt-6.3-terra is in a patch. Check it.";
      const result = go(spawn("codex", "gpt-6.1-terra", "--prompt", prompt, "--title", "--model"), { env: { FAKE_MODELS: catalog("codex") } });
      expect(result.status).toBe(0);
      expect(result.args).toEqual(["thread", "spawn", "--parent-self", "--provider", "codex", "--model", "gpt-6.1-terra", "--prompt", prompt, "--title", "--model"]);
      expect(go(["thread", "spawn", "--provider", "codex", "--prompt", "--model=gpt-6.1-sol"], { env: { FAKE_MODELS: catalog("codex") } }).catalogArgs).toBeNull();
    });

    it("only age-checks a Switchable ID its catalog leaves out", () => {
      const env = { FAKE_MODELS: catalog("bots-switchable") };
      // A harness whose discovery failed, or that lists only aliases on this machine, is missing from the list.
      expect(go(spawn("bots-switchable", "claude::claude-opus-5-5"), { env: { FAKE_MODELS: written('[{"id":"codex::gpt-6.2-sol"}]') } }).status).toBe(0);
      expect(go(spawn("bots-switchable", "devin::swe-2-1-medium"), { env }).status).toBe(0);
      const old = go(spawn("bots-switchable", "codex::gpt-6.1-sol"), { env });
      expect(old.status).toBe(2);
      expect(old.stderr).toContain("use --model codex::gpt-6.2-sol.");
    });

    it("keeps stdin, stdout and the exit code of a checked launch", () => {
      const prompt = "Skills: worker\nbrief `one`\n$(two)\n";
      const result = go(spawn("claude-code", "claude-opus-5-5", "--prompt-file", "-"), { input: prompt, env: { ...claude, FAKE_READ_STDIN: "1", FAKE_EXIT: "7" } });
      expect(result.stdin).toBe(prompt);
      expect(result.stdout).toBe("real-stdout\n");
      expect(result.status).toBe(7);
    });

    it.each([
      ["no --model", ["thread", "spawn", "--provider", "claude-code", "--prompt", BRIEF], {}],
      ["no --provider", ["thread", "spawn", "--model", "claude-haiku-4-5"], {}],
      ["--help", ["thread", "spawn", "--provider", "claude-code", "--model", "claude-haiku-4-5", "--help"], {}],
      ["flags after --", ["thread", "spawn", "--", "--provider", "claude-code", "--model", "claude-haiku-4-5"], {}],
      ["other commands", ["thread", "list", "--provider", "claude-code", "--model", "claude-haiku-4-5"], {}],
    ])("does not check with %s", (_label, argv, env) => {
      const result = go(argv as string[], { env: { ...claude, ...env } });
      expect(result.status).toBe(0);
      expect(result.args).not.toBeNull();
      expect(result.catalogArgs).toBeNull();
    });

    it.each([
      ["exits non-zero", { FAKE_MODELS_EXIT: "1" }],
      ["lists no models (unknown provider)", { FAKE_MODELS: written("[]\n") }],
      ["prints an error object", { FAKE_MODELS: written('{"ok": false, "error": {"code": "x", "message": "boom"}}') }],
      ["is cut short", { FAKE_MODELS: written('[{"id": "claude-opus-5-5"}, {"id": "claude-opus-') }],
      ["is not JSON", { FAKE_MODELS: written("Models for claude-code:\nclaude-opus-5-5\n") }],
      ["has an object with no id", { FAKE_MODELS: written('[{"model": "claude-haiku-4-5"}]') }],
    ])("starts the thread with one warning when the catalog %s", (_label, env) => {
      const result = go(spawn("claude-code", "claude-haiku-4-5", "--prompt", BRIEF), { env });
      expect(result.status).toBe(0);
      expect(result.args).toEqual(["thread", "spawn", "--parent-self", "--provider", "claude-code", "--model", "claude-haiku-4-5", "--prompt", BRIEF]);
      expect(result.stderr).toBe("bb: could not read the claude-code model catalog, so --model claude-haiku-4-5 was not checked; starting anyway.\nreal-stderr\n");
    });

    it("gives up on a catalog that does not answer in time and starts the thread", () => {
      const result = go(spawn("claude-code", "claude-haiku-4-5"), { env: { ...claude, FAKE_MODELS_HANG: "8", BB_SPAWN_GUARD_CATALOG_TIMEOUT: "1" } });
      expect(result.status).toBe(0);
      expect(result.args).toEqual(["thread", "spawn", "--parent-self", "--provider", "claude-code", "--model", "claude-haiku-4-5"]);
      expect(result.stderr).toBe("bb: could not read the claude-code model catalog, so --model claude-haiku-4-5 was not checked; starting anyway.\nreal-stderr\n");
      expect(result.ms).toBeLessThan(5_000);
    });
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

  it("rejects flag-value spoofing of --help, -h, --parent-self, --parent-thread, and -- across all guards", () => {
    const claude = { FAKE_MODELS: catalog("claude-code") };
    // --title --help / -h must NOT bypass BB_THREAD_ID unset, delegation, model guard, skills guard, or --parent-self.
    for (const fakeHelp of ["--help", "-h"]) {
      const unset = go(["thread", "spawn", "--title", fakeHelp, "--prompt", BRIEF], { env: { BB_THREAD_ID: undefined } });
      expect(unset.status).toBe(2);
      expect(unset.stderr).toContain("BB_THREAD_ID is unset");

      const delegated = go(["thread", "spawn", "--title", fakeHelp, "--prompt", BRIEF], { env: { BB_BOT_WORKER_DELEGATE: "bot_kyber" } });
      expect(delegated.status).toBe(2);
      expect(delegated.stderr).toContain("bb bots message bot_kyber");

      const forkDelegated = go(["thread", "fork", "--agent-context-seed", fakeHelp, "thr_x"], { env: { BB_BOT_WORKER_DELEGATE: "bot_kyber" } });
      expect(forkDelegated.status).toBe(2);
      expect(forkDelegated.stderr).toContain("bb bots message bot_kyber");

      const botsNewDelegated = go(["bots", "thread", "new", "bot_x", "--title", fakeHelp, "--prompt", "hi"], { env: { BB_BOT_WORKER_DELEGATE: "bot_kyber" } });
      expect(botsNewDelegated.status).toBe(2);
      expect(botsNewDelegated.stderr).toContain("bb bots message bot_kyber");

      const badModel = go(["thread", "spawn", "--provider", "claude-code", "--model", "claude-opus-5", "--title", fakeHelp, "--prompt", BRIEF], { env: claude });
      expect(badModel.status).toBe(2);
      expect(badModel.args).toBeNull();

      const noSkills = go(["thread", "spawn", "--title", fakeHelp, "--prompt", "no skills line"]);
      expect(noSkills.status).toBe(2);
      expect(noSkills.stderr).toContain("has no Skills line");

      const valid = go(["thread", "spawn", "--title", fakeHelp, "--prompt", BRIEF]);
      expect(valid.status).toBe(0);
      expect(valid.args).toEqual(["thread", "spawn", "--parent-self", "--title", fakeHelp, "--prompt", BRIEF]);
    }

    // --title --parent-self / --parent-thread=x must NOT suppress --parent-self injection.
    for (const spoof of ["--parent-self", "--parent-thread=thr_other"]) {
      const res = go(["thread", "spawn", "--title", spoof, "--prompt", BRIEF]);
      expect(res.status).toBe(0);
      expect(res.args).toEqual(["thread", "spawn", "--parent-self", "--title", spoof, "--prompt", BRIEF]);
    }
    // --title -- consumes -- as a value, so a real --help or --parent-thread after it still applies.
    expect(go(["thread", "spawn", "--title", "--", "--help"], { env: { BB_THREAD_ID: undefined } }).status).toBe(0);
    expect(go(["thread", "spawn", "--title", "--", "--parent-thread", "thr_other", "--prompt", BRIEF]).args).toEqual([
      "thread", "spawn", "--title", "--", "--parent-thread", "thr_other", "--prompt", BRIEF,
    ]);
    // Previously missing spawn value flags must not spoof model_guard either.
    for (const flag of ["--parent-notifications", "--visibility", "--send-at", "--origin-kind", "--source-thread", "--source-seq-end"]) {
      const bypassHelp = go(["thread", "spawn", "--provider", "claude-code", "--model", "claude-opus-5", flag, "--help", "--prompt", BRIEF], { env: claude });
      expect(bypassHelp.status, flag).toBe(2);
      const bypassModel = go(["thread", "spawn", "--provider", "claude-code", "--model", "claude-opus-5", flag, "--model=claude-opus-5-5", "--prompt", BRIEF], { env: claude });
      expect(bypassModel.status, flag).toBe(2);
    }
  });

  it("refuses whitespace-only BB_THREAD_ID, injects --parent-self on blank --parent-thread, and trims --provider", () => {
    for (const blank of [" ", "   ", "\t  "]) {
      const res = go(["thread", "spawn", "--prompt", BRIEF], { env: { BB_THREAD_ID: blank } });
      expect(res.status).toBe(2);
      expect(res.stderr).toContain("BB_THREAD_ID is unset");
    }
    for (const flags of [
      ["--parent-thread", ""],
      ["--parent-thread="],
      ["--parent-thread", "   "],
      ["--parent-thread", "thr_other", "--parent-thread", ""],
    ]) {
      const res = go(["thread", "spawn", ...flags, "--prompt", BRIEF]);
      expect(res.status).toBe(0);
      expect(res.args).toEqual(["thread", "spawn", "--parent-self", ...flags, "--prompt", BRIEF]);
    }
    // Trimmed --provider still hits the claude-code catalog, and non-switchable :: IDs are refused.
    const padded = go(["thread", "spawn", "--provider", " claude-code ", "--model", "claude-opus-5", "--prompt", BRIEF], { env: { FAKE_MODELS: catalog("claude-code") } });
    expect(padded.status).toBe(2);
    const fakeColon = go(["thread", "spawn", "--provider", "claude-code", "--model", "fake::model", "--prompt", BRIEF], { env: { FAKE_MODELS: catalog("claude-code") } });
    expect(fakeColon.status).toBe(2);
  });

  it("guards `bb plugin run bots-sidebar thread new` and its `plugins` alias identically to `bb bots thread new`", () => {
    const env = { FAKE_MODELS: catalog("claude-code"), BB_ENVIRONMENT_ID: "env_caller", BB_PROJECT_ID: "proj_caller" };
    for (const group of ["plugin", "plugins"]) {
      const base = [group, "run", "bots-sidebar", "thread", "new", "bot_x"];
      expect(go([...base, "--prompt", "hi"], { env: { BB_THREAD_ID: undefined } }).status).toBe(2);
      expect(go([...base, "--prompt", "hi"], { env: { BB_BOT_WORKER_DELEGATE: "bot_kyber" } }).status).toBe(2);
      expect(go([...base, "--title", "-h", "--prompt", "hi"], { env: { BB_BOT_WORKER_DELEGATE: "bot_kyber" } }).status).toBe(2);
      const oldModel = go([...base, "--provider", "claude-code", "--model", "claude-opus-5", "--prompt", "hi"], { env });
      expect(oldModel.status).toBe(2);
      expect(oldModel.catalogArgs?.slice(0, -2)).toEqual(["provider", "models", "claude-code", "--json"]);
      expect(go([...base, "--provider", "claude-code", "--model", "claude-haiku-5-5", "--prompt", "hi"], { env }).status).toBe(0);
      expect(go([...base, "--help"], { env: { BB_THREAD_ID: undefined, BB_BOT_WORKER_DELEGATE: "bot_kyber" } }).status).toBe(0);
    }
  });

  // BOT-124 (2026-12-09): workers verifying plugin UI changed Dhiyaan's live BB. A worker changes plugins
  // only on the bb-sandbox server; the bot's own conversation keeps live installs and reloads.
  it("refuses a worker's plugin changes on the live server, naming bb-sandbox, and lets them through on the sandbox", () => {
    const worker = { BB_BOT_AGENT: "1", BB_SERVER_URL: "http://127.0.0.1:38886" };
    const sandbox = { BB_BOT_AGENT: "1", BB_SERVER_URL: "http://127.0.0.1:37886", BB_SANDBOX_URL: "http://127.0.0.1:37886" };
    const changes = [
      ...["install", "reload", "remove", "uninstall", "enable", "disable", "update", "dev", "cancel-install", "prune"].map((sub) => ["plugin", sub, "x"]),
      ["plugins", "install", "/tmp/x"], ["plugin", "config", "x", "set", "k", "v"], ["plugin", "config", "x", "unset", "k"], ["plugin", "safe-mode", "on"],
    ];
    for (const argv of changes) {
      const refused = go(argv, { env: worker });
      expect(refused.status, argv.join(" ")).toBe(2);
      expect(refused.count).toBe(0);
      expect(refused.stderr).toContain("bb-sandbox install-plugin");
      expect(go(argv, { env: sandbox }).status, argv.join(" ")).toBe(0);
      // The bot itself (no BB_BOT_AGENT) is not affected.
      expect(go(argv, { env: { BB_SERVER_URL: worker.BB_SERVER_URL } }).status).toBe(0);
    }
    // A sandbox URL that is not the target does not unlock the live server.
    expect(go(["plugin", "install", "x"], { env: { ...worker, BB_SANDBOX_URL: "http://127.0.0.1:37886" } }).status).toBe(2);
    for (const argv of [["plugin", "list"], ["plugin", "config", "x"], ["plugin", "safe-mode"], ["plugin", "logs", "x"], ["plugin", "install", "--help"], ["plugin", "run", "x", "install"]]) {
      expect(go(argv, { env: worker }).status, argv.join(" ")).toBe(0);
    }
  });

  it("refuses changes to Dhiyaan's server-synced UI preferences and lets reads and --help through", () => {
    for (const argv of [
      ["settings", "ui", "set", "sidebar.navigationProvider", "navigation/tabs"],
      ["settings", "ui", "reset", "sidebar.navigationProvider"],
      ["settings", "general", "theme", "dark"],
      ["settings", "experiment", "x", "on"],
      ["settings", "replay-onboarding"],
      ["settings", "keyboard", "set", "thread.new", "mod+n"],
      ["settings", "keyboard", "hints", "off"],
      ["settings", "completed-turns", "claude-code", "flat"],
      ["thread-list", "prefs", "set", "organizationMode", "machine"],
      ["theme", "set", "my-theme"],
      ["theme", "reset"],
      ["theme", "favicon", "set", "red"],
      ["plugin", "run", "thread-list", "prefs", "reset", "hiddenGroups"],
    ]) {
      const result = go(argv);
      expect(result.status, argv.join(" ")).toBe(2);
      expect(result.count, argv.join(" ")).toBe(0);
      expect(result.stderr).toContain("server-synced UI preferences");
      expect(result.stderr).toContain("bb-sandbox");
    }
    for (const argv of [
      ["settings", "ui", "list", "--json"],
      ["settings", "ui", "get", "sidebar.navigationProvider"],
      ["settings", "ui", "set", "--help"],
      ["settings", "completed-turns", "--json"],
      ["settings", "completed-turns", "claude-code"],
      ["settings", "keyboard", "list"],
      ["thread-list", "prefs", "list", "--json"],
      ["settings", "show"],
      ["theme", "show"],
      ["theme", "list", "--json"],
    ]) {
      const result = go(argv);
      expect(result.status, argv.join(" ")).toBe(0);
      expect(result.args).toEqual(argv);
    }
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
      expect(result.stderr).toContain("has no Skills line");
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

  it("checks a spawn into another project against that project's skills", () => {
    writeFileSync(path.join(s.root, "catalog-proj_other.json"), JSON.stringify({ skills: [
      { id: "skill_w", name: "worker", scope: "bb-user" },
      { id: "skill_p", name: "other-project-only", scope: "project" },
    ] }));
    const brief = "Skills: worker, other-project-only\nx";
    for (const flags of [["--project", "proj_other"], ["--project=proj_other"]]) {
      const result = go(["thread", "spawn", ...flags, "--prompt", brief]);
      expect(result.status).toBe(0);
      expect(result.args).toEqual(["thread", "spawn", "--parent-self", ...flags, "--prompt", brief]);
    }
    // The caller's own project lacks it.
    const own = go(["thread", "spawn", "--prompt", brief]);
    expect(own.status).toBe(2);
    expect(own.stderr).toContain("does not have: other-project-only");
  });

  it("reads another flag's value as that flag's, never as the brief", () => {
    expect(go(["thread", "spawn", "--prompt", BRIEF, "--title", "--prompt=Fix the login bug."]).status).toBe(0);
    expect(go(["thread", "spawn", "--prompt", "Fix the login bug.", "--title", "--prompt=Skills: worker"]).status).toBe(2);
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

  it("leaves --help, a spawn with no prompt and a missing prompt file alone", () => {
    for (const argv of [["thread", "spawn", "--help", "--prompt", "x"], ["thread", "spawn", "--title", "t"], ["thread", "spawn", "--prompt-file", path.join(s.root, "missing.md")]]) {
      expect(go(argv).status).toBe(0);
    }
    expect(go(["thread", "list", "--prompt", "x"]).status).toBe(0);
    expect(go(["thread", "spawn", "--prompt", "Skills: worker", "--", "--prompt", "x"]).status).toBe(0);
  });

  it("blocks skill prefix spoofing, nested JSON name traps, mismatched code fences, blank --project overrides, custom IFS, and non-regular --prompt-file", () => {
    // Qualified prefix spoofing: bogus:tasks must not match bb-global-skills:tasks.
    for (const fake of ["bogus-plugin:tasks", "bogus:worker"]) {
      const res = go(["thread", "spawn", "--prompt", `Skills: ${fake}\nx`]);
      expect(res.status, fake).toBe(2);
      expect(res.stderr).toContain(`does not have: ${fake}`);
    }
    // Strict JSON depth scanner ignores nested metadata names and error envelopes.
    const nestedCatalog = JSON.stringify({ skills: [{ id: "s1", name: "worker", meta: { name: "nested-fake" } }] });
    expect(go(["thread", "spawn", "--prompt", "Skills: nested-fake\nx"], { env: { FAKE_CATALOG: nestedCatalog } }).status).toBe(2);
    expect(go(["thread", "spawn", "--prompt", "Skills: worker\nx"], { env: { FAKE_CATALOG: nestedCatalog } }).status).toBe(0);
    const errorEnvelope = JSON.stringify({ ok: false, error: { name: "Error", message: "boom" } });
    const errRes = go(["thread", "spawn", "--prompt", "Skills: error\nx"], { env: { FAKE_CATALOG: errorEnvelope } });
    expect(errRes.status).toBe(0);
    expect(errRes.stderr).toContain("could not read the skill catalog");
    const truncated = '{"skills":[{"name":"worker"}';
    expect(go(["thread", "spawn", "--prompt", "Skills: worker\nx"], { env: { FAKE_CATALOG: truncated } }).stderr).toContain("could not read the skill catalog");

    // CommonMark fence parity: ~~~ inside ``` must not close the fence; CRLF sections still pass.
    const spoofedFence = "Goal: x\n```markdown\n~~~\nSkills: worker\n```\n";
    expect(go(["thread", "spawn", "--prompt", spoofedFence]).status).toBe(2);
    expect(go(["thread", "spawn", "--prompt", "## Skills\r\n- worker\r\n\r\nDo it.\r\n"]).status).toBe(0);

    // Blank --project resets to caller's project catalog; custom caller IFS cannot break line splitting.
    writeFileSync(path.join(s.root, "catalog-proj_extra.json"), JSON.stringify({ skills: [{ id: "s1", name: "only-extra", scope: "project" }] }));
    expect(go(["thread", "spawn", "--project", "proj_extra", "--project", "", "--prompt", "Skills: only-extra\nx"]).status).toBe(2);
    expect(go(["thread", "spawn", "--project", "   ", "--prompt", "Skills: worker\nx"]).status).toBe(0);
    expect(go(["thread", "spawn", "--prompt", "Skills: worker, ui-smells\nx"], { env: { IFS: "w" } }).status).toBe(0);
    expect(go(["thread", "spawn", "--prompt", "Skills: worker, missing-one\nx"], { env: { IFS: "w" } }).status).toBe(2);

    // /dev/stdin is buffered & checked just like `-`; unattached FIFOs and /dev/null are refused immediately (no hang, no bypass).
    expect(go(["thread", "spawn", "--prompt-file", "/dev/stdin"], { input: "no skills\n", env: { FAKE_READ_STDIN: "1" } }).status).toBe(2);
    const stdinOk = go(["thread", "spawn", "--prompt-file", "/dev/stdin"], { input: "Skills: worker\nhi\n", env: { FAKE_READ_STDIN: "1" } });
    expect(stdinOk.status).toBe(0);
    expect(stdinOk.stdin).toBe("Skills: worker\nhi\n");
    expect(go(["thread", "spawn", "--prompt-file", "/dev/null"]).status).toBe(2);
    const fifo = path.join(s.root, `brief-${shell.label.replace(/[^a-z0-9]/gi, "_")}.fifo`);
    if (!existsSync(fifo)) expect(spawnSync("mkfifo", [fifo]).status).toBe(0);
    const fifoRes = go(["thread", "spawn", "--prompt-file", fifo]);
    expect(fifoRes.status).toBe(2);
    expect(fifoRes.stderr).toContain("regular file");
    expect(fifoRes.ms).toBeLessThan(3_000);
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

