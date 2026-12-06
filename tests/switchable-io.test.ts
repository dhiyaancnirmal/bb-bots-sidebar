// The switchable bridge's process edges: stdout framing, atomic 0600 state files, env helpers,
// composite ids and the Provider Rail's pstack defaults.
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { installStdoutTap } from "../lib/switchable/stdout-tap";
import { filePersistence } from "../lib/switchable/persistence";
import { childLaunch, harnessEnv, takeSwitchEnv } from "../lib/switchable/env";
import { HARNESSES, HARNESS_SPECS, SWITCHABLE_PROVIDER_ID, harnessForProvider, harnessOf, joinModel, splitModel } from "../lib/switchable/harnesses";
import { PSTACK_DEFAULTS, isCappedEffort, isCappedModel, matchCatalogModel, parsePstackTuples, presetExecution, toggleFavorite } from "../lib/switchable/rail";
import { handoffNote, NOTE_MAX_CHARS, pushTurn, TRANSCRIPT_KEEP, type Turn } from "../lib/switchable/handoff-note";
import { parseCommandOverride } from "../lib/switchable/provider";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function fakeStream(returns = true) {
  const writes: { data: string; encoding?: string }[] = [];
  const stream = {
    write(data: string, encodingOrCallback?: string | ((error?: Error | null) => void), maybeCallback?: (error?: Error | null) => void) {
      const encoding = typeof encodingOrCallback === "string" ? encodingOrCallback : undefined;
      const callback = typeof encodingOrCallback === "function" ? encodingOrCallback : maybeCallback;
      writes.push({ data, encoding });
      callback?.(null);
      return returns;
    },
  };
  return { stream, writes, text: () => writes.map((write) => write.data).join("") };
}

describe("stdout tap", () => {
  it("frames partial chunks, split multi-byte characters and several lines per chunk", () => {
    const { stream, text } = fakeStream();
    const seen: string[] = [];
    installStdoutTap(stream, (line) => { seen.push(line); return [line]; });
    stream.write('{"a":');
    stream.write('1}\n{"b":"é');
    const bytes = Buffer.from('ü"}\n{"c":3}\n', "utf8");
    stream.write(bytes.subarray(0, 1) as unknown as string);
    stream.write(bytes.subarray(1) as unknown as string);
    expect(seen).toEqual(['{"a":1}', '{"b":"éü"}', '{"c":3}']);
    expect(text()).toBe('{"a":1}\n{"b":"éü"}\n{"c":3}\n');
  });

  it("returns the real stream's backpressure and runs the caller's callback", async () => {
    const { stream } = fakeStream(false);
    installStdoutTap(stream, (line) => [line]);
    let called = 0;
    expect(stream.write("x\n", () => { called++; })).toBe(false);
    expect(stream.write("partial", () => { called++; })).toBe(true);
    await Promise.resolve();
    expect(called).toBe(2);
  });

  it("forwards the original line when the transform throws, and drops lines it swallows", () => {
    const { stream, text } = fakeStream();
    const errors: unknown[] = [];
    installStdoutTap(stream, (line) => { if (line === "boom") throw new Error("bug"); return line === "drop" ? [] : [line]; }, (error) => errors.push(error));
    stream.write("boom\ndrop\nkeep\n");
    expect(text()).toBe("boom\nkeep\n");
    expect(errors).toHaveLength(1);
  });

  it("refuses a second install, emits around the transform and restores the stream on uninstall", () => {
    const { stream, text } = fakeStream();
    const original = stream.write;
    const tap = installStdoutTap(stream, () => ["rewritten"]);
    expect(() => installStdoutTap(stream, (line) => [line])).toThrow(/already installed/);
    tap.emit('{"own":true}');
    stream.write("x\n");
    stream.write("tail");
    tap.uninstall();
    expect(stream.write).toBe(original);
    expect(text()).toBe('{"own":true}\nrewritten\ntail');
  });
});

