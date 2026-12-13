import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

import { WORKER_V1_FEATURE_FLAG_KEY, workersRowsDigest } from "@botiverse/raft-shared";
import { and, eq } from "drizzle-orm";

import { getDb } from "../db/index";
import { agentWorkerEvents, agents, featureFlagRules, featureFlags, integrationAuditEvents, machines, serverMembers, users } from "../db/schema";
import { addAgent, addHuman, createChannel, getOrCreateThread } from "../services/channelService";
import { createMessage } from "../services/messageService";
import { createServer } from "../services/serverService";
import { workersCacheService } from "../services/workersCacheService";
import { RouteFailureError } from "../tracing/routeFailure";
import { createApiTest } from "../test/integration/apiTest";
import { fixturePasswordHash, tokenForHuman } from "../test/integration/credentials";

// docs/contracts/worker-snapshot.md, the routes: the read is for whoever may
// read the agent's activity log, behind worker_v1, with freshness by the
// server's clock and only rows of conversations the viewer reads; the Stop
// has a sub-agent Stop's authority, refuses with a reason (409) when the
// Computer is offline, the snapshot stale or the Computer older, names the
// Worker with the stopper's handle from the session, and is audited.

const test = createApiTest({ humanActivityMuteFlagDefaultEnabled: true });

async function seed(slug: string, opts: { workers: boolean }) {
  const db = getDb();
  const person = async (name: string) => {
    const [row] = await db.insert(users).values({
      email: `${name}-${slug}-${randomUUID().slice(0, 6)}@slock.test`,
      name: `${name}${slug.replace(/[^a-z0-9]/g, "")}${randomUUID().slice(0, 4)}`,
      displayName: name,
      passwordHash: await fixturePasswordHash("password123"),
      emailVerified: true,
      profileSetupCompletedAt: new Date(),
    }).returning();
    return row!;
  };
  const owner = await person("owner");
  const member = await person("member");
  const server = await createServer(`Workers ${slug}`, `${slug}-${randomUUID().slice(0, 6)}`, owner.id);
  await db.insert(serverMembers).values([{ serverId: server.id, userId: member.id, role: "member" }]);
  // The flag is made in Feature Flag Admin (no migration seeds it): here as it is there, default off.
  await db.insert(featureFlags).values({ key: WORKER_V1_FEATURE_FLAG_KEY, randomizationUnit: "server", salt: "test", defaultEnabled: false }).onConflictDoNothing();
  if (opts.workers) {
    await db.insert(featureFlagRules).values({ flagKey: WORKER_V1_FEATURE_FLAG_KEY, stage: "server", priority: 0, decision: "allow", values: [server.id] });
  }
  const [machine] = await db.insert(machines).values({
    serverId: server.id, userId: owner.id, name: `${slug}-computer`, apiKeyHash: `unused-${slug}-${randomUUID()}`, runtimes: ["claude"],
  }).returning();
  const [agent] = await db.insert(agents).values({
    serverId: server.id, name: `bot${randomUUID().slice(0, 6)}`, status: "inactive", runtime: "claude", model: "sonnet",
    executionMode: "byoc", machineId: machine!.id, creatorType: "user", creatorId: owner.id,
  }).returning();
  const channel = await createChannel(server.id, `wk-${randomUUID().slice(0, 6)}`);
  await addHuman(channel.id, owner.id);
  await addAgent(channel.id, agent!.id);
  const parent = await createMessage(channel.id, "user", owner.id, "Plan the window");
  const thread = await getOrCreateThread(parent.id, owner.id, "user");
  const target = `#${channel.name}:${parent.id.slice(0, 8)}`;
  return { server, machine: machine!, agent: agent!, owner, target, threadId: thread.id, channelId: channel.id, parentId: parent.id, tokens: { owner: await tokenForHuman(owner.email), member: await tokenForHuman(member.email) } };
}

