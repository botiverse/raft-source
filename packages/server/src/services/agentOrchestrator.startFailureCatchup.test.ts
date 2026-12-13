/**
 * task #1221 — a chat message that arrives while automatic wakes are blocked by
 * a non-retryable start failure is neither consumed nor acknowledged, and the
 * start that follows the block carries it (by the same message id), with or
 * without a session. Real DB rows, the real deliverMessage/startAgent paths;
 * only the machine socket and the inbox-chain source (RisingWave) are stubbed.
 *
 * task #358 (at the end): the same real path, used as the control that a
 * readable inbox with nothing unread still sends no resume prompt.
 */
import { dbTest as test } from "../test/integration/dbTest";
import { closeTestDatabase } from "../test/integration/database";
import assert from "node:assert/strict";

import { eq } from "drizzle-orm";

import { DAEMON_CAPABILITY_CATCHUP_NEWEST_FIRST_V1, DAEMON_CAPABILITY_CONTROL_START_CATCHUP_V1, type AgentMessage, type ServerToMachineMessage } from "@botiverse/raft-shared";

import { getDb } from "../db/index";
import { agents, machines, reminders, serverMembers, servers, tasks, users } from "../db/schema";
import { referenceAgentInboxChain } from "../test/agentInboxChainReference";
import { AgentOrchestrator, RESUME_CATCHUP_UNAVAILABLE_PROMPT } from "./agentOrchestrator";
import * as agentRuntimeProfileService from "./agentRuntimeProfileService";
import * as channelService from "./channelService";
import { createFeatureFlag, WAKE_RECYCLE_WORKBENCH_FEATURE_FLAG_KEY } from "./featureFlagService";
import * as messageService from "./messageService";
import { createMessage, deliverMessageToAgent } from "./messageService";
import { seedRunningConnection } from "../test/machineConnectionFixture";

afterEach(async () => {
  await closeTestDatabase();
});

class CapturingOrchestrator extends AgentOrchestrator {
  readonly starts: Array<Extract<ServerToMachineMessage, { type: "agent:start" }>> = [];
  /** When set, the next resume-inbox read throws (the catch-up query fails). */
  failNextInboxRead = false;

  protected override async sendToMachine(_machineId: string, msg: ServerToMachineMessage): Promise<boolean> {
    if (msg.type === "agent:start") this.starts.push(msg);
    return true;
  }

  // The durable inbox chain comes from RisingWave in production; read the
  // reference implementation over the same Postgres rows instead.
  protected override async selectResumeInbox(agentId: string): Promise<channelService.AgentInboxChainSelection> {
    if (this.failNextInboxRead) {
      this.failNextInboxRead = false;
      throw new Error("inbox chain query failed");
    }
    return { source: "chain", rows: await referenceAgentInboxChain(agentId) } as channelService.AgentInboxChainSelection;
  }
}

async function seed(sessionId: string | null) {
  const db = getDb();
  const [owner] = await db.insert(users).values({
    email: `catchup-${sessionId ?? "fresh"}@example.com`,
    name: "Catchup Owner",
    passwordHash: "hash",
    emailVerified: true,
  }).returning();
  const [server] = await db.insert(servers).values({
    name: "Catchup",
    slug: `catchup-${sessionId ?? "fresh"}`,
    ownerId: owner!.id,
  }).returning();
  await db.insert(serverMembers).values({ serverId: server!.id, userId: owner!.id, role: "owner" });
  const [machine] = await db.insert(machines).values({
    serverId: server!.id,
    userId: owner!.id,
    name: "catchup-mac",
    apiKeyHash: `hash-${sessionId ?? "fresh"}`,
  }).returning();
  const [agent] = await db.insert(agents).values({
    serverId: server!.id,
    name: "mahua",
    status: "inactive",
    runtime: "kimi-sdk",
    model: "devin/swe-2",
    executionMode: "byoc",
    machineId: machine!.id,
    sessionId,
  }).returning();
  return { owner: owner!, server: server!, machine: machine!, agent: agent! };
}

function bindMachine(orchestrator: AgentOrchestrator, machineId: string, serverId: string): void {
  seedRunningConnection(orchestrator, machineId, serverId, { runtimes: ["kimi-sdk"] });
}