describe("bridge state files", () => {
  it("writes threads.json and model-names.json atomically with 0600 and leaves no temp files", () => {
    const dir = mkdtempSync(join(tmpdir(), "switchable-state-"));
    dirs.push(dir);
    writeFileSync(join(dir, "threads.json"), "{}", { mode: 0o644 });
    const persistence = filePersistence(dir);
    const state = { "thread-1": { harness: "codex" as const, model: "codex::gpt-6.2-sol", transcript: [], switches: [], updatedAt: 1 } };
    persistence.saveThreads(state);
    persistence.saveModelNames({ "codex::gpt-6.2-sol": "Codex · GPT-6.2 Sol" });
    expect(readdirSync(dir).sort()).toEqual(["model-names.json", "threads.json"]);
    for (const name of ["threads.json", "model-names.json"]) expect(statSync(join(dir, name)).mode & 0o777).toBe(0o600);
    expect(persistence.loadThreads()).toEqual(state);
    expect(JSON.parse(readFileSync(join(dir, "model-names.json"), "utf8"))).toEqual({ "codex::gpt-6.2-sol": "Codex · GPT-6.2 Sol" });
  });

  it("starts empty from a missing or torn file instead of failing", () => {
    const dir = mkdtempSync(join(tmpdir(), "switchable-state-"));
    dirs.push(dir);
    expect(filePersistence(dir).loadThreads()).toEqual({});
    writeFileSync(join(dir, "threads.json"), '{"thread-1": {"harn');
    expect(filePersistence(dir).loadThreads()).toEqual({});
  });
});

describe("composite model ids", () => {
  it("round-trips every harness and rejects unknown or empty parts", () => {
    for (const harness of HARNESSES) {
      expect(splitModel(joinModel(harness, "some-model"))).toEqual({ harness, native: "some-model" });
      expect(harnessForProvider(HARNESS_SPECS[harness].nativeProviderId)).toBe(harness);
      expect(harnessOf({ providerId: SWITCHABLE_PROVIDER_ID, model: joinModel(harness, "x") })).toBe(harness);
      expect(harnessOf({ providerId: HARNESS_SPECS[harness].nativeProviderId, model: "x" })).toBe(harness);
    }
    expect(splitModel("codex::model::with::colons")).toEqual({ harness: "codex", native: "model::with::colons" });
    for (const bad of [null, undefined, "", "codex", "::x", "codex::", "gemini::x", "CLAUDE::x"]) expect(splitModel(bad)).toBeNull();
    expect(harnessForProvider("pi")).toBeNull();
  });
});

describe("env isolation helpers", () => {
  it("takes every BB_SWITCH_* var out of an environment", () => {
    const env: Record<string, string | undefined> = { PATH: "/bin", BB_SWITCH_CLAUDE_X: "1", BB_SWITCH_DEVIN_Y: "2" };
    expect(takeSwitchEnv(env)).toEqual({ BB_SWITCH_CLAUDE_X: "1", BB_SWITCH_DEVIN_Y: "2" });
    expect(env).toEqual({ PATH: "/bin" });
  });

  it("never maps a forbidden, malformed or double-prefixed name", () => {
    expect(harnessEnv("claude", {
      BB_SWITCH_CLAUDE_CLAUDE_CONFIG_DIR: "/x", BB_SWITCH_CLAUDE_CODEX_HOME: "/y", BB_SWITCH_CLAUDE_BB_SWITCH_CODEX_TOKEN: "z",
      "BB_SWITCH_CLAUDE_BAD-NAME": "w", BB_SWITCH_CLAUDE_OK: "ok", BB_SWITCH_CODEX_OK: "codex",
    })).toEqual({ OK: "ok" });
  });

  it("uses a process-inherited prefix only for its own harness, and keeps an explicit command override", () => {
    const launch = { ...HARNESS_SPECS.devin.acpLaunchSpec, command: "/opt/devin-custom" };
    const child = childLaunch("devin", launch, undefined, { BB_SWITCH_DEVIN_BB_UNIFIED_POOL_DEVIN_URL: "u", BB_SWITCH_CLAUDE_ANTHROPIC_AUTH_TOKEN: "t" });
    expect(child).toEqual({ envVars: undefined, pooled: true, acpLaunchSpec: { ...launch, env: { BB_UNIFIED_POOL_DEVIN_URL: "u" } } });
    expect(childLaunch("devin", HARNESS_SPECS.devin.acpLaunchSpec, {}).acpLaunchSpec.command).toBe("devin");
  });

  it("parses settings command overrides and ignores blank ones", () => {
    expect(parseCommandOverride("devin", "  devin-pool acp --process-model in-process ")).toMatchObject({ command: "devin-pool", args: ["acp", "--process-model", "in-process"] });
    expect(parseCommandOverride("codex", "")).toEqual(HARNESS_SPECS.codex.acpLaunchSpec);
    expect(parseCommandOverride("codex", "bad\0cmd")).toEqual(HARNESS_SPECS.codex.acpLaunchSpec);
  });
});