function api(baseUrl: string, serverId: string, agentId: string) {
  const headers = (token: string) => ({ Authorization: `Bearer ${token}`, "X-Server-Id": serverId, "Content-Type": "application/json" });
  return {
    read: (token: string) => fetch(`${baseUrl}/api/agents/${agentId}/workers`, { headers: headers(token) }),
    recent: (token: string, asServer = serverId) => fetch(`${baseUrl}/api/agents/${agentId}/workers/recent`, { headers: { ...headers(token), "X-Server-Id": asServer } }),
    timeline: (token: string, launchId: string, asServer = serverId) => fetch(`${baseUrl}/api/agents/${agentId}/workers/${launchId}/timeline`, { headers: { ...headers(token), "X-Server-Id": asServer } }),
    stop: (token: string, worker = "w1") => fetch(`${baseUrl}/api/agents/${agentId}/workers/${worker}/stop`, { method: "POST", headers: headers(token), body: "{}" }),
  };
}

const row = (agentId: string, object: string, extra: Record<string, unknown> = {}) => ({
  agentId, worker: "w1", object, objectKind: "thread" as const, since: "2026-11-23T10:00:00.000Z", state: "running" as const, model: "claude-opus-5-5", rule: "threads with work go out", ...extra,
});

async function write(machineId: string, rows: unknown[], receivedAgoMs = 1_000) {
  await workersCacheService.write(machineId, { protocolVersion: 1, reportedAt: "2026-11-23T10:05:00.000Z", workers: rows }, new Date(Date.now() - receivedAgoMs).toISOString());
}

function fakeOrchestrator(answer: () => Promise<{ outcome: string }> = async () => ({ outcome: "stopped" })) {
  const calls: Array<{ agentId: string; machineId: string | null; worker: string; stoppedBy: string | null }> = [];
  return {
    calls,
    orchestrator: {
      stopAgentWorker: async (agentId: string, machineId: string | null, worker: string, stoppedBy: string | null) => {
        calls.push({ agentId, machineId, worker, stoppedBy });
        return answer();
      },
    },
  };
}

async function auditRows(serverId: string) {
  return getDb().select().from(integrationAuditEvents)
    .where(and(eq(integrationAuditEvents.serverId, serverId), eq(integrationAuditEvents.eventType, "agent.worker_stopped")));
}

test("read: worker_v1 off is 404 worker_v1_off; on: unknown until the Computer reports, then its rows with the server's age, stale past 30 s", async ({ app }) => {
  const off = await seed("wk-off", { workers: false });
  const offRead = await api(app.baseUrl, off.server.id, off.agent.id).read(off.tokens.owner);
  assert.deepEqual([offRead.status, ((await offRead.json()) as { code?: string }).code], [404, "worker_v1_off"]);

  const s = await seed("wk-read", { workers: true });
  const routes = api(app.baseUrl, s.server.id, s.agent.id);
  const unknown = await routes.read(s.tokens.owner);
  assert.equal(unknown.headers.get("cache-control"), "private, no-store");
  assert.deepEqual(await unknown.json(), { status: "unknown" });
  await write(s.machine.id, [row(s.agent.id, s.target), row("someone-else", s.target)]);
  const known = (await (await routes.read(s.tokens.owner)).json()) as { status: string; ageMs: number; stale: boolean; digest: string; workers: Array<Record<string, unknown>> };
  // The nudge's digest: of the agent's rows as the server parsed them (here all of them are visible).
  assert.equal(known.digest, workersRowsDigest(known.workers as never));
  assert.equal(known.status, "known");
  assert.equal(known.stale, false);
  assert.ok(known.ageMs >= 1_000 && known.ageMs < 30_000);
  assert.deepEqual(known.workers, [row(s.agent.id, s.target)], "its own rows only");
  await write(s.machine.id, [row(s.agent.id, s.target)], 45_000);
  assert.equal(((await (await routes.read(s.tokens.owner)).json()) as { stale: boolean }).stale, true);
});

