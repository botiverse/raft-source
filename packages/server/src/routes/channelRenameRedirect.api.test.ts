// Notifications noise cut, step 1b: after a rename, an agent that sends to or
// reads `#oldname` is told the channel's current name (when it can see the
// channel), so the rename notice can be history-only and wake nobody.
import { createApiTest } from "../test/integration/apiTest";
import { tokenForHuman } from "../test/integration/credentials";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { and, eq, max } from "drizzle-orm";
import { SYSTEM_MESSAGES_HISTORY_ONLY_FEATURE_FLAG_KEY } from "@botiverse/raft-shared";

import { getDb } from "../db/index";
import { agents, channelNameHistory, featureFlagRules, messages, serverAgentMembers } from "../db/schema";
import { createAgent } from "../services/agentService";
import { mintAgentCredential } from "../services/agentCredentialService";
import { addAgent, addHuman, createChannel } from "../services/channelService";
import * as attestedSendService from "../services/attestedSendService";
import { registerMachine } from "../services/machineService";
import { createMessage } from "../services/messageService";
import * as taskService from "../services/taskService";
import { placeAgentOnMachine } from "../test/agentMachineFixture";
import { AGENT_CHANNEL_NOT_FOUND_REFUSAL, TASK_CHANNEL_NOT_FOUND_REFUSAL, targetNotFoundRefusal } from "./agentRouteRefusals";
import { updateChannelForAgent } from "./agentChannelUpdate";
import { createServer, headers, seedUser } from "./channels.api.fixtures";
import { refusalBody } from "../lib/refusal";

const test = createApiTest();

const originalAttestedSendMode = process.env.SLOCK_ATTESTED_SEND_MODE;
beforeEach(() => {
  process.env.SLOCK_ATTESTED_SEND_MODE = "force";
});
afterEach(() => {
  attestedSendService.__resetAttestedSendStateForTest();
  if (originalAttestedSendMode === undefined) delete process.env.SLOCK_ATTESTED_SEND_MODE;
  else process.env.SLOCK_ATTESTED_SEND_MODE = originalAttestedSendMode;
});

async function historyOnlyOn(serverId: string) {
  await getDb().insert(featureFlagRules).values({
    flagKey: SYSTEM_MESSAGES_HISTORY_ONLY_FEATURE_FLAG_KEY,
    stage: "server",
    priority: 0,
    decision: "allow",
    values: [serverId],
  });
}

async function seed(label: string, type: "channel" | "private" = "channel") {
  const suffix = randomUUID().slice(0, 8);
  const owner = await seedUser(`rn-${label}-${suffix}@slock.test`, `rn-${label}-${suffix}`);
  const server = await createServer(`RN ${label}`, `rn-${label}-${suffix}`, owner.id);
  const channel = await createChannel(server.id, `rn-${label}-${suffix}`, undefined, type);
  await addHuman(channel.id, owner.id);
  const agent = await createAgent(server.id, `rn-${label}-agent-${suffix}`, { runtime: "codex" });
  const minted = await mintAgentCredential({ agentId: agent.id, scopes: ["send", "read", "tasks"], name: "rename-redirect", issuedVia: "computer", createdByUserId: null });
  const { machine, apiKey: machineApiKey } = await registerMachine(server.id, owner.id, `rn-${label}-daemon`);
  await placeAgentOnMachine(agent.id, machine.id);
  return { owner, server, channel, agent, apiKey: minted.apiKey, machineApiKey, token: await tokenForHuman(owner.email), suffix };
}

type Fixture = Awaited<ReturnType<typeof seed>>;

async function renameAsOwner(app: { baseUrl: string }, f: Fixture, channelId: string, name: string) {
  const res = await fetch(`${app.baseUrl}/api/channels/${channelId}`, {
    method: "PATCH", headers: headers(f.token, f.server.id), body: JSON.stringify({ name }),
  });
  assert.equal(res.status, 200, await res.clone().text());
}

