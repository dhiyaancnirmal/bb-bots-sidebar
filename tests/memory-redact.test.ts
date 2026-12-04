// Ported from OpenMausBot, server/redact.test.ts (the redactSecretsInText and holdsCredential cases) at commit
// 8cb875b29d769a1f7b1af1f0b974ad07cfe046d3 (https://github.com/milind-soni/OpenMausBot). Copyright 2026 Milind Soni and
// OpenMausBot contributors. Licensed under the Apache License, Version 2.0. Modified: every key-shaped fixture is built
// with fakeKey(); the structured redactSecrets cases are dropped with that function.
import { describe, expect, it } from "vitest";

import { holdsCredential, redactSecretsInText } from "../lib/memory/redact";
import { fakeKey } from "./fake-keys";

describe("redactSecretsInText", () => {
  it("masks known key prefixes wherever they appear", () => {
    const alpha = "abcdefghijklmnopqrstuvwxyz0123456789";
    const cases: Array<[string, RegExp]> = [
      [`set ANTHROPIC_API_KEY=${fakeKey("sk-ant-api03-", alpha)}`, /sk-ant/],
      [`OpenAI: ${fakeKey("sk-proj-", `${alpha}ABCD`)}`, /sk-proj/],
      [`gh token ${fakeKey("gh" + "p_", alpha)}`, /ghp_/],
      [`fine-grained ${fakeKey("github_" + "pat_", `11ABCDEFG0${alpha}`)}`, /github_pat_/],
      [`slack ${fakeKey("xox" + "b-", `123456789012-1234567890123-${alpha.slice(0, 24)}`)}`, /xoxb-/],
      [`slack app ${fakeKey("xa" + "pp-", `1-A0123456789-1234567890123-${alpha.slice(0, 24)}`)}`, /xapp-|A0123456789/],
      [`aws ${fakeKey("AKIA", "IOSFODNN7EXAMPLE")} and more`, /IOSFODNN7EXAMPLE/],
      [`aws temporary ${fakeKey("ASIA", "IOSFODNN7EXAMPLE")} and more`, /IOSFODNN7EXAMPLE/],
      [`google ${fakeKey("AIza" + "SyA-", alpha.slice(0, 32))}`, /AIza/],
      [`npm ${fakeKey("npm" + "_", alpha)}`, /npm_[a-z]/],
      [`xai ${fakeKey("xai-", alpha)}`, /xai-/],
      [`groq ${fakeKey("gsk_", `${alpha}ABCD`)}`, /gsk_/],
      [`huggingface ${fakeKey("hf_", alpha)}`, /hf_/],
      [`gitlab ${fakeKey("glp" + "at-", alpha.slice(0, 20))}`, /glpat-[a-z]/],
      [`gitlab deploy ${fakeKey("gld" + "t-", alpha.slice(0, 20))}`, /gldt-[a-z]/],
      [`stripe ${fakeKey("sk_" + "live_", alpha)}`, /sk_live_[a-z]/],
      [`stripe test ${fakeKey("sk_" + "test_", alpha)}`, /sk_test_[a-z]/],
      [`webhook secret ${fakeKey("whsec" + "_", alpha)}`, /whsec_[a-z]/],
    ];
    for (const [input, leak] of cases) {
      const out = redactSecretsInText(input);
      expect(out, input).not.toMatch(leak);
      expect(out).toMatch(/«redacted \d+ chars»/);
    }
  });

  it.each([
    ["xai-", 20],
    ["gsk_", 40],
    ["hf_", 30],
  ] as const)("bounds %s masking without changing ordinary text", (prefix, minimum) => {
    const key = fakeKey(prefix, "a".repeat(minimum));
    const longer = key + "AB12";
    const text = `before "${key}", ${longer}; after ✓`;
    const expected = `before "«redacted ${key.length} chars»", «redacted ${longer.length} chars»; after ✓`;
    expect(redactSecretsInText(text)).toBe(expected);
    expect(redactSecretsInText(expected)).toBe(expected);
    for (const ordinary of [fakeKey(prefix, "a".repeat(minimum - 1)), `example_${key}`, `${prefix}example`]) {
      expect(redactSecretsInText(ordinary)).toBe(ordinary);
    }
  });

  it("masks JWTs, PEM private key blocks, and bearer tokens", () => {
    const jwt = fakeKey("eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.", "eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c");
    expect(redactSecretsInText(`token ${jwt} ok`)).toBe(`token «redacted ${jwt.length} chars» ok`);
    const pem = `-----BEGIN OPENSSH ${"PRIVATE KEY"}-----\nb3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZW\n-----END OPENSSH ${"PRIVATE KEY"}-----`;
    const out = redactSecretsInText(`here:\n${pem}\ndone`);
    expect(out).not.toContain("b3BlbnNzaC1r");
    expect(out).toMatch(/BEGIN OPENSSH PRIVATE KEY[\s\S]*«redacted \d+ chars»[\s\S]*END OPENSSH PRIVATE KEY/);
    expect(redactSecretsInText('curl -H "Authorization: Bearer abc.def-ghi_jkl123456789"')).toBe('curl -H "Authorization: Bearer «redacted 24 chars»"');
  });

  it("masks Basic credentials in an Authorization header", () => {
    // dXNlcjpodW50ZXIy is base64 for user:hunter2.
    expect(redactSecretsInText('curl -H "Authorization: Basic dXNlcjpodW50ZXIy" https://api.example.com')).toBe('curl -H "Authorization: Basic «redacted 16 chars»" https://api.example.com');
    expect(redactSecretsInText("Proxy-Authorization: basic YWxhZGRpbjpvcGVuc2VzYW1l")).toBe("Proxy-Authorization: basic «redacted 24 chars»");
    for (const s of ["Basic configuration is covered below", "Authorization: Basic YOUR_CREDENTIALS", "Authorization: Basic <base64>"]) {
      expect(redactSecretsInText(s), s).toBe(s);
    }
  });

  it("is byte-for-byte idempotent for PEM blocks", () => {
    const body = "c3VwZXItc2VjcmV0LXByaXZhdGUta2V5LWJ5dGVz";
    const once = redactSecretsInText(`before\n-----BEGIN ${"PRIVATE KEY"}-----\n${body}\n-----END ${"PRIVATE KEY"}-----\nafter`);
    expect(redactSecretsInText(once)).toBe(once);
    expect(once).toContain(`«redacted ${body.length} chars»`);
  });

  it("masks the value of a secret-shaped key=value or key: value, keeping the key", () => {
    expect(redactSecretsInText("export DATABASE_PASSWORD=hunter2hunter2")).toBe("export DATABASE_PASSWORD=«redacted 14 chars»");
    expect(redactSecretsInText('{"api_key": "abcd1234efgh5678"}')).toBe('{"api_key": "«redacted 16 chars»"}');
    expect(redactSecretsInText("client_secret: 'zzzz-yyyy-xxxx-1'")).toBe("client_secret: '«redacted 16 chars»'");
    expect(redactSecretsInText("--token=abc123def456")).toBe("--token=«redacted 12 chars»");
  });

  it("masks an assignment to any name ending in KEY, whatever the value looks like", () => {
    expect(redactSecretsInText(`OPENAI_API_KEY=${fakeKey("sk-", "a".repeat(20))} pnpm test`)).toBe("OPENAI_API_KEY=«redacted 23 chars» pnpm test");
    expect(redactSecretsInText("X_KEY=value pnpm test")).toBe("X_KEY=«redacted 5 chars» pnpm test");
  });

  it("masks the password in a URL's userinfo, keeping the user and the host", () => {
    expect(redactSecretsInText("psql postgres://maus:s3cret@db.internal:5432/app")).toBe("psql postgres://maus:«redacted 6 chars»@db.internal:5432/app");
    expect(redactSecretsInText("curl https://user:p%40ss@host/path")).toBe("curl https://user:«redacted 6 chars»@host/path");
  });

  it("masks the value of a secret-naming flag, in both spellings", () => {
    expect(redactSecretsInText("gh auth login --token abc123")).toBe("gh auth login --token «redacted 6 chars»");
    expect(redactSecretsInText("tool --password=hunter2 --api-key 'k1' --secret s")).toBe("tool --password=«redacted 7 chars» --api-key '«redacted 2 chars»' --secret «redacted 1 chars»");
    expect(redactSecretsInText("tool --token --verbose")).toBe("tool --token --verbose");
  });

  it("leaves ordinary memory text, code, hashes and URLs alone", () => {
    for (const s of [
      "hotkey=cmd+k keyboard=qwerty monkey=business",
      "https://host:8080/path and user@host",
      "git log --tokens-are-not-a-flag --passwords",
      "the key: patience",
      "the keyboard shortcut is cmd-k",
      "git commit 3f2a9c1e7b4d5a6f8e9c0b1a2d3e4f5a6b7c8d9e",
      "https://example.com/path?page=2&sort=asc",
      "const token = await getToken(); // fetches later",
      "password: (leave blank to keep the current one)",
      "Bearer tokens are sent in the Authorization header",
      "- 2026-12-01 · from thread thr_abc · Dhiyaan prefers short PR titles",
      "sk-8",
    ]) expect(redactSecretsInText(s), s).toBe(s);
  });
});

describe("holdsCredential", () => {
  it("knows a provider key or a private key block, never a name, a placeholder or code that reads one", () => {
    for (const text of [
      `{"apiKey": "${fakeKey("sk-ant-api03-", "0123456789abcdefABCD")}"}`,
      `GITHUB_TOKEN=${fakeKey("gh" + "p_", "0123456789abcdefghij0123")}`,
      `-----BEGIN OPENSSH ${"PRIVATE KEY"}-----\nabc\n`,
      `aws_access_key_id = ${fakeKey("AKIA", "ABCDEFGHIJKLMNOP")}`,
      `stripe.secret = "${fakeKey("sk_" + "live_", "0123456789abcdefABCD")}"`,
    ]) expect(holdsCredential(text), text).toBe(true);
    for (const text of [
      "token = os.environ['GITHUB_TOKEN']", "API_KEY=your-key-here", "Authorization: Bearer YOUR_TOKEN_HERE",
      "Keep credentials out of the repo.", "-----BEGIN PUBLIC KEY-----", "GITLAB_TOKEN=glpat-your-token-here",
    ]) expect(holdsCredential(text), text).toBe(false);
  });
});