test("#38 read: omitted is how many of the agent's rows the snapshot's caps dropped (0 normally), and the digest covers it", async ({ app }) => {
  const s = await seed("wk-omit", { workers: true });
  const routes = api(app.baseUrl, s.server.id, s.agent.id);
  await write(s.machine.id, [row(s.agent.id, s.target)]);
  const plain = (await (await routes.read(s.tokens.owner)).json()) as { omitted: number; digest: string; workers: unknown[] };
  assert.equal(plain.omitted, 0);
  assert.equal(plain.digest, workersRowsDigest(plain.workers as never));
  const snapshotValue = { protocolVersion: 1, reportedAt: "2026-11-23T10:05:00.000Z", workers: [row(s.agent.id, s.target)] };
  await workersCacheService.write(s.machine.id, snapshotValue, new Date(Date.now() - 1_000).toISOString(), { [s.agent.id]: 7, "someone-else": 2 });
  const cut = (await (await routes.read(s.tokens.owner)).json()) as { omitted: number; digest: string; workers: unknown[] };
  assert.equal(cut.omitted, 7, "its own count only");
  assert.equal(cut.digest, workersRowsDigest(cut.workers as never, 7));
  assert.notEqual(cut.digest, plain.digest);
});

test("read: a row of a conversation the viewer does not read is left out; its Worker may still be stopped by name, and the answer names no conversation", async ({ app }) => {
  const s = await seed("wk-hidden", { workers: true });
  await write(s.machine.id, [row(s.agent.id, s.target), row(s.agent.id, "#nowhere:deadbeef", { worker: "w2" })]);
  const routes = api(app.baseUrl, s.server.id, s.agent.id);
  const read = (await (await routes.read(s.tokens.owner)).json()) as { workers: Array<{ worker: string }> };
  assert.deepEqual(read.workers.map((each) => each.worker), ["w1"]);
  // Tenny's ruling: whoever may stop the agent may stop its Worker by name, row hidden or not.
  const fake = fakeOrchestrator();
  app.app.set("agentOrchestrator", fake.orchestrator);
  const stopped = await routes.stop(s.tokens.owner, "w2");
  assert.equal(stopped.status, 200);
  assert.deepEqual(await stopped.json(), { outcome: "stopped" });
  assert.deepEqual(fake.calls.map((call) => call.worker), ["w2"]);
});

test("stop: the person's handle from the session reaches the Computer; offline, stale and older Computers are 409 with their reason; a bad name is 400; each attempt past the checks is audited", async ({ app }) => {
  const s = await seed("wk-stop", { workers: true });
  const routes = api(app.baseUrl, s.server.id, s.agent.id);
  let answer = { outcome: "stopped" };
  const fake = fakeOrchestrator(async () => answer);
  app.app.set("agentOrchestrator", fake.orchestrator);

  const ok = await routes.stop(s.tokens.owner);
  assert.deepEqual([ok.status, await ok.json()], [200, { outcome: "stopped" }]);
  assert.deepEqual(fake.calls, [{ agentId: s.agent.id, machineId: s.machine.id, worker: "w1", stoppedBy: s.owner.name }]);
  answer = { outcome: "not_found" };
  assert.deepEqual(await (await routes.stop(s.tokens.owner)).json(), { outcome: "not_found" }, "idempotent");
  for (const [outcome, code] of [["computer_offline", "computer_offline"], ["workers_snapshot_stale", "workers_snapshot_stale"], ["computer_upgrade_required", "computer_upgrade_required"]] as const) {
    answer = { outcome };
    const refused = await routes.stop(s.tokens.owner);
    assert.deepEqual([refused.status, ((await refused.json()) as { code?: string }).code], [409, code]);
  }
  assert.equal((await routes.stop(s.tokens.owner, "x1")).status, 400);
  const rows = await auditRows(s.server.id);
  assert.deepEqual(rows.map((each) => (each.metadata as { result: string }).result).sort(), ["computer_offline", "computer_upgrade_required", "not_found", "stopped", "workers_snapshot_stale"]);
});