describe("handoff note", () => {
  it("keeps the newest turns within the cap, oldest first", () => {
    const transcript: Turn[] = [];
    for (let i = 0; i < TRANSCRIPT_KEEP + 10; i++) pushTurn(transcript, { role: i % 2 ? "assistant" : "user", text: `turn ${i} ${"x".repeat(1_000)}`, by: "Claude Code · opus" });
    expect(transcript).toHaveLength(TRANSCRIPT_KEEP);
    const note = handoffNote(transcript, "Claude Code · opus", "Codex");
    expect(note.length).toBeLessThan(NOTE_MAX_CHARS + 1_000);
    expect(note).toContain(`turn ${TRANSCRIPT_KEEP + 9}`);
    expect(note).not.toContain("turn 0 ");
    expect(note.indexOf(`turn ${TRANSCRIPT_KEEP + 8}`)).toBeLessThan(note.indexOf(`turn ${TRANSCRIPT_KEEP + 9}`));
    expect(handoffNote([], "A", "B")).toContain("(no earlier messages)");
  });
});

describe("Provider Rail defaults", () => {
  it("seeds one uncapped pstack tuple per harness", () => {
    expect(PSTACK_DEFAULTS.map((preset) => `${preset.providerId}:${preset.model}:${preset.reasoningLevel ?? ""}`)).toEqual([
      "claude-code:claude-opus-5-5:medium", "codex:gpt-6.2-sol:high", "acp-antigravity:gemini-4-neon:high", "acp-devin:swe-2-1-medium:",
    ]);
    expect(PSTACK_DEFAULTS.map((preset) => preset.label)).toEqual(["Claude Opus 5.5", "GPT-6.2 Sol", "Gemini 4 Neon", "SWE-2.1 Medium"]);
  });

  it("parses the pstack file format and skips capped models and max effort", () => {
    const presets = parsePstackTuples(`# comment
feature: claude-code:claude-fable-5-2:medium, claude-code:claude-opus-5-5:max, claude-code:claude-sonnet-5-5:high
reviewers: codex:gpt-astra:high, codex:gpt-6.2-sol:high
swarm: acp-devin:swe-2-flash, acp-devin:swe-2-1-medium
other: pi:model:high`);
    expect(presets.map((preset) => preset.model)).toEqual(["claude-sonnet-5-5", "gpt-6.2-sol", "swe-2-1-medium"]);
    expect(isCappedModel("Claude Fable 5.2")).toBe(true);
    expect(isCappedModel("SWE-2 Flash")).toBe(true);
    expect(isCappedModel("gpt-6.2-sol")).toBe(false);
    expect(isCappedEffort("max")).toBe(true);
    expect(isCappedEffort("ultra")).toBe(true);
    expect(isCappedEffort("xhigh")).toBe(false);
    expect(isCappedEffort("high")).toBe(false);
  });

  it("maps a preset onto either path and matches it against a live catalog", () => {
    const codex = PSTACK_DEFAULTS.find((preset) => preset.harness === "codex")!;
    expect(presetExecution(codex, "switchable")).toEqual({ providerId: SWITCHABLE_PROVIDER_ID, model: "codex::gpt-6.2-sol", reasoningLevel: "high" });
    expect(presetExecution(codex, "native")).toEqual({ providerId: "codex", model: "gpt-6.2-sol", reasoningLevel: "high" });
    expect(matchCatalogModel([{ id: "codex::gpt-6.2-sol", displayName: "Codex · GPT-6.2 Sol" }], codex, "switchable")?.id).toBe("codex::gpt-6.2-sol");
    expect(matchCatalogModel([{ id: "codex::gpt_6.2_sol", displayName: "x" }], codex, "switchable")?.id).toBe("codex::gpt_6.2_sol");
    expect(matchCatalogModel([{ id: "claude::gpt-6.2-sol", displayName: "x" }], codex, "switchable")).toBeNull();
    expect(matchCatalogModel([{ id: "opus", displayName: "Claude Opus 5.5" }], PSTACK_DEFAULTS[0]!, "native")?.id).toBe("opus");
  });

  it("pins newest first, unpins, and refuses a 13th pin", () => {
    const twelve = Array.from({ length: 12 }, (_, i) => `codex|m${i}`);
    expect(toggleFavorite(["codex|a"], "codex|b", true)).toEqual(["codex|b", "codex|a"]);
    expect(toggleFavorite(["codex|a", "codex|b"], "codex|a", false)).toEqual(["codex|b"]);
    expect(toggleFavorite(twelve, "codex|m3", true)[0]).toBe("codex|m3");
    expect(() => toggleFavorite(twelve, "codex|new", true)).toThrow(/at most 12/);
    expect(() => toggleFavorite([], "nobar", true)).toThrow(/Choose a model/);
  });
});