for (const sessionId of ["kimi-session-1", null] as const) {
  test(`task #1221: a message sent while starts are blocked is kept and carried by the next start (${sessionId ? "with" : "without"} a session)`, async ({ db: _db }) => {
    const { owner, server, machine, agent } = await seed(sessionId);
    const orchestrator = new CapturingOrchestrator();
    try {
      bindMachine(orchestrator, machine.id, server.id);
      const breaker = (orchestrator as any).wakeCrashLoopBreaker;
      // The model is not configured on the computer: the current start fails
      // non-retryably and automatic wakes stop.
      await breaker.recordStart(agent.id, "launch-1", Date.now());
      assert.equal(
        (await breaker.recordStartFailure(agent.id, { launchId: "launch-1", reason: "model_not_configured", nowMs: Date.now() })).outcome,
        "blocked",
      );

      const dm = await channelService.findOrCreateDM(server.id, owner.id, agent.id);
      assert.ok(dm);
      const message = await createMessage(dm.id, "user", owner.id, "are you there?");

      // While blocked: the wake is refused and nothing consumes or acknowledges the message.
      const delivery = await deliverMessageToAgent(orchestrator, message.id, agent.id);
      assert.deepEqual(delivery, { status: "dropped", reason: "wake_suppressed" });
      assert.equal(orchestrator.starts.length, 0, "no start while blocked");
      assert.equal(await channelService.getAgentLegacyReadCursor(agent.id, dm.id), 0, "read cursor not advanced");
      assert.deepEqual(await orchestrator.receiveMessages(agent.id, false, 0), [], "not buffered as delivered");

      // A person restarts the agent (after fixing the model): the start carries the same message.
      const started = await orchestrator.startAgent(agent.id);
      assert.equal(started.outcome, "dispatched");
      assert.equal(orchestrator.starts.length, 1);
      const start = orchestrator.starts[0]!;
      const carried = [
        ...(start.wakeMessage ? [start.wakeMessage] : []),
        ...(start.resumeMessages ?? []),
      ].map((m) => m.message_id);
      assert.ok(carried.includes(message.id), `start carries message ${message.id}; got ${JSON.stringify(carried)}`);

      // Owed until the start that carried it reports its runtime active (the
      // agent:status wiring is covered in the deterministic orchestrator tests).
      assert.equal(await breaker.isCatchupOwed(agent.id), true, "not cleared by dispatch alone");
      assert.equal(await breaker.confirmCatchupDelivered(agent.id, start.launchId!), true);
      assert.equal(await breaker.isCatchupOwed(agent.id), false, "cleared once the carrying runtime is active");
    } finally {
      await orchestrator.shutdown();
    }
  });
}


/** Shared setup for the branch tests below: blocked agent (no session) with one owed message. */
async function blockedWithOwedMessage() {
  const { owner, server, machine, agent } = await seed(null);
  const orchestrator = new CapturingOrchestrator();
  bindMachine(orchestrator, machine.id, server.id);
  const breaker = (orchestrator as any).wakeCrashLoopBreaker;
  await breaker.recordStart(agent.id, "launch-1", Date.now());
  await breaker.recordStartFailure(agent.id, { launchId: "launch-1", reason: "model_not_configured", nowMs: Date.now() });
  const dm = await channelService.findOrCreateDM(server.id, owner.id, agent.id);
  assert.ok(dm);
  const owed = await createMessage(dm.id, "user", owner.id, "owed while blocked");
  assert.deepEqual(await deliverMessageToAgent(orchestrator, owed.id, agent.id), { status: "dropped", reason: "wake_suppressed" });
  return { owner, server, machine, agent, orchestrator, breaker, dm: dm!, owed };
}

const carriedIds = (start: Extract<ServerToMachineMessage, { type: "agent:start" }>) => [
  ...(start.wakeMessage ? [start.wakeMessage] : []),
  ...(start.resumeMessages ?? []),
].map((m) => m.message_id);