test("stop: no answer in time is 504 computer_timeout, and audited", async ({ app }) => {
  const s = await seed("wk-timeout", { workers: true });
  const routes = api(app.baseUrl, s.server.id, s.agent.id);
  const fake = fakeOrchestrator(async () => { throw new RouteFailureError("daemon_timeout", "daemon did not answer"); });
  app.app.set("agentOrchestrator", fake.orchestrator);
  const timedOut = await routes.stop(s.tokens.owner);
  assert.deepEqual([timedOut.status, ((await timedOut.json()) as { code?: string }).code], [504, "computer_timeout"]);
  assert.deepEqual((await auditRows(s.server.id)).map((each) => (each.metadata as { result: string }).result), ["computer_timeout"]);
});

// docs/contracts/worker-events.md, the reads: the panel's gate; rows only of
// conversations the viewer reads (a launch with no channel is no one's); the
// timeline 404s when the viewer may not read it; the live row's stall and
// time in a tool by the server's clock.

async function timelineRows(s: Awaited<ReturnType<typeof seed>>, launchId: string, channelId: string | null, ended = true) {
  const base = { serverId: s.server.id, agentId: s.agent.id, launchId, worker: "w1", channelId, parentMessageId: null, taskId: null, occurredAt: new Date() };
  await getDb().insert(agentWorkerEvents).values([
    { ...base, seq: 1, kind: "handed_out", data: { object: s.target, objectKind: "thread" } },
    { ...base, seq: 2, kind: "delivered", data: { messageId: "m-1", sender: "human", via: "queued" } },
    ...(ended ? [{ ...base, seq: 3, kind: "ended" as const, data: { reason: "done" as const, note: "PR opened.\nMore.", handedBack: 0, durationMs: 1_000 } }] : []),
  ]);
}

test("recent and timeline: worker_v1 off is 404; activity-log readers only; a launch with no channel, or one the viewer does not read, is left out and its timeline is 404", async ({ app }) => {
  const off = await seed("wk-roff", { workers: false });
  assert.equal((await api(app.baseUrl, off.server.id, off.agent.id).recent(off.tokens.owner)).status, 404);
  const s = await seed("wk-recent", { workers: true });
  const routes = api(app.baseUrl, s.server.id, s.agent.id);
  const seen = "worker-w1-5f0c1d2e-0000-4000-8000-00000000000a";
  const noChannel = "worker-w2-5f0c1d2e-0000-4000-8000-00000000000b";
  const elsewhere = "worker-w3-5f0c1d2e-0000-4000-8000-00000000000c";
  const hidden = await createChannel(s.server.id, `wk-hidden-${randomUUID().slice(0, 6)}`, undefined, "private");
  await timelineRows(s, seen, s.threadId);
  await timelineRows(s, noChannel, null);
  await timelineRows(s, elsewhere, hidden.id, false);
  const recent = await routes.recent(s.tokens.owner);
  assert.equal(recent.status, 200);
  assert.equal(recent.headers.get("cache-control"), "private, no-store");
  const body = (await recent.json()) as { workers: Array<Record<string, unknown>> };
  assert.deepEqual(body.workers.map((row) => [row.launchId, row.worker, row.object, row.reason, row.handedBack]), [[seen, "w1", s.target, "done", 0]]);
  // A stored note came from a daemon whose Workers are told it is public (the server keeps no other): shown, its first line here.
  assert.equal(body.workers[0]!.noteFirstLine, "PR opened.");
  const timeline = await routes.timeline(s.tokens.owner, seen);
  assert.equal(timeline.status, 200);
  const events = ((await timeline.json()) as { events: Array<{ seq: number; kind: string; data: Record<string, unknown> }> }).events;
  assert.deepEqual(events.map((each) => [each.seq, each.kind]), [[1, "handed_out"], [2, "delivered"], [3, "ended"]]);
  assert.deepEqual(events[2]!.data, { reason: "done", note: "PR opened.\nMore.", handedBack: 0, durationMs: 1_000 });
  for (const launchId of [noChannel, elsewhere, "worker-w9-5f0c1d2e-0000-4000-8000-00000000000f", "not-a-launch"]) {
    const answer = await routes.timeline(s.tokens.owner, launchId);
    assert.deepEqual([answer.status, ((await answer.json()) as { code?: string }).code], [404, "worker_timeline_not_found"], launchId);
    // Never kept by a cache, a malformed id's answer included.
    assert.equal(answer.headers.get("cache-control"), "private, no-store", launchId);
  }
  // A member who may not read the agent's activity log.
  assert.equal((await routes.recent(s.tokens.member)).status, 403);
  assert.equal((await routes.timeline(s.tokens.member, seen)).status, 403);
  // Another server's owner (a joint channel's peer, say) asking under their own server: the agent is not there.
  const peer = await seed("wk-peer", { workers: true });
  assert.equal((await routes.recent(peer.tokens.owner, peer.server.id)).status, 404);
  assert.equal((await routes.timeline(peer.tokens.owner, seen, peer.server.id)).status, 404);
});