async function send(app: { baseUrl: string }, f: Fixture, target: string, extra: Record<string, unknown> = {}, route: "send" | "v2/send" = "send") {
  const res = await fetch(`${app.baseUrl}/internal/agent-api/${route}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${f.apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({ target, content: "hello", ...extra }),
  });
  return { status: res.status, body: await res.json() as any };
}

async function read(app: { baseUrl: string }, f: Fixture, target: string) {
  const res = await fetch(`${app.baseUrl}/internal/agent-api/history?channel=${encodeURIComponent(target)}&limit=5&consume=false`, {
    headers: { Authorization: `Bearer ${f.apiKey}` },
  });
  return { status: res.status, body: await res.json() as any };
}

async function sendLegacy(app: { baseUrl: string }, f: Fixture, target: string) {
  const res = await fetch(`${app.baseUrl}/internal/agent/${f.agent.id}/send`, {
    method: "POST",
    headers: { Authorization: `Bearer ${f.machineApiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({ target, content: "hello" }),
  });
  return { status: res.status, body: await res.json() as any };
}

async function readLegacy(app: { baseUrl: string }, f: Fixture, target: string) {
  const res = await fetch(`${app.baseUrl}/internal/agent/${f.agent.id}/history?channel=${encodeURIComponent(target)}&limit=5`, {
    headers: { Authorization: `Bearer ${f.machineApiKey}` },
  });
  return { status: res.status, body: await res.json() as any };
}

function assertRedirect(result: { status: number; body: any }, from: string, to: string, kind: "send" | "read") {
  assert.equal(result.status, 404, JSON.stringify(result.body));
  assert.equal(result.body.code, kind === "send" ? "target_not_found" : "channel_not_found");
  assert.equal(result.body.error, kind === "send"
    ? `${from} was renamed to ${to}: send to ${to} instead.`
    : `${from} was renamed to ${to}: read ${to} instead.`);
}

async function historyRows(channelId: string) {
  return getDb().select({ serverId: channelNameHistory.serverId, oldName: channelNameHistory.oldName })
    .from(channelNameHistory).where(eq(channelNameHistory.channelId, channelId));
}

function settle() {
  return new Promise((resolve) => setTimeout(resolve, 50));
}

test("rename, then #old: send and read name the new channel, and the rename wrote its history row", async ({ app }) => {
  const f = await seed("basic");
  await addAgent(f.channel.id, f.agent.id);
  const oldName = f.channel.name;
  const newName = `rn-new-${f.suffix}`;
  await renameAsOwner(app, f, f.channel.id, newName);

  assert.deepEqual(await historyRows(f.channel.id), [{ serverId: f.server.id, oldName }]);

  const sent = await send(app, f, `#${oldName}`);
  assert.equal(sent.status, 404);
  assert.equal(sent.body.code, "target_not_found");
  assert.equal(sent.body.error, `#${oldName} was renamed to #${newName}: send to #${newName} instead.`);
  assert.equal(sent.body.suggestedNextAction, `raft message send --target "#${newName}"`);

  const readBack = await read(app, f, `#${oldName}`);
  assert.equal(readBack.status, 404);
  assert.equal(readBack.body.code, "channel_not_found");
  assert.equal(readBack.body.error, `#${oldName} was renamed to #${newName}: read #${newName} instead.`);
  assert.equal(readBack.body.suggestedNextAction, `raft message read --target "#${newName}"`);

  // A name no channel ever had: the plain not-found.
  const unknown = await send(app, f, "#never-existed-channel");
  assert.deepEqual(unknown.body, refusalBody(targetNotFoundRefusal("#never-existed-channel")));
});

test("a private channel the agent can't see: #old reads as plain not-found", async ({ app }) => {
  const f = await seed("private", "private");
  const oldName = f.channel.name;
  await renameAsOwner(app, f, f.channel.id, `rn-hidden-${f.suffix}`);

  const sent = await send(app, f, `#${oldName}`);
  assert.equal(sent.status, 404);
  assert.deepEqual(sent.body, refusalBody(targetNotFoundRefusal(`#${oldName}`)));
  const readBack = await read(app, f, `#${oldName}`);
  assert.equal(readBack.status, 404);
  assert.deepEqual(readBack.body, refusalBody(AGENT_CHANNEL_NOT_FOUND_REFUSAL));
});

