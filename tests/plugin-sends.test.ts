import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

// The rule (BOT-50): every message this plugin sends that is not Dhiyaan's own words names a sender
// thread, so BB draws it as a message from an agent and never as his right-aligned bubble. All sends
// go through sendFromThread (lib/plugin-send.ts), whose type requires the sender.
//
// The TypeScript checker resolves every reference in the plugin's sources to its declaration, so a
// call is found however it is reached: `bb.sdk.threads.send(...)`, `threads["send"]`, a destructured
// `const { send } = bb.sdk.threads`, or an alias of the area.

const root = join(__dirname, "..");
type Member = "send" | "start";
// SDK members that put a message into a thread, by declaring interface.
const MEMBERS: Record<string, Record<string, Member>> = {
  ThreadsArea: { send: "send", spawn: "start", fork: "start" },
  ThreadQueuedMessagesArea: { create: "send", send: "send" },
};
// Thread starts carry a first message too. These are the allowed ones, by file and count.
const ALLOWED_STARTS: Record<string, number> = {
  // A bot start and a fork from the composer: the first message is his own words. A bot start from
  // bb bots thread new in an agent's thread is framed as from that agent: BB has no sender for a
  // top-level start. Branch conversation (Wave 5) forks with no input at all, so nothing is drawn
  // and no turn runs.
  "server.ts": 3,
  // A harness switch / failover continuation: the handoff is agent-only, and a failover retry
  // resends his visible message.
  "lib/harness-switch-server.ts": 1,
  // A new chat from the sidebar composer: his words.
  "components/ob/sidebar.tsx": 1,
  // The stand-in sender: one agent-only line that is deleted before it can run.
  "lib/plugin-send.ts": 1,
};

function sdkMember(symbol: ts.Symbol | undefined): Member | null {
  for (const declaration of symbol?.declarations ?? []) {
    if (!declaration.getSourceFile().fileName.includes("@get-bb/plugin-sdk")) continue;
    const owner = declaration.parent;
    if (!ts.isInterfaceDeclaration(owner) && !ts.isTypeLiteralNode(owner)) continue;
    const ownerName = ts.isInterfaceDeclaration(owner) ? owner.name.text : ts.isTypeAliasDeclaration(owner.parent) ? owner.parent.name.text : "";
    const member = MEMBERS[ownerName]?.[symbol!.name];
    if (member) return member;
  }
  return null;
}

function references(extra: readonly string[] = []) {
  const config = ts.readConfigFile(join(root, "tsconfig.json"), ts.sys.readFile);
  const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, root);
  const program = ts.createProgram([...parsed.fileNames, ...extra.map((file) => join(root, file))], parsed.options);
  const checker = program.getTypeChecker();
  const found: { file: string; member: Member; line: number }[] = [];
  for (const source of program.getSourceFiles()) {
    const file = relative(root, source.fileName);
    if (source.isDeclarationFile || file.startsWith("..") || file.startsWith("node_modules") || (file.startsWith("tests/") && !extra.includes(file))) continue;
    const visit = (node: ts.Node) => {
      let symbol: ts.Symbol | undefined;
      if (ts.isPropertyAccessExpression(node)) symbol = checker.getSymbolAtLocation(node.name);
      else if (ts.isElementAccessExpression(node)) symbol = checker.getSymbolAtLocation(node.argumentExpression);
      else if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent)) {
        const key = node.propertyName ?? node.name;
        const type = checker.getTypeAtLocation(node.parent);
        symbol = ts.isIdentifier(key) || ts.isStringLiteral(key) ? type.getProperty(key.text) : undefined;
      }
      const member = sdkMember(symbol);
      if (member) found.push({ file, member, line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1 });
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return found;
}

const FIXTURE = "tests/fixtures/senderless-sends.ts";

describe("plugin sends", () => {
  const found = references([FIXTURE]);
  const plugin = found.filter(({ file }) => file !== FIXTURE);

  it("are found however the SDK's send is reached (BOT-55)", () => {
    expect(found.filter(({ file }) => file === FIXTURE).map(({ line }) => line)).toEqual([6, 7, 8, 9]);
  });

  it("go through sendFromThread, which requires a sender thread", () => {
    const sends = plugin.filter((reference) => reference.member === "send");
    // Two sends, both in lib/plugin-send.ts: sendFromThread (sender required) and sendUserWords, the one
    // sender-less send, for his own answers from the Questions panel (it requires userWordsPart()).
    expect(sends.map(({ file }) => file), "send with sendFromThread from lib/plugin-send.ts so BB never draws the message as Dhiyaan's").toEqual(["lib/plugin-send.ts", "lib/plugin-send.ts"]);
  });

  it("send his own words only from the Questions panel's answer", () => {
    const callers = readdirSync(join(root, "lib")).filter((file) => file.endsWith(".ts") && file !== "plugin-send.ts" && readFileSync(join(root, "lib", file), "utf8").includes("sendUserWords("));
    expect(callers).toEqual(["raises-server.ts"]);
    expect(readFileSync(join(root, "server.ts"), "utf8")).not.toContain("sendUserWords");
  });

  it("start threads only where the first message is his own words or never runs", () => {
    const starts: Record<string, number> = {};
    for (const { file } of plugin.filter((reference) => reference.member === "start")) starts[file] = (starts[file] ?? 0) + 1;
    expect(starts, "a new thread start with a message that is not Dhiyaan's words draws his bubble too: send it with sendFromThread instead").toEqual(ALLOWED_STARTS);
  });
}, 120_000);