test("#40 label: a row's label goes where its rule goes (a viewer who reads the row), never to anyone else; a handed_out's label stays on the timeline for its readers", async ({ app }) => {
  const s = await seed("wk-label", { workers: true });
  const routes = api(app.baseUrl, s.server.id, s.agent.id);
  await write(s.machine.id, [row(s.agent.id, s.target, { label: "reviewer" }), row(s.agent.id, "#nowhere:deadbeef", { worker: "w2", label: "hidden-one" })]);
  const owner = await routes.read(s.tokens.owner);
  const ownerText = await owner.text();
  const read = JSON.parse(ownerText) as { workers: Array<Record<string, unknown>> };
  assert.deepEqual(read.workers, [row(s.agent.id, s.target, { label: "reviewer" })], "with its rule, the label as stored");
  assert.equal(ownerText.includes("hidden-one"), false, "a row the viewer does not read: neither its rule nor its label");
  // A member who may not read the agent's activity log sees no rule, and no label.
  const member = await routes.read(s.tokens.member);
  assert.equal(member.status, 403);
  assert.equal((await member.text()).includes("reviewer"), false);
  // An older daemon (or a privacy-mode one) sends none: absent.
  await write(s.machine.id, [row(s.agent.id, s.target)]);
  assert.equal("label" in ((await (await routes.read(s.tokens.owner)).json()) as { workers: Array<Record<string, unknown>> }).workers[0]!, false);

  const launchId = "worker-w1-5f0c1d2e-0000-4000-8000-0000000000c1";
  const base = { serverId: s.server.id, agentId: s.agent.id, launchId, worker: "w1", channelId: s.threadId, parentMessageId: null, taskId: null, occurredAt: new Date() };
  await getDb().insert(agentWorkerEvents).values([{ ...base, seq: 1, kind: "handed_out", data: { object: s.target, objectKind: "thread", rule: "threads with work go out", label: "reviewer" } }]);
  const events = ((await (await routes.timeline(s.tokens.owner, launchId)).json()) as { events: Array<{ kind: string; data: Record<string, unknown> }> }).events;
  assert.deepEqual(events[0]!.data, { object: s.target, objectKind: "thread", rule: "threads with work go out", label: "reviewer" });
  const memberTimeline = await routes.timeline(s.tokens.member, launchId);
  assert.equal(memberTimeline.status, 403);
  assert.equal((await memberTimeline.text()).includes("reviewer"), false);
});

