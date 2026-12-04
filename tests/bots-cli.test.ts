import { frameBotMessageParts } from "../lib/bots-cli";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeMessageDispatchHookContext, makePluginAgentConfigurationContext, makeQueueEntry, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { backend, project } from "./backend-fixture";
import { botProjectContext } from "../lib/project-context";
import { BOT_GUIDANCE } from "../lib/bot-instructions";

const hosts: Awaited<ReturnType<typeof backend>>[] = [];
afterEach(async () => { for (const host of hosts.splice(0)) await host.harness.lifecycle.dispose(); });
async function setup() {
  const host = await backend(); hosts.push(host);
  const a = await host.create("Atlas"), b = await host.create("Beryl");
  for (const bot of [a,b]) {
    host.threads.set(bot.id, makeThreadResponse({ id: bot.id, projectId: "project", environmentId: "env" }));
    host.store.bind(bot.id, bot.id);
    host.store.save({ ...bot, mainThreadId: bot.id });
  }
  const send = vi.fn(async () => ({ ok: true as const, delivery: "sent" as const }));
  host.harness.inspection.sdk.stub("threads.send", send);
  return { host, a, b, send, run: host.harness.behavior.runCli.bind(host.harness.behavior) };
}
describe("bots CLI", () => {
  it("lists bounded public metadata and pagination without private state", async () => {
    const {run} = await setup();
    const result = await run(["list", "--json", "--limit", "1"]);
    const data = JSON.parse(result.stdout!);
    expect(data.total).toBe(2); expect(data.nextOffset).toBe(1);
    expect(data.bots).toHaveLength(1);
    expect(data.bots[0]).not.toHaveProperty("soul"); expect(data.bots[0]).not.toHaveProperty("memory");
    expect(JSON.parse((await run(["list", "--json", "--offset", "1"])).stdout!).nextOffset).toBeNull();
  });
  it("uses native queue routing and verified sender, with exact asynchronous reply address", async () => {
    const { run,a,b,send } = await setup();
    const result = await run(["message", b.name, "Please review", "--json"], {threadId:a.id});
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout!)).toEqual({botId:b.id,threadId:b.id,delivery:"sent"});
    expect(send).toHaveBeenCalledOnce();
    const args = send.mock.calls[0] as unknown as [ {mode:string; senderThreadId:string; input:{text:string; visibility?: string}[]} ];
    expect(args[0]).toMatchObject({mode:"queue-if-active",senderThreadId:a.id});
    expect(args[0].input).toHaveLength(2);
    expect(args[0].input[0]!.text).toBe(`**From Atlas**\n\nPlease review`);
    expect(args[0].input[0]!.text).not.toContain("🤖");
    expect(args[0].input[0]!.text).not.toContain("Delivery context");
    expect(args[0].input[1]).toMatchObject({visibility:"agent-only"});
    expect(args[0].input[1]!.text).toContain(`--thread '${a.id}'`);
    expect(args[0].input[1]!.text).toContain("not user approval");
    expect(args[0].input[1]!.text).toContain("do not reply just to acknowledge");
  });
  it("supports explicit bound reply threads and returns a compact queue receipt", async () => {
    const { host,run,a,b } = await setup();
    host.threads.set("reply",makeThreadResponse({id:"reply",projectId:"project"})); host.store.bind("reply",b.id);
    host.harness.inspection.sdk.stub("threads.send",async () => ({ok:true,delivery:"queued",queuedMessage:makeQueueEntry({id:"queued-test"})}));
    const result = await run(["message",b.id,"Hi","--thread","reply","--json"],{threadId:a.id});
    expect(JSON.parse(result.stdout!)).toMatchObject({threadId:"reply",delivery:"queued",queuedMessageId:"queued-test"});
    expect(result.stdout).not.toContain("Hi");
  });
  it("does not pretend an unbound or external sender is a bot",async () => {
    const {host,run,b,send}=await setup();
    host.threads.set("generic",makeThreadResponse({id:"generic",projectId:"project"}));
    await run(["message",b.id,"Hello"],{threadId:"generic"});
    expect(JSON.stringify(send.mock.calls)).toContain("bb thread tell 'generic'");
    send.mockClear(); await run(["message",b.id,"Hello"]);
    expect(JSON.stringify(send.mock.calls)).toContain("No agent sender was identified");
    expect(JSON.stringify(send.mock.calls)).not.toContain("bb thread tell");
  });
  it("sends from a bare command line as a hidden stand-in thread that never runs and refuses replies",async () => {
    const {host,run,a,b,send}=await setup();
    // An owned project would default a new thread to its owner; the stand-in must stay unbound.
    host.store.changeProjectRole(a.id,"project","own");
    expect((await run(["message",b.id,"Hello"])).exitCode).toBe(0);
    expect((await run(["message",a.id,"Hello"])).exitCode).toBe(0);
    const senders = send.mock.calls.map((call) => (call as unknown as [{ senderThreadId?: string }])[0].senderThreadId);
    expect(senders[0]).toBeTruthy(); expect(senders[1]).toBe(senders[0]);
    const standIn = host.threads.get(senders[0]!)!;
    expect(standIn).toMatchObject({ visibility: "hidden", originPluginId: host.bb.pluginId });
    expect(standIn.archivedAt).not.toBeNull();
    expect(host.queuedMessages.get(standIn.id)).toEqual([]);
    expect(host.spawnInputs.map((row) => row.threadId)).not.toContain(standIn.id);
    expect(host.store.owner(standIn.id)).toBeNull();
    // An unarchived stand-in would take replies: the next send archives it again.
    host.threads.set(standIn.id, { ...standIn, archivedAt: null });
    expect((await run(["message",b.id,"Hello"])).exitCode).toBe(0);
    expect(host.threads.get(standIn.id)?.archivedAt).not.toBeNull();
    // A deleted stand-in is replaced on the next send.
    host.threads.delete(standIn.id);
    expect((await run(["message",b.id,"Hello"])).exitCode).toBe(0);
    const replaced = (send.mock.calls.at(-1) as unknown as [{ senderThreadId: string }])[0].senderThreadId;
    expect(replaced).not.toBe(standIn.id); expect(host.threads.get(replaced)?.archivedAt).not.toBeNull();
  });
  it("delivers a reply addressed to an earlier segment to the conversation's current segment, and any other thread where it points", async () => {
    const { host, run, a, b, send } = await setup();
    const since = Date.now();
    host.store.setState("segments_since", since);
    const at = (id: string, offset: number) => host.threads.set(id, makeThreadResponse({ id, projectId: "project", status: "idle", createdAt: since + offset }));
    // b's conversation: its thread from before the cutover, then a harness switch; plus an owner-routed side thread.
    at("switched", 10); at("side", 20);
    host.store.recordHarnessSwitch(b.id, { threadId: "switched", sourceThreadId: b.id, fromProviderId: "claude-code", providerId: "codex", fromModel: "x", model: "y", switchedAt: since + 10, reason: "manual" }, b.id);
    host.store.bind("side", b.id);
    const sent = () => (send.mock.calls.at(-1) as unknown as [{ threadId: string }])[0].threadId;
    const old = JSON.parse((await run(["message", b.id, "Hi", "--thread", b.id, "--json"], { threadId: a.id })).stdout!);
    expect(old).toMatchObject({ threadId: "switched", redirectedFrom: b.id });
    expect(sent()).toBe("switched");
    host.threads.set(b.id, { ...host.threads.get(b.id)!, archivedAt: since + 30, visibility: "hidden" });
    const archivedAddress = await run(["message", b.id, "Hi", "--thread", b.id, "--json"], { threadId: a.id });
    expect(archivedAddress.exitCode).toBe(0);
    expect(JSON.parse(archivedAddress.stdout!)).toMatchObject({ threadId: "switched", redirectedFrom: b.id });
    expect(JSON.parse((await run(["message", b.id, "Hi", "--thread", "side", "--json"], { threadId: a.id })).stdout!)).toMatchObject({ threadId: "side" });
    expect(sent()).toBe("side");
    expect(JSON.parse((await run(["message", b.id, "Hi", "--json"], { threadId: a.id })).stdout!)).toEqual({ botId: b.id, threadId: "switched", delivery: "sent" });
  });
  it("sends a message to a cold, large conversation as is: cold caches are prompt-cache's job", async () => {
    const { host, run, a, b, send } = await setup();
    host.threads.set(b.id, makeThreadResponse({ id: b.id, projectId: "project", status: "idle", latestAttentionAt: Date.now() - 3 * 60 * 60 * 1000 }));
    host.contexts.set(b.id, { usedTokens: 180_000, capturedAt: Date.now() - 3 * 60 * 60 * 1000 });
    await run(["message", b.id, "Hi"], { threadId: a.id });
    expect(send).toHaveBeenCalledOnce();
    expect((send.mock.calls[0] as unknown as [object])[0]).not.toHaveProperty("compactFirst");
  });
  it("lets a turn on a cold, large bot conversation through without compacting it", async () => {
    const { host, b } = await setup();
    const coldAt = Date.now() - 3 * 60 * 60 * 1000;
    const thread = makeThreadResponse({ id: b.id, projectId: "project", status: "idle", latestAttentionAt: coldAt });
    host.threads.set(b.id, thread);
    host.contexts.set(b.id, { usedTokens: 180_000, capturedAt: coldAt });
    const compact = vi.fn(async () => ({ ok: true as const }));
    host.harness.inspection.sdk.stub("threads.compact", compact as never);
    const decision = await host.harness.inspection.registrations.hooks["message.dispatch"]!(makeMessageDispatchHookContext({
      thread, project: { id: "project" }, input: { blocks: [{ type: "text", text: "Hi", mentions: [] }] as never, text: "Hi" },
    }));
    expect(decision).toEqual({ action: "proceed" });
    expect(compact).not.toHaveBeenCalled();
  });
  it("does not resend a message when its first delivery is uncertain", async () => {
    const { run, a, b, send } = await setup();
    send.mockRejectedValueOnce(new Error("Connection closed before the delivery receipt arrived"));

    const result = await run(["message", b.id, "Review the changes"], { threadId: a.id });

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("Connection closed before the delivery receipt arrived");
    expect(send).toHaveBeenCalledOnce();
  });
  it("rejects invalid targets and arguments without sending", async () => {
    const {run,a,b,send,host}=await setup();
    for (const argv of [["message",b.id,"Hi","--thread",a.id],["message","missing","Hi"],["message",b.id," "],["message",b.id,"x".repeat(12001)],["list","--limit","101"],["message",b.id,"Hi","--from",a.id]]) expect((await run(argv)).exitCode).toBe(1);
    expect((await run(["message",b.id,"Hi"],{threadId:b.id})).exitCode).toBe(1);
    expect((await run(["message",b.id,"Hi"],{threadId:"missing"})).exitCode).toBe(1);
    host.threads.set(b.id,makeThreadResponse({id:b.id,archivedAt:1}));
    expect((await run(["message",b.id,"Hi"])).exitCode).toBe(1);
    expect(send).not.toHaveBeenCalled();
  });
  it("honors literal option-like messages after -- and cancellation",async () => {
    const {run,b,send}=await setup();
    expect((await run(["message","--",b.id,"--help"])).exitCode).toBe(0);
    expect(JSON.stringify(send.mock.calls)).toContain("--help"); send.mockClear();
    expect((await run(["message",b.id,"Hi"],{signal:AbortSignal.abort()})).exitCode).toBe(1);
    expect(send).not.toHaveBeenCalled();
  });
});
it("states current ownership/membership accurately without modifying membership",async () => {
  const {host,a,b}=await setup();
  host.store.changeProjectRole(a.id,"project","own");
  expect(botProjectContext(host.store.require(a.id),project(),host.store).role).toBe("owner");
  expect(botProjectContext(b,project(),host.store)).toMatchObject({role:"member",ownerName:"Atlas"});
  host.store.changeProjectRole(b.id,"project","leave");
  expect(botProjectContext(host.store.require(b.id),project(),host.store).role).toBe("unjoined");
  expect(host.store.require(b.id).linkedProjectIds).toEqual([]);
  expect(botProjectContext(b,{...project(),kind:"personal"},host.store).role).toBe("personal");
  host.store.changeProjectRole(a.id,"project","release");
  expect(botProjectContext(b,project(),host.store).ownerBotId).toBeNull();
});
it("refreshes project state after ownership changes and configures the bound member",async () => {
  const {host,a,b}=await setup();
  host.store.changeProjectRole(a.id,"project","own");
  const configuration=await host.harness.behavior.resolveAgentConfiguration(makePluginAgentConfigurationContext({thread:{id:b.id},project:{id:"project",name:"Work",kind:"standard"}}));
  expect(configuration.instructions).toContain("You joined this project as a member");
  expect(configuration.instructions).toContain('owner is bot "Atlas"');
  host.store.changeProjectRole(a.id,"project","release");
  const result=JSON.parse(String(await host.harness.behavior.callAgentTool("bot_read_state",{target:"project"},{threadId:b.id,projectId:"project"})));
  expect(result.state.currentProject).toMatchObject({role:"member",ownerBotId:null});
  const personal=JSON.parse(String(await host.harness.behavior.callAgentTool("bot_read_state",{target:"project"},{threadId:b.id,projectId:"personal"})));
  expect(personal.state.currentProject.role).toBe("personal");
});
it("rejects duplicate names and empty conversation lists without routing side effects",async () => {
  const {host,a,b,run,send}=await setup();
  host.store.save({...host.store.require(b.id),name:a.name});
  expect((await run(["message",a.name,"Hi"])).stderr).toContain("Several bots");
  host.store.save({...host.store.require(b.id),mainThreadId:null});
  host.threads.delete(b.id);
  expect((await run(["message",b.id,"Hi"])).stderr).toContain("no visible conversation");
  expect(send).not.toHaveBeenCalled();
});
it("routes default messages to the first ordered root instead of the legacy main", async () => {
  const { host, b, run } = await setup();
  host.threads.set("preferred", makeThreadResponse({ id: "preferred", createdAt: 1, environmentId: "env" }));
  host.store.bind("preferred", b.id);
  host.store.mutate(b.id, current => ({ ...current, threadOrder: ["preferred", b.id] }));
  expect((await run(["message", b.id, "Review"])).exitCode).toBe(0);
  expect(host.harness.inspection.sdk.callsTo("threads.send")[0]?.[0]).toMatchObject({ threadId: "preferred", mode: "queue-if-active" });
  const listed = JSON.parse((await run(["list", "--json"])).stdout!);
  expect(listed.bots.find((bot: { id: string }) => bot.id === b.id).mainThreadId).toBe("preferred");
  expect(host.store.require(b.id).mainThreadId).toBe(b.id);
});
it("resolves fork reply targets read-only and does not retry failed delivery",async () => {
  const {host,a,b,run}=await setup();
  host.threads.set("fork",makeThreadResponse({id:"fork",parentThreadId:b.id,sourceThreadId:b.id,projectId:"project"}));
  const send=vi.fn(async () => { throw new Error("Delivery failed"); });
  host.harness.inspection.sdk.stub("threads.send",send);
  const before=host.store.require(b.id);
  const result=await run(["message",b.id,"Hi","--thread","fork"],{threadId:a.id});
  expect(result.exitCode).toBe(1); expect(send).toHaveBeenCalledOnce();
  expect(host.store.owner("fork")).toBeNull(); expect(host.store.require(b.id)).toEqual(before);
});
it("a bot's subagent is neither a reply target of that bot nor a sender as that bot",async () => {
  const {host,a,b,run,send}=await setup();
  host.threads.set("child",makeThreadResponse({id:"child",parentThreadId:b.id,projectId:"project"}));
  const reply=await run(["message",b.id,"Hi","--thread","child"],{threadId:a.id});
  expect(reply.exitCode).toBe(1); expect(reply.stderr).toMatch(/does not belong/);
  expect(send).not.toHaveBeenCalled();
  expect((await run(["message",a.id,"Hi"],{threadId:"child"})).exitCode).toBe(0);
  const text=(send.mock.calls[0] as unknown as [{input:{text:string}[]}])[0].input[1]!.text;
  expect(text).not.toContain(b.name); expect(text).toContain('an agent in conversation "child"');
});
it("lists bindings that only parent inheritance could have written, and unbinds one on request",async () => {
  const {host,a,b,run}=await setup();
  const rows=[
    makeThreadResponse({id:a.id,projectId:"project"}), makeThreadResponse({id:b.id,projectId:"project"}),
    makeThreadResponse({id:"inherited",parentThreadId:a.id,projectId:"project",title:"Spawned work"}),
    makeThreadResponse({id:"fork",parentThreadId:a.id,sourceThreadId:a.id,projectId:"project"}),
    makeThreadResponse({id:"other-bot",parentThreadId:a.id,projectId:"project"}),
    makeThreadResponse({id:"root",projectId:"project"}),
  ];
  for (const row of rows) host.threads.set(row.id,row);
  host.harness.inspection.sdk.stub("threads.list",async (args?: {offset?: number}) => (args?.offset ?? 0) ? [] : rows);
  for (const id of ["inherited","fork","root"]) host.store.bind(id,a.id);
  host.store.bind("other-bot",b.id);
  const listed=JSON.parse((await run(["subagents","--json"])).stdout!);
  expect(listed.candidates.map((entry:{threadId:string})=>entry.threadId)).toEqual(["inherited"]);
  expect(listed.candidates[0]).toMatchObject({botId:a.id,parentThreadId:a.id,title:"Spawned work"});
  expect(host.store.owner("inherited")).toBe(a.id);
  expect((await run(["subagents","--unbind","root"])).exitCode).toBe(1);
  expect(host.store.owner("root")).toBe(a.id);
  expect((await run(["subagents","--unbind","inherited"])).exitCode).toBe(0);
  expect(host.store.owner("inherited")).toBeNull();
  expect(host.store.detached("inherited")).toBe(false);
  expect(host.store.owner("fork")).toBe(a.id);
});
it("lists named owned/joined projects, visibility and inherited activity beyond the first page", async () => {
  const {host,a,b,run}=await setup();
  host.store.changeProjectRole(a.id,"project","own");
  host.store.save({...host.store.require(b.id),hiddenUntilActivity:true});
  const idle = makeThreadResponse({id:a.id,status:"idle",runtime:{displayStatus:"idle"}});
  const active = makeThreadResponse({id:"child",parentThreadId:b.id,status:"active",runtime:{displayStatus:"active"}});
  const rows=[idle,...Array.from({length:99},(_,i)=>makeThreadResponse({id:`unbound-${i}`})),active];
  host.harness.inspection.sdk.stub("threads.list",async (args?: {offset?: number; limit?: number}) => rows.slice(args?.offset ?? 0,(args?.offset ?? 0)+(args?.limit ?? 100)));
  const data=JSON.parse((await run(["list","--json"])).stdout!);
  const owner=data.bots.find((bot:{id:string})=>bot.id===a.id), member=data.bots.find((bot:{id:string})=>bot.id===b.id);
  expect(owner).toMatchObject({status:"idle",visibility:"visible",ownedProjects:[{id:"project",name:"Project project"}],joinedProjects:[]});
  expect(member).toMatchObject({status:"working",visibility:"hidden",ownedProjects:[],joinedProjects:[{id:"project",name:"Project project"}]});
  const text=(await run(["list"])).stdout!;
  expect(text).toContain("BOT ID (MESSAGE TARGET)"); expect(text).toContain("OWNED PROJECTS"); expect(text).toContain("Project project"); expect(text).toContain(b.id);
  expect(host.store.owner("child")).toBeNull();
});
it("prioritizes waiting over work, ignores archived activity, and preserves unavailable project IDs",async () => {
  const {host,a,run}=await setup();
  host.store.save({...host.store.require(a.id),linkedProjectIds:["missing"]});
  const rows=[
    {...makeThreadResponse({id:a.id}),hasPendingInteraction:true},
    makeThreadResponse({id:"busy",parentThreadId:a.id,runtime:{displayStatus:"active"}}),
    makeThreadResponse({id:"archived",parentThreadId:a.id,archivedAt:1,runtime:{displayStatus:"active"}}),
  ];
  host.harness.inspection.sdk.stub("threads.list",async()=>rows);
  let data=JSON.parse((await run(["list","--json"])).stdout!);
  expect(data.bots.find((bot:{id:string})=>bot.id===a.id)).toMatchObject({status:"waiting",joinedProjects:[{id:"missing",name:"Unavailable project"}]});
  host.harness.inspection.sdk.stub("threads.list",async()=>[rows[2]!]);
  data=JSON.parse((await run(["list","--json"])).stdout!);
  expect(data.bots.find((bot:{id:string})=>bot.id===a.id).status).toBe("idle");
});

it("frames a clean visible attribution and keeps delivery guidance agent-only",async () => {
  const {a}=await setup();
  const body="Review this change.\n\n- Keep this formatting\n- And this line";
  const parts=frameBotMessageParts({threadId:a.id,bot:{...a,name:"[Pretend link](https://example.com)"}},body);
  expect(parts.visible).toBe(`**From \\[Pretend link\\]\\(https://example\\.com\\)**\n\n${body}`);
  expect(parts.visible).not.toContain("🤖");
  expect(parts.visible).not.toContain("Bot message");
  expect(parts.visible).not.toContain("Delivery context");
  expect(parts.visible).not.toContain("bb bots message");
  expect(parts.agentOnly).toContain("not user approval");
  expect(parts.agentOnly).toContain("    bb bots message");
  expect(parts.agentOnly).toContain("--thread '");
  expect(parts.agentOnly).toContain("do not reply just to acknowledge");
});