test("task #1221: a failed catch-up query leaves the catch-up owed, and the retry carries the same message", async ({ db: _db }) => {
  const { agent, orchestrator, breaker, owed } = await blockedWithOwedMessage();
  try {
    orchestrator.failNextInboxRead = true;
    assert.equal((await orchestrator.startAgent(agent.id)).outcome, "dispatched");
    assert.equal(carriedIds(orchestrator.starts[0]!).includes(owed.id), false, "the failed query carried nothing");
    assert.equal(await breaker.isCatchupOwed(agent.id), true, "still owed");
    // The start's runtime even comes up: it did not carry the catch-up, so nothing is cleared.
    assert.equal(await breaker.confirmCatchupDelivered(agent.id, orchestrator.starts[0]!.launchId!), false);
    assert.equal(await breaker.isCatchupOwed(agent.id), true);
    assert.equal((await orchestrator.startAgent(agent.id)).outcome, "dispatched");
    assert.ok(carriedIds(orchestrator.starts.at(-1)!).includes(owed.id), "the retry carries the owed message id");
  } finally {
    await orchestrator.shutdown();
  }
});

test("task #1221: a wake message left out of the bounded catch-up is appended, never dropped", async ({ db: _db }) => {
  const { owner, agent, orchestrator, breaker, dm, owed } = await blockedWithOwedMessage();
  try {
    await breaker.liftForConfigChange(agent.id);
    const wake = await createMessage(dm.id, "user", owner.id, "the message that wakes it");
    // The bounded catch-up returns only the older owed message.
    const real = messageService.getAgentResumeCatchupMessages;
    const spy = vi.spyOn(messageService, "getAgentResumeCatchupMessages").mockImplementationOnce(async (...args) => {
      const result = await real(...args);
      return { ...result, messages: result.messages.filter((m) => m.message_id !== wake.id) };
    });
    await deliverMessageToAgent(orchestrator, wake.id, agent.id);
    spy.mockRestore();
    const start = orchestrator.starts.at(-1)!;
    assert.equal(start.wakeMessage, undefined, "the daemon would ignore resumeMessages next to a wake message");
    assert.deepEqual(new Set(carriedIds(start)), new Set([owed.id, wake.id]));
  } finally {
    await orchestrator.shutdown();
  }
});

test("task #1221: if the carrying start's runtime fails, the next start carries the same message again", async ({ db: _db }) => {
  const { agent, orchestrator, breaker, owed } = await blockedWithOwedMessage();
  try {
    assert.equal((await orchestrator.startAgent(agent.id)).outcome, "dispatched");
    const first = orchestrator.starts.at(-1)!;
    assert.ok(carriedIds(first).includes(owed.id));
    // The runtime fails to come up (a retryable failure): no active report, so it stays owed.
    assert.equal(await breaker.isCatchupOwed(agent.id), true);
    assert.equal((await orchestrator.startAgent(agent.id)).outcome, "dispatched");
    assert.ok(carriedIds(orchestrator.starts.at(-1)!).includes(owed.id), "same message id carried again");
  } finally {
    await orchestrator.shutdown();
  }
});


test("task #1221: blocked message -> manual stop -> start again carries the same message (no session)", async ({ db: _db }) => {
  const { agent, orchestrator, breaker, owed } = await blockedWithOwedMessage();
  try {
    await orchestrator.stopAgent(agent.id);
    assert.equal(await breaker.isCatchupOwed(agent.id), true, "stopping does not deliver it");
    assert.equal((await orchestrator.startAgent(agent.id)).outcome, "dispatched");
    assert.ok(carriedIds(orchestrator.starts.at(-1)!).includes(owed.id), "the start after the stop carries the same message id");
  } finally {
    await orchestrator.shutdown();
  }
});

// RFC 071 F9 (#proj-raft-computer:#56): the start after the block, while a
// runtime-profile daemon_release_notice is pending, would carry BOTH
// config.runtimeProfileControl and the owed resumeMessages (no wake). An older
// daemon renders only the notice for such a start and drops resumeMessages; its
// OAR host never even acks a notice that came with a start, so the notice
// returns on every start. The server leaves the control off that start on a
// daemon without DAEMON_CAPABILITY_CONTROL_START_CATCHUP_V1, so the catch-up
// goes through and the notice comes with a later start. A daemon that
// advertises the capability renders both, and gets both.
const F9_RELEASE_NOTICE = {
  kind: "daemon_release_notice" as const,
  key: "release-notice-f9",
  message: "Runtime Profile notice: daemon upgraded.",
};