test("read: a row's stall and time in a tool are the server's, shifted by the Computer's clock offset", async ({ app }) => {
  const s = await seed("wk-live", { workers: true });
  const routes = api(app.baseUrl, s.server.id, s.agent.id);
  const nowMs = Date.now();
  // The Computer's clock runs an hour behind: its reportedAt and lastEventAt are an hour early.
  const skew = 60 * 60_000;
  const reportedAt = new Date(nowMs - 1_000 - skew).toISOString();
  const rows = [
    row(s.agent.id, s.target, { worker: "w1", doing: "model", lastEventAt: new Date(nowMs - 11 * 60_000 - skew).toISOString() }),
    row(s.agent.id, s.target, { worker: "w2", doing: "model", lastEventAt: new Date(nowMs - 2 * 60_000 - skew).toISOString() }),
    row(s.agent.id, s.target, { worker: "w3", doing: "tool", tool: "Bash", lastEventAt: new Date(nowMs - 12 * 60_000 - skew).toISOString() }),
    row(s.agent.id, s.target, { worker: "w4", doing: "idle" }),
  ];
  await workersCacheService.write(s.machine.id, { protocolVersion: 1, reportedAt, workers: rows }, new Date(nowMs - 1_000).toISOString());
  const read = (await (await routes.read(s.tokens.owner)).json()) as { workers: Array<{ worker: string; stalled?: boolean; inToolForMs?: number }> };
  const by = new Map(read.workers.map((each) => [each.worker, each]));
  assert.equal(by.get("w1")!.stalled, true, "11 minutes silent in the model");
  assert.equal(by.get("w2")!.stalled, false);
  assert.ok(by.get("w3")!.inToolForMs! >= 12 * 60_000 - 5_000 && by.get("w3")!.inToolForMs! < 13 * 60_000, String(by.get("w3")!.inToolForMs));
  assert.equal(by.get("w3")!.stalled, undefined, "a long tool is no stall");
  assert.deepEqual([by.get("w4")!.stalled, by.get("w4")!.inToolForMs], [undefined, undefined]);
  // A stale snapshot (received 45 s ago) says nothing about now: neither is made up from it.
  await workersCacheService.write(s.machine.id, { protocolVersion: 1, reportedAt, workers: rows }, new Date(nowMs - 45_000).toISOString());
  const stale = (await (await routes.read(s.tokens.owner)).json()) as { stale: boolean; workers: Array<Record<string, unknown>> };
  assert.equal(stale.stale, true);
  assert.ok(stale.workers.every((each) => !("stalled" in each) && !("inToolForMs" in each)), JSON.stringify(stale.workers));
});

test("read: noOutputForMs is the server's, from lastOutputAt shifted by the Computer's clock offset; none without lastOutputAt or from a stale snapshot", async ({ app }) => {
  const s = await seed("wk-noout", { workers: true });
  const routes = api(app.baseUrl, s.server.id, s.agent.id);
  const nowMs = Date.now();
  // The Computer's clock runs an hour ahead: its reportedAt and lastOutputAt are an hour late.
  const skew = -60 * 60_000;
  const reportedAt = new Date(nowMs - 1_000 - skew).toISOString();
  const rows = [
    row(s.agent.id, s.target, { worker: "w1", doing: "tool", tool: "Bash", lastEventAt: new Date(nowMs - 30_000 - skew).toISOString(), lastOutputAt: new Date(nowMs - 24 * 60_000 - skew).toISOString(), outputKind: "files" }),
    row(s.agent.id, s.target, { worker: "w2", doing: "idle", lastOutputAt: new Date(nowMs - 5 * 60_000 - skew).toISOString(), outputKind: "commit" }),
    // An older daemon's row, or nothing observed: no lastOutputAt, so no noOutputForMs (never "no output").
    row(s.agent.id, s.target, { worker: "w3", doing: "model", lastEventAt: new Date(nowMs - 60_000 - skew).toISOString() }),
  ];
  await workersCacheService.write(s.machine.id, { protocolVersion: 1, reportedAt, workers: rows }, new Date(nowMs - 1_000).toISOString());
  const read = (await (await routes.read(s.tokens.owner)).json()) as { workers: Array<{ worker: string; noOutputForMs?: number; inToolForMs?: number; outputKind?: string }> };
  const by = new Map(read.workers.map((each) => [each.worker, each]));
  const near = (value: number | undefined, expected: number) => value !== undefined && value >= expected - 5_000 && value < expected + 60_000;
  assert.ok(near(by.get("w1")!.noOutputForMs, 24 * 60_000), String(by.get("w1")!.noOutputForMs));
  assert.ok(near(by.get("w1")!.inToolForMs, 30_000), "the liveness fields stay");
  assert.equal(by.get("w1")!.outputKind, "files", "kept in the cache as sent");
  assert.ok(near(by.get("w2")!.noOutputForMs, 5 * 60_000), "between turns too");
  assert.equal("noOutputForMs" in by.get("w3")!, false);
  await workersCacheService.write(s.machine.id, { protocolVersion: 1, reportedAt, workers: rows }, new Date(nowMs - 45_000).toISOString());
  const stale = (await (await routes.read(s.tokens.owner)).json()) as { stale: boolean; workers: Array<Record<string, unknown>> };
  assert.equal(stale.stale, true);
  assert.ok(stale.workers.every((each) => !("noOutputForMs" in each)), JSON.stringify(stale.workers));
});

