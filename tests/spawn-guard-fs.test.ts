import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, expect, it, vi } from "vitest";
import { canRun, prepareSpawnGuardFs, realCliFrom } from "../lib/spawn-guard-fs";
import { spawnGuardScript } from "../lib/spawn-guard-script";

const work = mkdtempSync(path.join(tmpdir(), "spawn-guard-fs-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));
let n = 0;

function fixture() {
  const root = path.join(work, `case-${n += 1}`);
  const realCli = path.join(root, "daemon", "bb");
  mkdirSync(path.dirname(realCli), { recursive: true });
  writeFileSync(realCli, "#!/bin/sh\n");
  chmodSync(realCli, 0o755);
  return { root, baseDir: path.join(root, "host-data"), realCli };
}

it("writes <host data>/bot-bin/bb, executable, and reports the daemon's own bb", () => {
  const { baseDir, realCli } = fixture();
  const result = prepareSpawnGuardFs({ baseDir, env: { BB_CLI: realCli }, platform: "linux" })!;
  expect(result).toEqual({ wrapper: path.join(baseDir, "bot-bin", "bb"), realCli });
  expect(statSync(result.wrapper).mode & 0o777).toBe(0o755);
  expect(readFileSync(result.wrapper, "utf8")).toBe(spawnGuardScript({ selfDir: path.join(baseDir, "bot-bin") }));
});

it("leaves a current wrapper untouched, repairs its mode, and replaces a stale one without leaving temp files", () => {
  const { baseDir, realCli } = fixture();
  const { wrapper } = prepareSpawnGuardFs({ baseDir, env: { BB_CLI: realCli }, platform: "linux" })!;
  const inode = statSync(wrapper).ino;
  prepareSpawnGuardFs({ baseDir, env: { BB_CLI: realCli }, platform: "linux" });
  expect(statSync(wrapper).ino).toBe(inode);

  chmodSync(wrapper, 0o600);
  prepareSpawnGuardFs({ baseDir, env: { BB_CLI: realCli }, platform: "linux" });
  expect(statSync(wrapper).mode & 0o777).toBe(0o755);

  writeFileSync(wrapper, "#!/bin/sh\necho old\n");
  prepareSpawnGuardFs({ baseDir, env: { BB_CLI: realCli }, platform: "linux" });
  expect(readFileSync(wrapper, "utf8")).toContain("--parent-self");
  expect(statSync(wrapper).ino).not.toBe(inode);
  expect(readdirSync(path.dirname(wrapper))).toEqual(["bb"]);
});

it("survives many concurrent writers", async () => {
  const { baseDir, realCli } = fixture();
  await Promise.all(Array.from({ length: 20 }, async () => prepareSpawnGuardFs({ baseDir, env: { BB_CLI: realCli }, platform: "linux" })));
  const dir = path.join(baseDir, "bot-bin");
  expect(readdirSync(dir)).toEqual(["bb"]);
  expect(readFileSync(path.join(dir, "bb"), "utf8")).toBe(spawnGuardScript({ selfDir: dir }));
});

it("reports no real CLI when BB_CLI is unset, relative, missing, not executable, or the wrapper itself", () => {
  const { root, baseDir, realCli } = fixture();
  const wrapper = prepareSpawnGuardFs({ baseDir, env: {}, platform: "linux" })!.wrapper;
  const plain = path.join(root, "plain");
  writeFileSync(plain, "");
  chmodSync(plain, 0o644);
  const link = path.join(root, "link-to-wrapper");
  symlinkSync(wrapper, link);
  for (const value of [undefined, "", "  ", "bb", path.join(root, "nope"), plain, path.dirname(realCli), wrapper, link]) {
    expect(realCliFrom({ BB_CLI: value }, wrapper)).toBeNull();
  }
  expect(realCliFrom({ BB_CLI: ` ${realCli} ` }, wrapper)).toBe(realCli);
});

it("does nothing on Windows, where bb is a .cmd launcher", () => {
  const { baseDir, realCli } = fixture();
  expect(prepareSpawnGuardFs({ baseDir, env: { BB_CLI: realCli }, platform: "win32" })).toBeNull();
  expect(() => statSync(path.join(baseDir, "bot-bin"))).toThrow();
});

it("runs the wrapper once before handing it out, and hands out nothing a host cannot execute", () => {
  const { root, baseDir, realCli } = fixture();
  const blocked = vi.fn(() => false);
  // A noexec mount or a missing /bin/sh: BB's launcher would fail every `bb` call, so no guard.
  expect(prepareSpawnGuardFs({ baseDir, env: { BB_CLI: realCli }, platform: "linux", canRun: blocked })).toBeNull();
  expect(prepareSpawnGuardFs({ baseDir, env: { BB_CLI: realCli }, platform: "linux", canRun: blocked })).toBeNull();
  expect(blocked).toHaveBeenCalledTimes(2);
  const works = vi.fn(() => true);
  expect(prepareSpawnGuardFs({ baseDir, env: { BB_CLI: realCli }, platform: "linux", canRun: works })).not.toBeNull();
  prepareSpawnGuardFs({ baseDir, env: { BB_CLI: realCli }, platform: "linux", canRun: works });
  expect(works).toHaveBeenCalledTimes(1);

  // The real check: the written wrapper runs; a file the kernel will not execute does not.
  expect(canRun(path.join(baseDir, "bot-bin", "bb"))).toBe(true);
  const plain = path.join(root, "not-executable");
  writeFileSync(plain, "#!/bin/sh\nexit 0\n");
  chmodSync(plain, 0o644);
  expect(canRun(plain)).toBe(false);
  const badInterpreter = path.join(root, "bad-interpreter");
  writeFileSync(badInterpreter, "#!/nonexistent/sh\nexit 0\n");
  chmodSync(badInterpreter, 0o755);
  expect(canRun(badInterpreter)).toBe(false);
});

it("refuses a symlinked bot-bin directory and atomically replaces a symlinked wrapper without chmodding its target", () => {
  const { root, baseDir, realCli } = fixture();
  const outside = path.join(root, "outside");
  mkdirSync(outside, { recursive: true });
  mkdirSync(baseDir, { recursive: true });
  symlinkSync(outside, path.join(baseDir, "bot-bin"));
  expect(prepareSpawnGuardFs({ baseDir, env: { BB_CLI: realCli }, platform: "linux" })).toBeNull();
  expect(readdirSync(outside)).toEqual([]);

  rmSync(path.join(baseDir, "bot-bin"));
  const dir = path.join(baseDir, "bot-bin");
  mkdirSync(dir, { recursive: true });
  const target = path.join(outside, "target-bb");
  writeFileSync(target, spawnGuardScript({ selfDir: dir }));
  chmodSync(target, 0o600);
  symlinkSync(target, path.join(dir, "bb"));

  const prepared = prepareSpawnGuardFs({ baseDir, env: { BB_CLI: realCli }, platform: "linux" });
  expect(prepared).not.toBeNull();
  expect(lstatSync(path.join(dir, "bb")).isSymbolicLink()).toBe(false);
  expect(lstatSync(path.join(dir, "bb")).mode & 0o777).toBe(0o755);
  expect(lstatSync(target).mode & 0o777).toBe(0o600);
});