test("RFC 071 F9: an older daemon (OAR host never acks the notice) gets the owed catch-up without the control, then the notice on a later start", async ({ db: _db }) => {
  const { agent, orchestrator, breaker, owed } = await blockedWithOwedMessage();
  // Never acked: the notice is pending on every start, as on an old OAR host.
  const spy = vi.spyOn(agentRuntimeProfileService, "getPendingRuntimeProfileControl").mockResolvedValue(F9_RELEASE_NOTICE);
  try {
    assert.equal((await orchestrator.startAgent(agent.id)).outcome, "dispatched");
    const start = orchestrator.starts.at(-1)!;
    assert.equal(start.wakeMessage, undefined);
    assert.equal(start.resumePrompt, undefined);
    assert.ok(carriedIds(start).includes(owed.id), "the start carries the owed message id");
    assert.ok(!start.config.runtimeProfileControl, "F9: the control is left off a catch-up start on a daemon that would drop the catch-up");
    // The daemon renders the catch-up (no control on this start) and reports the launch active.
    assert.equal(await breaker.confirmCatchupDelivered(agent.id, start.launchId!), true);
    assert.equal(await breaker.isCatchupOwed(agent.id), false, "the catch-up is delivered, not owed forever");
    // The notice is still pending and comes with the next start.
    assert.equal((await orchestrator.startAgent(agent.id)).outcome, "dispatched");
    assert.deepEqual(orchestrator.starts.at(-1)!.config.runtimeProfileControl, F9_RELEASE_NOTICE);
  } finally {
    spy.mockRestore();
    await orchestrator.shutdown();
  }
});

test("RFC 071 F9: a daemon that renders both gets the control and the owed catch-up on one start, which delivers it", async ({ db: _db }) => {
  const { agent, machine, orchestrator, breaker, owed } = await blockedWithOwedMessage();
  (orchestrator as any).machineConnections.get(machine.id).capabilities.add(DAEMON_CAPABILITY_CONTROL_START_CATCHUP_V1);
  const spy = vi.spyOn(agentRuntimeProfileService, "getPendingRuntimeProfileControl").mockResolvedValue(F9_RELEASE_NOTICE);
  try {
    assert.equal((await orchestrator.startAgent(agent.id)).outcome, "dispatched");
    const start = orchestrator.starts.at(-1)!;
    assert.deepEqual(start.config.runtimeProfileControl, F9_RELEASE_NOTICE);
    assert.equal(start.wakeMessage, undefined);
    assert.equal(start.resumePrompt, undefined);
    assert.ok(carriedIds(start).includes(owed.id));
    assert.equal(await breaker.confirmCatchupDelivered(agent.id, start.launchId!), true);
    assert.equal(await breaker.isCatchupOwed(agent.id), false);
  } finally {
    spy.mockRestore();
    await orchestrator.shutdown();
  }
});

test("RFC 071 F9: a capability read error counts as not declared and does not fail the start", async ({ db: _db }) => {
  const { agent, orchestrator, breaker, owed } = await blockedWithOwedMessage();
  const spy = vi.spyOn(agentRuntimeProfileService, "getPendingRuntimeProfileControl").mockResolvedValue(F9_RELEASE_NOTICE);
  const capability = vi.spyOn(orchestrator, "machineAdvertisesCapability").mockRejectedValue(new Error("shared store unavailable"));
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    assert.equal((await orchestrator.startAgent(agent.id)).outcome, "dispatched");
    assert.ok(capability.mock.calls.length > 0, "precondition: the capability was read");
    const start = orchestrator.starts.at(-1)!;
    assert.ok(carriedIds(start).includes(owed.id));
    assert.ok(!start.config.runtimeProfileControl, "not declared: the control is left off");
    assert.ok(warn.mock.calls.some((call) => String(call[0]).includes("treated as not declared")), "the read error is logged");
    assert.equal(await breaker.confirmCatchupDelivered(agent.id, start.launchId!), true);
  } finally {
    warn.mockRestore();
    capability.mockRestore();
    spy.mockRestore();
    await orchestrator.shutdown();
  }
});