test("an old name another channel took resolves to that channel, not the renamed one", async ({ app }) => {
  const f = await seed("reuse");
  await addAgent(f.channel.id, f.agent.id);
  const oldName = f.channel.name;
  await renameAsOwner(app, f, f.channel.id, `rn-moved-${f.suffix}`);
  const taker = await createChannel(f.server.id, oldName);
  await addAgent(taker.id, f.agent.id);

  const sent = await send(app, f, `#${oldName}`);
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  const [row] = await getDb().select({ channelId: messages.channelId }).from(messages)
    .where(and(eq(messages.channelId, taker.id), eq(messages.content, "hello")));
  assert.ok(row, "the message landed in the channel that has the name now");
});

// ---- A reused name: `#old` resolves to the channel that has the name now; the receipt names the renamed one ----

test("a reused name: the send names the renamed channel once, until the agent posts in the new holder", async ({ app }) => {
  const f = await seed("reuse-note");
  const oldName = f.channel.name;
  const newName = `rn-former-${f.suffix}`;
  await renameAsOwner(app, f, f.channel.id, newName);
  const taker = await createChannel(f.server.id, oldName);
  await addAgent(taker.id, f.agent.id);

  const first = await send(app, f, `#${oldName}`);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.state, "sent");
  assert.equal(first.body.conversationId, taker.id);
  assert.deepEqual(first.body.reusedNameNote, { formerChannel: `#${newName}` });

  // The agent has posted in the new holder since the rename: no note again.
  const second = await send(app, f, `#${oldName}`);
  assert.equal(second.status, 200, JSON.stringify(second.body));
  assert.equal(second.body.reusedNameNote, undefined);
});

test("a reused name: no note when the renamed channel is private and hidden, or for a thread target", async ({ app }) => {
  const f = await seed("reuse-hidden", "private");
  const oldName = f.channel.name;
  await renameAsOwner(app, f, f.channel.id, `rn-hidden-former-${f.suffix}`);
  const taker = await createChannel(f.server.id, oldName);
  await addAgent(taker.id, f.agent.id);
  const hidden = await send(app, f, `#${oldName}`);
  assert.equal(hidden.status, 200, JSON.stringify(hidden.body));
  assert.equal(hidden.body.reusedNameNote, undefined);

  const g = await seed("reuse-thread");
  const gOld = g.channel.name;
  await renameAsOwner(app, g, g.channel.id, `rn-thread-former-${g.suffix}`);
  const gTaker = await createChannel(g.server.id, gOld);
  await addAgent(gTaker.id, g.agent.id);
  const parent = await createMessage(gTaker.id, "user", g.owner.id, "a thread starts here");
  const inThread = await send(app, g, `#${gOld}:${parent.id.slice(0, 8)}`);
  assert.equal(inThread.status, 200, JSON.stringify(inThread.body));
  assert.equal(inThread.body.reusedNameNote, undefined);
  // The thread reply is not a post in the channel: the plain target still gets the note.
  const plain = await send(app, g, `#${gOld}`);
  assert.deepEqual(plain.body.reusedNameNote, { formerChannel: `#rn-thread-former-${g.suffix}` });
});

test("renamed twice: #first names the current name", async ({ app }) => {
  const f = await seed("twice");
  await addAgent(f.channel.id, f.agent.id);
  const first = f.channel.name;
  await renameAsOwner(app, f, f.channel.id, `rn-second-${f.suffix}`);
  await renameAsOwner(app, f, f.channel.id, `rn-third-${f.suffix}`);

  const sent = await send(app, f, `#${first}`);
  assert.equal(sent.body.error, `#${first} was renamed to #rn-third-${f.suffix}: send to #rn-third-${f.suffix} instead.`);
  const viaSecond = await read(app, f, `#rn-second-${f.suffix}`);
  assert.equal(viaSecond.body.error, `#rn-second-${f.suffix} was renamed to #rn-third-${f.suffix}: read #rn-third-${f.suffix} instead.`);
});