test("read: the snapshot's computer only to a viewer who may see Computers (viewMachines); a Guest never reads it", async ({ app }) => {
  const s = await seed("wk-computer", { workers: true });
  const routes = api(app.baseUrl, s.server.id, s.agent.id);
  const db = getDb();
  // The member made the agent (a creator passes the panel's gate) and is later made a Guest (no viewMachines).
  const [member] = await db.select().from(serverMembers).where(and(eq(serverMembers.serverId, s.server.id), eq(serverMembers.role, "member")));
  await db.update(agents).set({ creatorId: member!.userId }).where(eq(agents.id, s.agent.id));
  const nowMs = Date.now();
  const snapshotOf = (extra: Record<string, unknown>) => ({ protocolVersion: 1, reportedAt: new Date(nowMs - 1_000).toISOString(), workers: [row(s.agent.id, s.target)], ...extra });
  await workersCacheService.write(s.machine.id, snapshotOf({ computer: { cores: 4, load1: 7.8 } }), new Date(nowMs - 1_000).toISOString());
  const owner = (await (await routes.read(s.tokens.owner)).json()) as { computer?: unknown };
  assert.deepEqual(owner.computer, { cores: 4, load1: 7.8 });
  const asMember = (await (await routes.read(s.tokens.member)).json()) as { status: string; computer?: unknown };
  assert.deepEqual([asMember.status, asMember.computer], ["known", { cores: 4, load1: 7.8 }], "a member sees the server's Computers");
  // A Guest (no viewMachines) is refused the panel before the read; nothing of the Computer goes either way.
  await db.update(serverMembers).set({ role: "guest", guestChannelId: s.channelId }).where(and(eq(serverMembers.serverId, s.server.id), eq(serverMembers.userId, member!.userId)));
  const guest = await routes.read(s.tokens.member);
  assert.notEqual(guest.status, 200);
  assert.equal((await guest.text()).includes("load1"), false);
  // An older daemon (or server) sent none: absent for everyone.
  await workersCacheService.write(s.machine.id, snapshotOf({}), new Date(nowMs - 1_000).toISOString());
  assert.equal("computer" in ((await (await routes.read(s.tokens.owner)).json()) as object), false);
});