test("task #1221: an owed catch-up the agent has since read is settled by the next start's build, not owed forever", async ({ db: _db }) => {
  const { agent, dm, orchestrator, breaker, owed } = await blockedWithOwedMessage();
  try {
    assert.equal(await breaker.isCatchupOwed(agent.id), true, "precondition: owed");
    // The agent reads the owed message itself (e.g. `raft message check`).
    await channelService.markAgentLegacyRead(agent.id, dm.id, owed.seq);
    assert.equal((await orchestrator.startAgent(agent.id)).outcome, "dispatched");
    assert.equal(carriedIds(orchestrator.starts.at(-1)!).includes(owed.id), false, "precondition: nothing unread to carry");
    assert.equal(await breaker.isCatchupOwed(agent.id), false, "nothing unread: no longer owed");
  } finally {
    await orchestrator.shutdown();
  }
});

test("task #358: a readable inbox with nothing unread sends no resume prompt (the daemon's empty resume stays)", async ({ db: _db }) => {
  const { server, machine, agent } = await seed("kimi-session-358");
  const orchestrator = new CapturingOrchestrator();
  try {
    bindMachine(orchestrator, machine.id, server.id);
    assert.equal((await orchestrator.startAgent(agent.id)).outcome, "dispatched");
    const start = orchestrator.starts[0]!;
    assert.equal(start.resumePrompt, undefined, "nothing unread is a verified empty, not an unverified one");
    assert.equal(start.unreadSummary, undefined);
  } finally {
    await orchestrator.shutdown();
  }
});

// The open tasks an agent holds ride a resume start with nothing else to
// deliver (`agent:start` `openTasks`), so the daemon does not tell it to stop.
// Same real path as above: real rows, the reference inbox chain, a captured
// socket. Tasks are written as rows (no host message), so the agent has
// nothing unread unless a test posts a message.
async function seedWithOpenTasks(sessionId: string | null) {
  const fx = await seed(sessionId);
  const db = getDb();
  // A handle (the seed's display-style name has a space), so the DM has a task ref.
  const handle = `ot-owner-${(sessionId ?? "fresh").replace(/[^a-z0-9]/gi, "").slice(-12)}`;
  await db.update(users).set({ name: handle }).where(eq(users.id, fx.owner.id));
  const dm = await channelService.findOrCreateDM(fx.server.id, fx.owner.id, fx.agent.id);
  assert.ok(dm);
  const row = (taskNumber: number, title: string, status: "todo" | "in_progress" | "in_review" | "done") => ({
    channelId: dm.id, taskNumber, title, status, createdByType: "user" as const, createdById: fx.owner.id,
    claimedByType: "agent" as const, claimedById: fx.agent.id,
    updatedAt: new Date(Date.now() - taskNumber * 60_000),
  });
  await db.insert(tasks).values([
    row(1, "Finish the rollout", "in_progress"),
    row(2, "Write the follow-up", "todo"),
    row(3, "Waiting on review", "in_review"),
    row(4, "Already done", "done"),
  ]);
  return { ...fx, dm: dm!, handle };
}

function wakeFor(dmId: string, owner: { id: string; name: string }, message: { id: string; seq: number; content: string }): AgentMessage {
  return {
    channel_id: dmId, channel_name: owner.name, channel_type: "dm",
    sender_id: owner.id, sender_name: owner.name, sender_type: "human",
    content: message.content, timestamp: new Date().toISOString(), message_id: message.id, seq: message.seq,
  };
}

test("resume open tasks: a resumed start with nothing to deliver names the agent's todo / in_progress tasks", async ({ db: _db }) => {
  const { server, machine, agent, handle } = await seedWithOpenTasks("kimi-session-ot-1");
  const orchestrator = new CapturingOrchestrator();
  try {
    bindMachine(orchestrator, machine.id, server.id);
    assert.equal((await orchestrator.startAgent(agent.id)).outcome, "dispatched");
    const start = orchestrator.starts[0]!;
    assert.equal(start.wakeMessage, undefined);
    assert.equal(start.resumePrompt, undefined, "precondition: the catch-up was read");
    assert.equal(start.resumeMessages, undefined, "precondition: nothing unread");
    assert.deepEqual(start.openTasks, {
      tasks: [
        { ref: `dm:@${handle}:#1`, title: "Finish the rollout", status: "in_progress" },
        { ref: `dm:@${handle}:#2`, title: "Write the follow-up", status: "todo" },
      ],
      more: 0,
    });
  } finally {
    await orchestrator.shutdown();
  }
});