test("an agent's rename (agent route) writes the history row too", async ({ app }) => {
  const f = await seed("agent-route");
  await addAgent(f.channel.id, f.agent.id);
  await getDb().update(serverAgentMembers).set({ role: "admin" })
    .where(and(eq(serverAgentMembers.serverId, f.server.id), eq(serverAgentMembers.agentId, f.agent.id)));
  const oldName = f.channel.name;
  const updated = await updateChannelForAgent({
    actor: { id: f.agent.id, name: f.agent.name, serverId: f.server.id },
    serverId: f.server.id,
    channelId: f.channel.id,
    body: { name: `rn-by-agent-${f.suffix}` },
  });
  assert.equal(updated.status, 200, JSON.stringify(updated));
  assert.deepEqual(await historyRows(f.channel.id), [{ serverId: f.server.id, oldName }]);
});

test("flag on: the rename notice wakes no agent and does not hold a send in the channel; off: it wakes", async ({ app }) => {
  for (const flagOn of [true, false]) {
    const f = await seed(flagOn ? "wake-on" : "wake-off");
    await addAgent(f.channel.id, f.agent.id);
    if (flagOn) await historyOnlyOn(f.server.id);
    const delivered: string[] = [];
    const orchestrator = app.app.get("agentOrchestrator") as { deliverMessage: (agentId: string, message: { content: string }) => Promise<unknown> };
    orchestrator.deliverMessage = async (agentId, message) => {
      if (message.content.includes("renamed this channel")) delivered.push(agentId);
      return { status: "queued" };
    };
    const [{ seq }] = await getDb().select({ seq: max(messages.seq) }).from(messages);
    const newName = `rn-quiet-${f.suffix}`;
    await renameAsOwner(app, f, f.channel.id, newName);
    await settle();

    const [notice] = await getDb().select().from(messages)
      .where(and(eq(messages.channelId, f.channel.id), eq(messages.systemSubtype, "channel.rename")));
    assert.equal(notice?.countsUnread, !flagOn);
    assert.deepEqual(delivered, flagOn ? [] : [f.agent.id], flagOn ? "flag on" : "flag off");
    if (flagOn) {
      const sent = await send(app, f, `#${newName}`, { seenUpToSeq: Number(seq ?? 0) });
      assert.equal(sent.status, 200, JSON.stringify(sent.body));
      assert.equal(sent.body.state, "sent", JSON.stringify(sent.body));
    }
  }
});

test("legacy /internal/agent/:id/send and /history name the new channel too", async ({ app }) => {
  const f = await seed("legacy");
  await addAgent(f.channel.id, f.agent.id);
  const oldName = f.channel.name;
  const newName = `rn-legacy-new-${f.suffix}`;
  await renameAsOwner(app, f, f.channel.id, newName);

  const sent = await sendLegacy(app, f, `#${oldName}`);
  assertRedirect(sent, `#${oldName}`, `#${newName}`, "send");
  assert.equal(sent.body.suggestedNextAction, `raft message send --target "#${newName}"`);
  const readBack = await readLegacy(app, f, `#${oldName}`);
  assertRedirect(readBack, `#${oldName}`, `#${newName}`, "read");
});

test("a public channel the agent isn't in: redirected, as #new resolves for it", async ({ app }) => {
  const f = await seed("non-member");
  const oldName = f.channel.name;
  const newName = `rn-open-${f.suffix}`;
  await renameAsOwner(app, f, f.channel.id, newName);

  assertRedirect(await send(app, f, `#${oldName}`), `#${oldName}`, `#${newName}`, "send");
  assertRedirect(await read(app, f, `#${oldName}`), `#${oldName}`, `#${newName}`, "read");
});

test("a personal assistant gets the plain refusals on send and read", async ({ app }) => {
  const f = await seed("assistant");
  await addAgent(f.channel.id, f.agent.id);
  await getDb().update(agents).set({ assistantOwnerUserId: f.owner.id, machineId: null }).where(eq(agents.id, f.agent.id));
  const oldName = f.channel.name;
  await renameAsOwner(app, f, f.channel.id, `rn-assistant-new-${f.suffix}`);

  // An assistant sends through the v2 send (assistantRouteAllowlist).
  const sent = await send(app, f, `#${oldName}`, {}, "v2/send");
  assert.equal(sent.status, 404);
  assert.deepEqual(sent.body, refusalBody(targetNotFoundRefusal(`#${oldName}`)));
  const readBack = await read(app, f, `#${oldName}`);
  assert.equal(readBack.status, 404);
  assert.deepEqual(readBack.body, refusalBody(AGENT_CHANNEL_NOT_FOUND_REFUSAL));
});