// Step 3b: GET /api/conversations/worker-state (docs/contracts/worker-events.md).
test("conversation worker state: worker_v1 off is 404; a conversation the viewer does not read is 404; otherwise the last state pushed, or none", async ({ app }) => {
  const off = await seed("wk-coff", { workers: false });
  const read = (s: Awaited<ReturnType<typeof seed>>, token: string, query: string) => fetch(`${app.baseUrl}/api/conversations/worker-state?${query}`, { headers: { Authorization: `Bearer ${token}`, "X-Server-Id": s.server.id } });
  assert.equal((await read(off, off.tokens.owner, `channelId=${off.channelId}&parentMessageId=${off.parentId}`)).status, 404);
  const s = await seed("wk-conv", { workers: true });
  const query = `channelId=${s.channelId}&parentMessageId=${s.parentId}`;
  assert.deepEqual(await (await read(s, s.tokens.owner, query)).json(), { states: [] });
  // Two agents of the channel, each with a Worker there: one state each, neither replacing the other.
  const [second] = await getDb().insert(agents).values({
    serverId: s.server.id, name: `bot${randomUUID().slice(0, 6)}`, status: "inactive", runtime: "claude", model: "sonnet",
    executionMode: "byoc", machineId: s.machine.id, creatorType: "user", creatorId: s.owner.id,
  }).returning();
  await addAgent(s.channelId, second!.id);
  const state = { channelId: s.channelId, parentMessageId: s.parentId, agentId: s.agent.id, worker: "w1", state: "waiting" as const, sinceAt: new Date().toISOString(), waitingSinceAt: new Date().toISOString(), doing: "model" as const };
  const theirs = { ...state, agentId: second!.id, worker: "w2", state: "handling" as const };
  await workersCacheService.writeConversationState(`${s.channelId}:${s.parentId}::${s.agent.id}`, state, 45);
  await workersCacheService.writeConversationState(`${s.channelId}:${s.parentId}::${second!.id}`, theirs, 45);
  const known = await read(s, s.tokens.owner, query);
  assert.equal(known.headers.get("cache-control"), "private, no-store");
  const body = (await known.json()) as { states: Array<{ agentId: string }> };
  assert.deepEqual(body.states.sort((a, b) => a.agentId.localeCompare(b.agentId)), [state, theirs].sort((a, b) => a.agentId.localeCompare(b.agentId)));
  // A `none` kept for one of them reads as nothing for it.
  await workersCacheService.writeConversationState(`${s.channelId}:${s.parentId}::${second!.id}`, { ...theirs, state: "none" }, 45);
  assert.deepEqual(((await (await read(s, s.tokens.owner, query)).json()) as { states: Array<{ agentId: string }> }).states.map((each) => each.agentId), [s.agent.id]);
  // A private channel the viewer is not in: the same 404 as no such conversation, even with a state kept for it.
  const secret = await createChannel(s.server.id, `wk-secret-${randomUUID().slice(0, 6)}`, undefined, "private");
  await workersCacheService.writeConversationState(`${secret.id}:::${s.agent.id}`, { ...state, channelId: secret.id }, 45);
  const hidden = await read(s, s.tokens.owner, `channelId=${secret.id}`);
  assert.deepEqual([hidden.status, ((await hidden.json()) as { code?: string }).code], [404, "conversation_not_found"]);
  assert.equal((await read(s, s.tokens.owner, `channelId=${s.channelId}&parentMessageId=${s.parentId}&taskId=${s.parentId}`)).status, 400);
  assert.equal((await read(s, s.tokens.owner, "channelId=nope")).status, 400);
});

test("read: a row names the sender of the oldest message its Worker holds unanswered (its launch's), when the daemon named one", async ({ app }) => {
  const s = await seed("wk-from", { workers: true });
  const routes = api(app.baseUrl, s.server.id, s.agent.id);
  const launchId = "worker-w1-5f0c1d2e-0000-4000-8000-0000000000aa";
  const otherLaunch = "worker-w2-5f0c1d2e-0000-4000-8000-0000000000bb";
  const sinceAt = (msAgo: number) => new Date(Date.now() - msAgo).toISOString();
  const waiting = [
    { agentId: s.agent.id, object: s.target, messageId: "m-2", sinceAt: sinceAt(60_000), holder: "w1", launchId, from: "bob" },
    { agentId: s.agent.id, object: s.target, messageId: "m-1", sinceAt: sinceAt(120_000), holder: "w1", launchId, from: "alice" },
    { agentId: s.agent.id, object: s.target, messageId: "m-3", sinceAt: sinceAt(300_000), holder: "w2", launchId: otherLaunch, from: "carol" },
  ];
  await workersCacheService.write(s.machine.id, { protocolVersion: 1, reportedAt: new Date().toISOString(), workers: [row(s.agent.id, s.target, { launchId })], waiting }, new Date().toISOString());
  const read = (await (await routes.read(s.tokens.owner)).json()) as { workers: Array<{ waitingFrom?: string }> };
  assert.equal(read.workers[0]!.waitingFrom, "alice", "the oldest of its own launch");
  // An older daemon names no sender: nothing.
  await workersCacheService.write(s.machine.id, { protocolVersion: 1, reportedAt: new Date().toISOString(), workers: [row(s.agent.id, s.target, { launchId })], waiting: waiting.map(({ from: _from, ...rest }) => rest) }, new Date().toISOString());
  const older = (await (await routes.read(s.tokens.owner)).json()) as { workers: Array<Record<string, unknown>> };
  assert.equal("waitingFrom" in older.workers[0]!, false);
});