test("resume open tasks: also carried on fresh starts without a session (#proj-runtime:#80)", async ({ db: _db }) => {
  const { server, machine, agent, handle } = await seedWithOpenTasks(null);
  const orchestrator = new CapturingOrchestrator();
  try {
    bindMachine(orchestrator, machine.id, server.id);
    assert.equal((await orchestrator.startAgent(agent.id)).outcome, "dispatched");
    assert.deepEqual(orchestrator.starts[0]!.openTasks, {
      tasks: [
        { ref: `dm:@${handle}:#1`, title: "Finish the rollout", status: "in_progress" },
        { ref: `dm:@${handle}:#2`, title: "Write the follow-up", status: "todo" },
      ],
      more: 0,
    });
  } finally {
    await orchestrator.shutdown();
  }
});

test("resume open tasks: absent when the start carries a wake message", async ({ db: _db }) => {
  const { owner, server, machine, agent, dm } = await seedWithOpenTasks("kimi-session-ot-2");
  const orchestrator = new CapturingOrchestrator();
  try {
    bindMachine(orchestrator, machine.id, server.id);
    const [ownerRow] = await getDb().select({ id: users.id, name: users.name }).from(users).where(eq(users.id, owner.id));
    const message = await createMessage(dm.id, "user", owner.id, "please look at this");
    assert.equal((await orchestrator.startAgent(agent.id, { wakeMessage: wakeFor(dm.id, ownerRow!, message) })).outcome, "dispatched");
    const start = orchestrator.starts[0]!;
    assert.equal(start.wakeMessage?.message_id, message.id, "precondition: the wake message is carried");
    assert.equal("openTasks" in start, false);
  } finally {
    await orchestrator.shutdown();
  }
});

test("resume open tasks: absent when the start carries catch-up messages, or the catch-up could not be read", async ({ db: _db }) => {
  const { owner, server, machine, agent, dm } = await seedWithOpenTasks("kimi-session-ot-3");
  const orchestrator = new CapturingOrchestrator();
  try {
    bindMachine(orchestrator, machine.id, server.id);
    orchestrator.failNextInboxRead = true;
    assert.equal((await orchestrator.startAgent(agent.id)).outcome, "dispatched");
    const unreadable = orchestrator.starts.at(-1)!;
    assert.equal(unreadable.resumePrompt, RESUME_CATCHUP_UNAVAILABLE_PROMPT, "precondition: the catch-up read failed");
    assert.equal("openTasks" in unreadable, false);

    await createMessage(dm.id, "user", owner.id, "sent while it was away");
    assert.equal((await orchestrator.startAgent(agent.id)).outcome, "dispatched");
    const catchup = orchestrator.starts.at(-1)!;
    assert.ok((catchup.resumeMessages?.length ?? 0) > 0, "precondition: the catch-up carries the message");
    assert.equal("openTasks" in catchup, false);
  } finally {
    await orchestrator.shutdown();
  }
});

test("#wg-ax:#60: cold-start catch-up uses newest-first only for Computers advertising DAEMON_CAPABILITY_CATCHUP_NEWEST_FIRST_V1", async ({ db: _db }) => {
  const { owner, server, machine, agent, dm } = await seedWithOpenTasks("kimi-session-ax-60");
  const posted = [];
  for (let i = 1; i <= 8; i += 1) {
    posted.push(await createMessage(dm.id, "user", owner.id, `offline msg ${i}`));
  }

  const orchestrator = new CapturingOrchestrator();
  try {
    bindMachine(orchestrator, machine.id, server.id);

    // Without capability: older daemon keeps oldest-first (msgs 1..5), no catchup_skipped_earlier.
    assert.equal((await orchestrator.startAgent(agent.id)).outcome, "dispatched");
    const oldestStart = orchestrator.starts.at(-1)!;
    assert.deepEqual(
      (oldestStart.resumeMessages ?? []).map((m) => m.content),
      ["offline msg 1", "offline msg 2", "offline msg 3", "offline msg 4", "offline msg 5"],
    );
    assert.equal(oldestStart.resumeMessages?.[0]?.catchup_skipped_earlier, undefined);

    // With capability: newest 5 (msgs 4..8) in ascending seq order, with catchup_skipped_earlier on the first message.
    await orchestrator.stopAgent(agent.id);
    (orchestrator as any).machineConnections.get(machine.id).capabilities.add(DAEMON_CAPABILITY_CATCHUP_NEWEST_FIRST_V1);
    assert.equal((await orchestrator.startAgent(agent.id)).outcome, "dispatched");
    const newestStart = orchestrator.starts.at(-1)!;
    assert.deepEqual(
      (newestStart.resumeMessages ?? []).map((m) => m.content),
      ["offline msg 4", "offline msg 5", "offline msg 6", "offline msg 7", "offline msg 8"],
    );
    assert.deepEqual(newestStart.resumeMessages?.[0]?.catchup_skipped_earlier, {
      count: 3,
      before_seq: posted[3]!.seq,
    });
    assert.equal(newestStart.resumeMessages?.[1]?.catchup_skipped_earlier, undefined);
  } finally {
    await orchestrator.shutdown();
  }
});