test("a hidden private channel that holds the old name now does not stop the redirect", async ({ app }) => {
  const f = await seed("hidden-holder");
  await addAgent(f.channel.id, f.agent.id);
  const oldName = f.channel.name;
  const newName = `rn-visible-${f.suffix}`;
  await renameAsOwner(app, f, f.channel.id, newName);
  await createChannel(f.server.id, oldName, undefined, "private");

  assertRedirect(await send(app, f, `#${oldName}`), `#${oldName}`, `#${newName}`, "send");
  assertRedirect(await read(app, f, `#${oldName}`), `#${oldName}`, `#${newName}`, "read");
});

test("a hidden later holder renamed away is skipped for the visible earlier one; none visible: plain", async ({ app }) => {
  const f = await seed("hidden-later");
  await addAgent(f.channel.id, f.agent.id);
  const oldName = f.channel.name;
  const newName = `rn-earlier-${f.suffix}`;
  await renameAsOwner(app, f, f.channel.id, newName);
  const hidden = await createChannel(f.server.id, oldName, undefined, "private");
  await addHuman(hidden.id, f.owner.id);
  await renameAsOwner(app, f, hidden.id, `rn-hidden-later-${f.suffix}`);

  assertRedirect(await send(app, f, `#${oldName}`), `#${oldName}`, `#${newName}`, "send");

  // Neither candidate visible to an agent outside both channels' reach: the plain refusal.
  const g = await seed("hidden-none", "private");
  const gOld = g.channel.name;
  await renameAsOwner(app, g, g.channel.id, `rn-none-a-${g.suffix}`);
  const other = await createChannel(g.server.id, gOld, undefined, "private");
  await addHuman(other.id, g.owner.id);
  await renameAsOwner(app, g, other.id, `rn-none-b-${g.suffix}`);
  const sent = await send(app, g, `#${gOld}`);
  assert.deepEqual(sent.body, refusalBody(targetNotFoundRefusal(`#${gOld}`)));
});

// ---- Suffixed targets: a thread root's short id (`#old:<id>`) and a task ref (`#old:#7`) ----

