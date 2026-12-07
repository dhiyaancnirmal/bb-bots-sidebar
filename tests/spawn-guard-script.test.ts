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
// `bb provider models` (the model guard's catalog lookup) prints $FAKE_CATALOG and records its own
// argv in catalog-args, leaving args and count to the launch itself.
const FAKE_BB = `#!/bin/sh
if [ "\${1:-} \${2:-}" = "provider models" ]; then
  : > "$OUT/catalog-args"
  for arg do printf '%s\\0' "$arg" >> "$OUT/catalog-args"; done
  printf '%s\\0%s\\0' "\${BB_CLI:-}" "\${BB_CLI_REEXEC:-}" >> "$OUT/catalog-args"
  [ -n "\${FAKE_CATALOG_HANG:-}" ] && sleep "$FAKE_CATALOG_HANG"
  [ -n "\${FAKE_CATALOG:-}" ] && cat "$FAKE_CATALOG"
  exit "\${FAKE_CATALOG_EXIT:-0}"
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
  chmodSync(realCli, 0o755);
  const guard = prepareSpawnGuardFs({ baseDir: path.join(root, dirName), env: { BB_CLI: realCli }, platform: "linux" })!;
  return { root, out, realDir, realCli, wrapper: guard.wrapper, wrapperDir: path.dirname(guard.wrapper) };
}

type Run = { status: number | null; stdout: string; stderr: string; args: string[] | null; bbCli: string; reexec: string; stdin: string | null; count: number; catalogArgs: string[] | null; ms: number };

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
    catalogArgs: catalogArgs === null ? null : catalogArgs.split("\0").slice(0, -1),
    ms,
  };
  for (const name of ["args", "env", "stdin", "count", "catalog-args"]) rmSync(path.join(s.out, name), { force: true });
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

const TRICKY = ["--prompt", "fix the `bb` call; echo $(whoami) and $HOME, 'single' \"double\" *.ts", "--title", "two  spaces\nand a newline", "--model", ""];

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
    const prompt = "line one\nline `two` $(three)\n\n'four'\n";
    const result = go(["thread", "spawn", "--prompt-file", "-", "--json"], { input: prompt, env: { FAKE_READ_STDIN: "1", FAKE_EXIT: "7" } });
    expect(result.args).toEqual(["thread", "spawn", "--parent-self", "--prompt-file", "-", "--json"]);
    expect(result.stdin).toBe(prompt);
    expect(result.stdout).toBe("real-stdout\n");
    expect(result.stderr).toBe("real-stderr\n");
    expect(result.status).toBe(7);
  });

  it("puts --parent-self before `--`, and ignores parent flags after it", () => {
    const argv = ["thread", "spawn", "--prompt", "x", "--", "--parent-self", "--help"];
    expect(go(argv).args).toEqual(["thread", "spawn", "--parent-self", "--prompt", "x", "--", "--parent-self", "--help"]);
  });

  it.each([
    [["--parent-self"]],
    [["--parent-thread", "thr_other"]],
    [["--parent-thread=thr_other"]],
    [["-h"]],
    [["--help"]],
  ])("leaves `bb thread spawn` with %j alone", (flags) => {
    const argv = ["thread", "spawn", "--prompt", "x", ...flags];
    expect(go(argv).args).toEqual(argv);
    expect(go(["thread", "create", ...flags, "--prompt", "x"]).args).toEqual(["thread", "create", ...flags, "--prompt", "x"]);
  });

  it("leaves a spawn alone with BB_ALLOW_UNPARENTED=1 or outside a thread", () => {
    const argv = ["thread", "spawn", "--prompt", "x"];
    expect(go(argv, { env: { BB_ALLOW_UNPARENTED: "1" } }).args).toEqual(argv);
    expect(go(argv, { env: { BB_THREAD_ID: "" } }).args).toEqual(argv);
    expect(go(argv, { env: { BB_THREAD_ID: undefined } }).args).toEqual(argv);
    expect(go(argv, { env: { BB_ALLOW_UNPARENTED: "0" } }).args).toEqual(["thread", "spawn", "--parent-self", "--prompt", "x"]);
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
    const claude = { FAKE_CATALOG: catalog("claude-code") };
    const spawn = (provider: string, model: string, ...rest: string[]) => ["thread", "spawn", "--provider", provider, "--model", model, ...rest];

    it("refuses a model the catalog does not list, naming its family and the catalog command", () => {
      const result = go(spawn("claude-code", "claude-haiku-4-5", "--prompt", "x"), { env: claude });
      expect(result.status).toBe(2);
      expect(result.args).toBeNull();
      expect(result.stdout).toBe("");
      expect(result.stderr).toBe("bb: claude-code has no model claude-haiku-4-5. The newest in its family is claude-haiku-5-5 (also listed: claude-haiku-4-5-20251001): use --model claude-haiku-5-5. See the catalog: bb provider models claude-code\n");
      expect(result.catalogArgs).toEqual(["provider", "models", "claude-code", "--json", s.realCli, "1"]);
    });

    it("refuses an older release in its family and names the newest", () => {
      const result = go(spawn("claude-code", "claude-opus-5", "--prompt", "x"), { env: claude });
      expect(result.status).toBe(2);
      expect(result.args).toBeNull();
      expect(result.stderr).toContain("The newest in its family is claude-opus-5-5: use --model claude-opus-5-5.");
      expect(result.stderr).toContain("Only if Dhiyaan explicitly asked for claude-opus-5, rerun with BB_SPAWN_ALLOW_MODEL=claude-opus-5.");
      const codex = go(spawn("codex", "gpt-6.1-sol"), { env: { FAKE_CATALOG: catalog("codex") } });
      expect(codex.status).toBe(2);
      expect(codex.stderr).toContain("use --model gpt-6.2-sol.");
    });

    it("starts the newest release of a family, and catalog IDs with no single version", () => {
      const ok = go(spawn("claude-code", "claude-haiku-5-5", "--prompt", "x"), { env: claude });
      expect(ok.status).toBe(0);
      expect(ok.args).toEqual(["thread", "spawn", "--parent-self", "--provider", "claude-code", "--model", "claude-haiku-5-5", "--prompt", "x"]);
      expect(ok.stderr).toBe("real-stderr\n");
      expect(ok.ms).toBeLessThan(3_000);
      expect(go(spawn("codex", "gpt-6.1-terra"), { env: { FAKE_CATALOG: catalog("codex") } }).status).toBe(0);
      for (const model of ["swe-2-1-medium", "fusion-claude-opus-5-5-medium-sidekick-swe-2-1-medium", "adaptive"]) {
        expect(go(spawn("acp-devin", model), { env: { FAKE_CATALOG: catalog("acp-devin") } }).status).toBe(0);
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
      const prompt = "--model=gpt-6.3-terra is in a patch. Check it.";
      const result = go(spawn("codex", "gpt-6.1-terra", "--prompt", prompt, "--title", "--model"), { env: { FAKE_CATALOG: catalog("codex") } });
      expect(result.status).toBe(0);
      expect(result.args).toEqual(["thread", "spawn", "--parent-self", "--provider", "codex", "--model", "gpt-6.1-terra", "--prompt", prompt, "--title", "--model"]);
      expect(go(["thread", "spawn", "--provider", "codex", "--prompt", "--model=gpt-6.1-sol"], { env: { FAKE_CATALOG: catalog("codex") } }).catalogArgs).toBeNull();
    });

    it("only age-checks a Switchable ID its catalog leaves out", () => {
      const env = { FAKE_CATALOG: catalog("bots-switchable") };
      // A harness whose discovery failed, or that lists only aliases on this machine, is missing from the list.
      expect(go(spawn("bots-switchable", "claude::claude-opus-5-5"), { env: { FAKE_CATALOG: written('[{"id":"codex::gpt-6.2-sol"}]') } }).status).toBe(0);
      expect(go(spawn("bots-switchable", "devin::swe-2-1-medium"), { env }).status).toBe(0);
      const old = go(spawn("bots-switchable", "codex::gpt-6.1-sol"), { env });
      expect(old.status).toBe(2);
      expect(old.stderr).toContain("use --model codex::gpt-6.2-sol.");
    });

    it("keeps stdin, stdout and the exit code of a checked launch", () => {
      const prompt = "brief `one`\n$(two)\n";
      const result = go(spawn("claude-code", "claude-opus-5-5", "--prompt-file", "-"), { input: prompt, env: { ...claude, FAKE_READ_STDIN: "1", FAKE_EXIT: "7" } });
      expect(result.stdin).toBe(prompt);
      expect(result.stdout).toBe("real-stdout\n");
      expect(result.status).toBe(7);
    });

    it.each([
      ["no --model", ["thread", "spawn", "--provider", "claude-code", "--prompt", "x"], {}],
      ["no --provider", ["thread", "spawn", "--model", "claude-haiku-4-5"], {}],
      ["--help", ["thread", "spawn", "--provider", "claude-code", "--model", "claude-haiku-4-5", "--help"], {}],
      ["flags after --", ["thread", "spawn", "--", "--provider", "claude-code", "--model", "claude-haiku-4-5"], {}],
      ["outside a thread", ["thread", "spawn", "--provider", "claude-code", "--model", "claude-haiku-4-5"], { BB_THREAD_ID: undefined }],
      ["other commands", ["thread", "list", "--provider", "claude-code", "--model", "claude-haiku-4-5"], {}],
    ])("does not check with %s", (_label, argv, env) => {
      const result = go(argv as string[], { env: { ...claude, ...env } });
      expect(result.status).toBe(0);
      expect(result.args).not.toBeNull();
      expect(result.catalogArgs).toBeNull();
    });

    it.each([
      ["exits non-zero", { FAKE_CATALOG_EXIT: "1" }],
      ["lists no models (unknown provider)", { FAKE_CATALOG: written("[]\n") }],
      ["prints an error object", { FAKE_CATALOG: written('{"ok": false, "error": {"code": "x", "message": "boom"}}') }],
      ["is cut short", { FAKE_CATALOG: written('[{"id": "claude-opus-5-5"}, {"id": "claude-opus-') }],
      ["is not JSON", { FAKE_CATALOG: written("Models for claude-code:\nclaude-opus-5-5\n") }],
      ["has an object with no id", { FAKE_CATALOG: written('[{"model": "claude-haiku-4-5"}]') }],
    ])("starts the thread with one warning when the catalog %s", (_label, env) => {
      const result = go(spawn("claude-code", "claude-haiku-4-5", "--prompt", "x"), { env });
      expect(result.status).toBe(0);
      expect(result.args).toEqual(["thread", "spawn", "--parent-self", "--provider", "claude-code", "--model", "claude-haiku-4-5", "--prompt", "x"]);
      expect(result.stderr).toBe("bb: could not read the claude-code model catalog, so --model claude-haiku-4-5 was not checked; starting anyway.\nreal-stderr\n");
    });

    it("gives up on a catalog that does not answer in time and starts the thread", () => {
      const result = go(spawn("claude-code", "claude-haiku-4-5"), { env: { ...claude, FAKE_CATALOG_HANG: "8", BB_SPAWN_GUARD_CATALOG_TIMEOUT: "1" } });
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

  it("runs the real CLI as itself with BB_CLI_REEXEC=1, so it never re-execs back to the wrapper", () => {
    const direct = go(["thread", "spawn", "--prompt", "x"]);
    expect(direct.bbCli).toBe(s.realCli);
    expect(direct.reexec).toBe("1");
    expect(direct.count).toBe(1);
    // The agent's `bb` is BB's launcher: it re-execs to $BB_CLI (the wrapper), which runs it once more.
    const viaLauncher = go(["thread", "spawn", "--prompt", "x"], { entry: "real" });
    expect(viaLauncher.count).toBe(2);
    expect(viaLauncher.args).toEqual(["thread", "spawn", "--parent-self", "--prompt", "x"]);
    expect(viaLauncher.status).toBe(0);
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
    const result = run(shell, s, ["thread", "spawn", "--prompt", "x"], { env: { BB_BOT_REAL_CLI: undefined } });
    expect(result.status).toBe(0);
    expect(result.args).toEqual(["thread", "spawn", "--parent-self", "--prompt", "x"]);
  });
});