test("#proj-runtime:#128: activeWorkbench is gated behind default-off wake_recycle_workbench and bounds reminders in SQL", async ({ db: _db }) => {
  const { owner, server, machine, agent, dm, handle } = await seedWithOpenTasks("kimi-session-128-wb");
  const now = Date.now();
  await getDb().insert(reminders).values([
    ...Array.from({ length: 6 }, (_, i) => ({
      serverId: server.id,
      ownerAgentId: agent.id,
      title: `Upcoming reminder ${i + 1}`,
      fireAt: new Date(now + (i + 1) * 600_000),
      status: "scheduled" as const,
      createdByType: "agent" as const,
      createdById: agent.id,
    })),
    {
      serverId: server.id,
      ownerAgentId: agent.id,
      title: "Far future reminder",
      fireAt: new Date(now + 72 * 3600_000),
      status: "scheduled",
      createdByType: "agent",
      createdById: agent.id,
    },
  ]);

  const orchestrator = new CapturingOrchestrator();
  try {
    bindMachine(orchestrator, machine.id, server.id);
    const [ownerRow] = await getDb().select({ id: users.id, name: users.name }).from(users).where(eq(users.id, owner.id));
    const msg1 = await createMessage(dm.id, "user", owner.id, "flag off check");
    assert.equal((await orchestrator.startAgent(agent.id, { wakeMessage: wakeFor(dm.id, ownerRow!, msg1) })).outcome, "dispatched");
    const offStart = orchestrator.starts.at(-1)!;
    assert.equal("openTasks" in offStart, false);
    assert.equal("activeWorkbench" in offStart, false, "default-off wake_recycle_workbench must not attach activeWorkbench");

    await createFeatureFlag({
      key: WAKE_RECYCLE_WORKBENCH_FEATURE_FLAG_KEY,
      randomizationUnit: "server",
      defaultEnabled: true,
    });
    await orchestrator.stopAgent(agent.id);
    await getDb().update(agents).set({ status: "inactive" }).where(eq(agents.id, agent.id));
    (orchestrator as any).updateCache(agent.id, { status: "inactive" });
    const msg2 = await createMessage(dm.id, "user", owner.id, "flag on check");
    assert.equal((await orchestrator.startAgent(agent.id, { wakeMessage: wakeFor(dm.id, ownerRow!, msg2) })).outcome, "dispatched");
    const onStart = orchestrator.starts.at(-1)!;
    assert.equal("openTasks" in onStart, false, "openTasks stays empty-wake only");
    assert.deepEqual(onStart.activeWorkbench?.tasks, {
      tasks: [
        { ref: `dm:@${handle}:#1`, title: "Finish the rollout", status: "in_progress" },
        { ref: `dm:@${handle}:#2`, title: "Write the follow-up", status: "todo" },
      ],
      more: 0,
    });
    assert.equal(onStart.activeWorkbench?.reminders?.items.length, 5, "SQL limit caps upcoming reminders to 5");
    assert.equal(onStart.activeWorkbench?.reminders?.items[0]?.summary, "Upcoming reminder 1");
    assert.equal(onStart.activeWorkbench?.reminders?.hasMore, true, "6th upcoming reminder flips hasMore via LIMIT+1");
  } finally {
    await orchestrator.shutdown();
  }
});