async function taskRoute(app: { baseUrl: string }, f: Fixture, command: "reply" | "read", channel: string, taskNumber: number) {
  const res = command === "reply"
    ? await fetch(`${app.baseUrl}/internal/agent-api/tasks/reply`, {
      method: "POST",
      headers: { Authorization: `Bearer ${f.apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ channel, task_number: taskNumber, content: "hello" }),
    })
    : await fetch(`${app.baseUrl}/internal/agent-api/tasks/read?channel=${encodeURIComponent(channel)}&task_number=${taskNumber}`, {
      headers: { Authorization: `Bearer ${f.apiKey}` },
    });
  return { status: res.status, body: await res.json() as any };
}

function assertSuffixedRedirect(result: { status: number; body: any }, code: string, error: string, next: string) {
  assert.equal(result.status, 404, JSON.stringify(result.body));
  assert.equal(result.body.code, code);
  assert.equal(result.body.error, error);
  assert.equal(result.body.suggestedNextAction, next);
}

test("#old:<short id>: before the thread exists, send and read (agent API and legacy) name #new:<short id>; once it exists, it resolves", async ({ app }) => {
  const f = await seed("thread");
  await addAgent(f.channel.id, f.agent.id);
  const parent = await createMessage(f.channel.id, "user", f.owner.id, "a thread starts here");
  const shortId = parent.id.slice(0, 8);
  const oldName = f.channel.name;
  const newName = `rn-thread-new-${f.suffix}`;
  await renameAsOwner(app, f, f.channel.id, newName);
  const from = `#${oldName}:${shortId}`;
  const to = `#${newName}:${shortId}`;

  for (const result of [await send(app, f, from), await sendLegacy(app, f, from)]) {
    assertSuffixedRedirect(result, "target_not_found", `${from} was renamed to #${newName}: send to ${to} instead.`, `raft message send --target "${to}"`);
  }
  for (const result of [await read(app, f, from), await readLegacy(app, f, from)]) {
    assertSuffixedRedirect(result, "channel_not_found", `${from} was renamed to #${newName}: read ${to} instead.`, `raft message read --target "${to}"`);
  }

  // Once the thread exists, `#old:<id>` finds it by its short id, as before.
  assert.equal((await send(app, f, to)).status, 200);
  assert.equal((await send(app, f, from)).status, 200);
  assert.equal((await read(app, f, from)).status, 200);
});

test("#old:<short id> in a channel the agent can't see: the plain refusals", async ({ app }) => {
  const f = await seed("thread-hidden", "private");
  const parent = await createMessage(f.channel.id, "user", f.owner.id, "a hidden thread starts here");
  const from = `#${f.channel.name}:${parent.id.slice(0, 8)}`;
  await renameAsOwner(app, f, f.channel.id, `rn-thread-hidden-${f.suffix}`);

  assert.deepEqual((await send(app, f, from)).body, refusalBody(targetNotFoundRefusal(from)));
  assert.deepEqual((await read(app, f, from)).body, refusalBody(AGENT_CHANNEL_NOT_FOUND_REFUSAL));
});

test("#old:#7: message send and read, legacy too, and task reply and read name #new:#7 with the task commands", async ({ app }) => {
  const f = await seed("task");
  await addAgent(f.channel.id, f.agent.id);
  const { tasks: [task] } = await taskService.createTasks(f.channel.id, "user", f.owner.id, [{ title: "a task" }]);
  const n = task!.taskNumber;
  const oldName = f.channel.name;
  const newName = `rn-task-new-${f.suffix}`;
  await renameAsOwner(app, f, f.channel.id, newName);
  const from = `#${oldName}:#${n}`;
  const to = `#${newName}:#${n}`;

  for (const result of [await send(app, f, from), await sendLegacy(app, f, from)]) {
    assertSuffixedRedirect(result, "target_not_found", `${from} was renamed to #${newName}: reply to ${to} instead.`, `raft task reply "${to}"`);
  }
  for (const result of [await read(app, f, from), await readLegacy(app, f, from)]) {
    assertSuffixedRedirect(result, "channel_not_found", `${from} was renamed to #${newName}: read ${to} instead.`, `raft task read "${to}"`);
  }
  assertSuffixedRedirect(await taskRoute(app, f, "reply", `#${oldName}`, n), "task_channel_not_found", `${from} was renamed to #${newName}: reply to ${to} instead.`, `raft task reply "${to}"`);
  assertSuffixedRedirect(await taskRoute(app, f, "read", `#${oldName}`, n), "task_channel_not_found", `${from} was renamed to #${newName}: read ${to} instead.`, `raft task read "${to}"`);
});

test("#old:#7 in a channel the agent can't see: the plain refusals", async ({ app }) => {
  const f = await seed("task-hidden", "private");
  const { tasks: [task] } = await taskService.createTasks(f.channel.id, "user", f.owner.id, [{ title: "a hidden task" }]);
  const n = task!.taskNumber;
  const oldName = f.channel.name;
  await renameAsOwner(app, f, f.channel.id, `rn-task-hidden-${f.suffix}`);
  const from = `#${oldName}:#${n}`;

  assert.deepEqual((await send(app, f, from)).body, refusalBody(targetNotFoundRefusal(from)));
  assert.deepEqual((await read(app, f, from)).body, refusalBody(AGENT_CHANNEL_NOT_FOUND_REFUSAL));
  for (const command of ["reply", "read"] as const) {
    const result = await taskRoute(app, f, command, `#${oldName}`, n);
    assert.equal(result.status, 404);
    assert.deepEqual(result.body, refusalBody(TASK_CHANNEL_NOT_FOUND_REFUSAL));
  }
});
