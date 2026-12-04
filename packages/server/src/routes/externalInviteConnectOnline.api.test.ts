import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { vi } from "vitest";
import { getDb } from "../db/index";
import {
  channelConversionFences,
  channelConversionJobs,
  channelExternalInvites,
  channelHumans,
  channels,
  featureFlagRules,
  featureFlags,
  jointChannelServers,
  messages,
  serverMembers,
  servers,
} from "../db/schema";
import { addHuman, createChannel, getOrCreateThread } from "../services/channelService";
import {
  ONLINE_MOVE_FAILED_ERROR_CODE,
  ONLINE_MOVE_MAX_BUSY,
  ONLINE_MOVE_MAX_FAILURES,
  runOnlineMoveJob,
  setConversionScopeLimitsForTest,
  setOnlineMoveFailureForTest,
} from "../services/channelConversionService";
import { setBeforeOnlineMoveBatchCommitForTest } from "../services/channelConversionOnlineMover";
import { setOnlineMoveStepObserverForTest } from "../services/channelConversionPreparation";
import { runChannelConversionWorkerPass } from "../services/channelConversionWorker";
import { setExternalConnectWorkerProductEventSink } from "../services/externalConnectProductEvents";
import * as featureFlagService from "../services/featureFlagService";
import {
  CHANNEL_CONVERSION_ONLINE_MOVE_FEATURE_FLAG_KEY,
  EXTERNAL_CONNECT_ONLINE_MOVE_FEATURE_FLAG_KEY,
} from "../services/featureFlagService";
import { createMessage } from "../services/messageService";
import type { ProductEventRow, ProductEventSink } from "../services/productEventScopeDbWriter";
import { createServer } from "../services/serverService";
import { createApiTest } from "../test/integration/apiTest";
import { captureEmails, login, seedUser, sha256 } from "../test/externalInviteFixture";

// An external invite's connection of a private channel on the online move
// (external_connect_online_move_v1 with channel_conversion_online_move_v1, on
// the host): through the real routes and the real worker. Either flag off, or
// a failed read: today's fenced conversion. The online move's failure bound
// (ONLINE_MOVE_MAX_FAILURES) and how the reservation it carries settles.
const test = createApiTest({ humanActivityMuteFlagDefaultEnabled: true });

const DAY_MS = 24 * 60 * 60 * 1000;

type Person = Awaited<ReturnType<typeof seedUser>> & { token: string };

async function person(baseUrl: string, label: string): Promise<Person> {
  const user = await seedUser(`${label}-${randomBytes(4).toString("hex")}`);
  return { ...user, token: await login(baseUrl, user.email) };
}

/** Allow rules for the host server: the online move's flag, the connect's, or both. */
async function enableFlags(serverId: string, which: { onlineMove: boolean; externalConnect: boolean }) {
  for (const [key, on] of [[CHANNEL_CONVERSION_ONLINE_MOVE_FEATURE_FLAG_KEY, which.onlineMove], [EXTERNAL_CONNECT_ONLINE_MOVE_FEATURE_FLAG_KEY, which.externalConnect]] as const) {
    if (!on) continue;
    await getDb().insert(featureFlags).values({ key, enabled: true, defaultEnabled: false, randomizationUnit: "server", salt: key }).onConflictDoNothing();
    await getDb().insert(featureFlagRules).values({ flagKey: key, stage: "server", decision: "allow", values: [serverId] });
  }
}

/** A pro host with its owner (the inviter) and an admin, both in a private room holding `history` messages. */
async function seedHost(baseUrl: string, options: { history?: number } = {}) {
  const tag = randomBytes(4).toString("hex");
  const owner = await person(baseUrl, "cxo-host-owner");
  const admin = await person(baseUrl, "cxo-host-admin");
  const server = await createServer("Online Host", `cxo-host-${tag}`, owner.id);
  await getDb().update(servers).set({ plan: "pro" }).where(eq(servers.id, server.id));
  await getDb().insert(serverMembers).values({ serverId: server.id, userId: admin.id, role: "admin" });
  const room = await createChannel(server.id, `cxo-room-${tag}`, undefined, "private", { type: "user", id: owner.id });
  await addHuman(room.id, admin.id);
  for (let i = 0; i < (options.history ?? 3); i += 1) await createMessage(room.id, "user", owner.id, `before the move ${i}`);
  return { owner, admin, server, room };
}

type Host = Awaited<ReturnType<typeof seedHost>>;

async function seedTarget(owner: Person) {
  const server = await createServer("Target", `cxo-target-${randomBytes(4).toString("hex")}`, owner.id);
  await getDb().update(servers).set({ plan: "pro" }).where(eq(servers.id, server.id));
  return server;
}

async function seedInvite(host: Host, email: string) {
  const token = randomBytes(32).toString("hex");
  const [row] = await getDb().insert(channelExternalInvites).values({
    channelId: host.room.id,
    hostServerId: host.server.id,
    email,
    tokenHash: sha256(token),
    invitedByUserId: host.owner.id,
    expiresAt: new Date(Date.now() + 14 * DAY_MS),
  }).returning({ id: channelExternalInvites.id });
  return { id: row!.id, token };
}

function call(baseUrl: string, as: Person, method: string, path: string, body?: unknown, serverId?: string) {
  return fetch(`${baseUrl}/api/${path}`, {
    method,
    headers: { Authorization: `Bearer ${as.token}`, "Content-Type": "application/json", ...(serverId ? { "X-Server-Id": serverId } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

const connect = (baseUrl: string, as: Person, token: string, serverId: string) => call(baseUrl, as, "POST", `external-invites/${token}/connect`, { serverId });

async function expectStatus(response: Response, status: number, code?: string) {
  const body = await response.json() as Record<string, unknown>;
  assert.equal(response.status, status, JSON.stringify(body));
  if (code) assert.equal(body.code, code);
  return body;
}

async function inviteRow(id: string) {
  const [row] = await getDb().select().from(channelExternalInvites).where(eq(channelExternalInvites.id, id));
  return row!;
}

async function jobRow(id: string) {
  const [row] = await getDb().select().from(channelConversionJobs).where(eq(channelConversionJobs.id, id));
  return row!;
}

async function jobOf(inviteId: string) {
  const invite = await inviteRow(inviteId);
  assert.ok(invite.connectConversionJobId, "the reservation names its conversion job");
  return jobRow(invite.connectConversionJobId);
}

const progressOf = (job: { progress: unknown }) => job.progress as Record<string, unknown>;

async function activeFence(jobId: string) {
  const [row] = await getDb().select().from(channelConversionFences)
    .where(and(eq(channelConversionFences.jobId, jobId), eq(channelConversionFences.status, "active")));
  return row ?? null;
}

async function channelType(id: string) {
  const [row] = await getDb().select({ type: channels.type }).from(channels).where(eq(channels.id, id));
  return row?.type;
}

/** The connected server's active projection of the host channel's joint, if any. */
async function projectionOn(hostChannelId: string, serverId: string) {
  const [host] = await getDb().select({ jointChannelId: jointChannelServers.jointChannelId }).from(jointChannelServers)
    .where(eq(jointChannelServers.localChannelId, hostChannelId));
  if (!host) return null;
  const [row] = await getDb().select().from(jointChannelServers)
    .where(and(eq(jointChannelServers.jointChannelId, host.jointChannelId), eq(jointChannelServers.serverId, serverId), eq(jointChannelServers.status, "active")));
  return row ?? null;
}

async function isChannelMember(channelId: string, userId: string) {
  return (await getDb().select().from(channelHumans).where(and(eq(channelHumans.channelId, channelId), eq(channelHumans.userId, userId)))).length > 0;
}

async function hostList(baseUrl: string, host: Host) {
  const listed = await (await call(baseUrl, host.owner, "GET", `channels/${host.room.id}/external-invites`, undefined, host.server.id)).json() as {
    invites: Array<{ id: string; connecting: boolean; connectPhase: string | null; revocable: boolean; status: string }>;
  };
  return listed.invites;
}

/** The worker's external_channel_connect_finished rows while `work` runs (result, refusal code). */
async function connectFinished(work: () => Promise<void>) {
  const rows: ProductEventRow[] = [];
  const sink: ProductEventSink = { enqueue: (batch) => { rows.push(...batch); }, flush: async () => {} };
  setExternalConnectWorkerProductEventSink(sink);
  try {
    await work();
    await new Promise((resolve) => setTimeout(resolve, 50));
  } finally {
    setExternalConnectWorkerProductEventSink(null);
  }
  return rows.filter((row) => row.event === "external_channel_connect_finished").map((row) => row.properties as Record<string, unknown>);
}

async function driveWorker(inviteId: string, passes = 40) {
  for (let pass = 0; pass < passes && ["connecting", "self_connecting"].includes((await inviteRow(inviteId)).status); pass += 1) {
    await getDb().update(channelExternalInvites).set({ connectNextAttemptAt: null }).where(eq(channelExternalInvites.id, inviteId));
    await runChannelConversionWorkerPass();
  }
}

async function messagesIn(channelId: string) {
  return (await getDb().select({ content: messages.content }).from(messages).where(eq(messages.channelId, channelId))).map((row) => row.content).sort();
}

/** One batch of the invite's online move, as its durable task's lane runs it after the connect request. */
async function laneBatch(inviteId: string) {
  await runOnlineMoveJob((await jobOf(inviteId)).id, { maxBatches: 1 });
}

/** A connect on the online move, reserved through the route. */
async function reserveOnline(baseUrl: string, host: Host) {
  const invitee = await person(baseUrl, "cxo-invitee");
  const target = await seedTarget(invitee);
  const invite = await seedInvite(host, invitee.email);
  await expectStatus(await connect(baseUrl, invitee, invite.token, target.id), 202);
  assert.equal((await jobOf(invite.id)).phase, "online_prepare_threads", "no batch in the connect request");
  // The job's lane (woken after the reservation) runs the first batch.
  await laneBatch(invite.id);
  const job = await jobOf(invite.id);
  assert.equal(job.status, "running");
  assert.ok(["online_move", "online_moved"].includes(job.phase), job.phase);
  return { invitee, target, invite, job };
}

test("both flags on for the host: the connect rides the online move (no fence, the channel takes writes), shows connecting until the switch, then the worker connects the server", async ({ app }) => {
  const host = await seedHost(app.baseUrl);
  await enableFlags(host.server.id, { onlineMove: true, externalConnect: true });
  const invitee = await person(app.baseUrl, "cxo-a");
  const target = await seedTarget(invitee);
  const invite = await seedInvite(host, invitee.email);

  assert.deepEqual(await expectStatus(await connect(app.baseUrl, invitee, invite.token, target.id), 202), { state: "connecting" });
  // The connect request runs no batch of the move (a first batch there held
  // its answer up by seconds at a few hundred threads): the job's lane does.
  const answered = await jobOf(invite.id);
  assert.deepEqual({ status: answered.status, phase: answered.phase }, { status: "running", phase: "online_prepare_threads" });
  assert.equal(progressOf(answered).threadsPreparedAt, undefined, "no batch ran in the request");
  await laneBatch(invite.id);
  const job = await jobOf(invite.id);
  // The lane's first batch after the reservation committed: still moving.
  assert.deepEqual({ status: job.status, phase: job.phase, generation: job.externalConnectGeneration !== null }, { status: "running", phase: "online_move", generation: true });
  // That first batch is online_prepare_threads' (the room has no thread: it found none to pair and set online_move).
  assert.ok(progressOf(job).threadsPreparedAt, "the first batch ran after the commit");
  assert.equal(await activeFence(job.id), null, "an online move holds no fence");
  const reserved = await inviteRow(invite.id);
  assert.deepEqual({ status: reserved.status, phase: reserved.connectPhase, generation: reserved.connectGeneration }, { status: "connecting", phase: "conversion", generation: job.externalConnectGeneration });

  // A host member posts during the move.
  const posted = await call(app.baseUrl, host.admin, "POST", "messages", { channelId: host.room.id, content: "during the move" }, host.server.id);
  assert.equal(posted.status, 200, await posted.clone().text());

  // The invitee sees it connecting (phase conversion), not connected; the host cannot withdraw it.
  const pageBody = await expectStatus(await call(app.baseUrl, invitee, "GET", `external-invites/${invite.token}`), 200) as { status: string; connectPhase?: string; servers?: Array<{ serverId: string; state: string }> };
  assert.deepEqual({ status: pageBody.status, connectPhase: pageBody.connectPhase, servers: pageBody.servers }, {
    status: "connecting", connectPhase: "conversion", servers: [{ serverId: target.id, serverName: "Target", state: "connecting" }],
  });
  const listed = (await hostList(app.baseUrl, host)).find((row) => row.id === invite.id);
  assert.deepEqual({ connecting: listed?.connecting, connectPhase: listed?.connectPhase, revocable: listed?.revocable }, { connecting: true, connectPhase: "conversion", revocable: false });
  assert.equal(await projectionOn(host.room.id, target.id), null);
  assert.equal(await channelType(host.room.id), "private");

  await driveWorker(invite.id);
  const row = await inviteRow(invite.id);
  assert.deepEqual({ status: row.status, outcome: row.outcome, acceptedServerId: row.acceptedServerId }, { status: "accepted", outcome: "server", acceptedServerId: target.id });
  assert.equal(await channelType(host.room.id), "joint");
  const projection = await projectionOn(host.room.id, target.id);
  assert.equal(projection?.status, "active");
  assert.equal(await isChannelMember(projection!.localChannelId, invitee.id), true, "the joiner is a member of the joint");
  assert.equal((await jobRow(job.id)).status, "done");
  const pageAfter = await expectStatus(await call(app.baseUrl, invitee, "GET", `external-invites/${invite.token}`), 200) as { servers?: Array<{ serverId: string; state: string }> };
  assert.deepEqual(pageAfter.servers?.map((server) => [server.serverId, server.state]), [[target.id, "connected"]]);
});

for (const flags of [
  { label: "only channel_conversion_online_move_v1 on", onlineMove: true, externalConnect: false, readFails: false },
  { label: "only external_connect_online_move_v1 on", onlineMove: false, externalConnect: true, readFails: false },
  { label: "both on, the connect flag's read failing", onlineMove: true, externalConnect: true, readFails: true },
] as const) {
  test(`${flags.label}: the connect rides today's fenced conversion`, async ({ app }) => {
    const host = await seedHost(app.baseUrl);
    await enableFlags(host.server.id, flags);
    const real = featureFlagService.evaluateFeatureFlag;
    const spy = flags.readFails
      ? vi.spyOn(featureFlagService, "evaluateFeatureFlag").mockImplementation(async (input, ...rest) => {
        if (input.key === EXTERNAL_CONNECT_ONLINE_MOVE_FEATURE_FLAG_KEY) throw new Error("flag store unavailable");
        return real(input, ...rest);
      })
      : null;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const invitee = await person(app.baseUrl, "cxo-fenced");
      const target = await seedTarget(invitee);
      const invite = await seedInvite(host, invitee.email);
      await expectStatus(await connect(app.baseUrl, invitee, invite.token, target.id), 202);
      const job = await jobOf(invite.id);
      assert.deepEqual({ status: job.status, phase: job.phase, state: job.state }, { status: "pending", phase: "prepare", state: "fenced" });
      assert.ok(await activeFence(job.id), "fenced: the source's fence row");
      const refused = await call(app.baseUrl, host.admin, "POST", "messages", { channelId: host.room.id, content: "fenced" }, host.server.id);
      assert.equal(refused.status, 409, "the fence refuses writers");
      if (spy) assert.ok(spy.mock.calls.some(([input]) => input.key === EXTERNAL_CONNECT_ONLINE_MOVE_FEATURE_FLAG_KEY), "the connect flag was read");
      spy?.mockRestore();
      await driveWorker(invite.id);
      assert.equal((await inviteRow(invite.id)).status, "accepted");
      assert.equal(await channelType(host.room.id), "joint");
      assert.equal((await projectionOn(host.room.id, target.id))?.status, "active");
    } finally {
      spy?.mockRestore();
      warn.mockRestore();
    }
  });
}

test("cancel during the online move (the admin's cancel route): the move runs back, the invite rests pending, the invitee is emailed it failed, outcome other", async ({ app }) => {
  const host = await seedHost(app.baseUrl);
  await enableFlags(host.server.id, { onlineMove: true, externalConnect: true });
  const { invitee, target, invite, job } = await reserveOnline(app.baseUrl, host);

  const canceled = await expectStatus(await call(app.baseUrl, host.owner, "POST", `channels/conversion-jobs/${job.id}/cancel`, {}, host.server.id), 200) as { conversionJob: { status: string } };
  assert.ok(["running", "canceled"].includes(canceled.conversionJob.status));
  const mail = captureEmails();
  let events: Array<Record<string, unknown>> = [];
  try {
    events = await connectFinished(() => driveWorker(invite.id));
  } finally {
    mail.stop();
  }
  assert.equal((await jobRow(job.id)).status, "canceled");
  const row = await inviteRow(invite.id);
  assert.deepEqual({ status: row.status, phase: row.connectPhase, job: row.connectConversionJobId }, { status: "pending", phase: null, job: null });
  assert.equal(await channelType(host.room.id), "private");
  assert.deepEqual(await messagesIn(host.room.id), ["before the move 0", "before the move 1", "before the move 2"], "the history is back in the channel");
  assert.equal(await projectionOn(host.room.id, target.id), null);
  const sent = mail.deliveries.filter((delivery) => delivery.to === invitee.email);
  assert.equal(sent.length, 1);
  assert.match(sent[0]!.subject, /couldn't be connected/);
  assert.deepEqual(events.map((event) => [event.result, event.refusal_code]), [["refused", "other"]]);
  assert.equal((await hostList(app.baseUrl, host)).find((entry) => entry.id === invite.id)?.revocable, true);
});

test(`the online move's failure bound: ${ONLINE_MOVE_MAX_FAILURES} errors in a row (a busy batch not counted, a batch that commits resetting it) run the move back; the job ends failed and restored, the invite settles revocable, the invitee is emailed; a later connect retries it fenced and size-limited`, async ({ app }) => {
  const host = await seedHost(app.baseUrl);
  await enableFlags(host.server.id, { onlineMove: true, externalConnect: true });
  const busy = Object.assign(new Error("canceling statement due to lock timeout"), { code: "55P03" });
  const failing = (steps: readonly string[]) => setOnlineMoveFailureForTest((step) => steps.includes(step) ? new Error("injected online move failure") : null);
  const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
  // Every batch gives up a lock wait (busy) from the start: the batch after the reservation moved nothing.
  setBeforeOnlineMoveBatchCommitForTest(async () => { throw busy; });
  try {
    const { invitee, target, invite, job } = await reserveOnline(app.baseUrl, host);
    assert.equal(job.phase, "online_move");
    assert.equal(progressOf(job).onlineMoveFailures, undefined, "a busy batch is not a failure");

    failing(["forward"]);
    for (let i = 0; i < ONLINE_MOVE_MAX_FAILURES - 1; i += 1) await runOnlineMoveJob(job.id);
    assert.deepEqual({ phase: (await jobRow(job.id)).phase, failures: progressOf(await jobRow(job.id)).onlineMoveFailures }, { phase: "online_move", failures: ONLINE_MOVE_MAX_FAILURES - 1 });
    // Busy batches in between: not counted, nothing reset.
    setOnlineMoveFailureForTest(null);
    for (let i = 0; i < 3; i += 1) await runOnlineMoveJob(job.id, { maxBatches: 1 });
    assert.deepEqual({ status: (await jobRow(job.id)).status, failures: progressOf(await jobRow(job.id)).onlineMoveFailures }, { status: "running", failures: ONLINE_MOVE_MAX_FAILURES - 1 });
    // A batch that commits resets the count.
    setBeforeOnlineMoveBatchCommitForTest(null);
    await runOnlineMoveJob(job.id, { maxBatches: 1 });
    const moved = await jobRow(job.id);
    assert.equal(progressOf(moved).onlineMoveFailures, 0);
    assert.ok((progressOf(moved).onlineMover as { moved: number }).moved > 0, "the history moved forward");

    // Then failing again, forward and at the switch: the bound runs it back.
    failing(["forward", "switch"]);
    for (let i = 0; i < ONLINE_MOVE_MAX_FAILURES; i += 1) await runOnlineMoveJob(job.id);
    const turned = await jobRow(job.id);
    assert.deepEqual({ status: turned.status, phase: turned.phase, failures: progressOf(turned).onlineMoveFailures, failedAt: typeof progressOf(turned).onlineMoveFailedAt },
      { status: "running", phase: "online_cancel", failures: 0, failedAt: "string" });
    assert.equal((await inviteRow(invite.id)).connectPhase, "conversion", "still connecting while it runs back");
    setOnlineMoveFailureForTest(null);

    const mail = captureEmails();
    let events: Array<Record<string, unknown>> = [];
    try {
      events = await connectFinished(() => driveWorker(invite.id));
    } finally {
      mail.stop();
    }
    const failed = await jobRow(job.id);
    assert.deepEqual({
      status: failed.status, phase: failed.phase, rollbackState: progressOf(failed).rollbackState, errorCode: progressOf(failed).errorCode, canonical: failed.canonicalChannelId,
    }, { status: "failed", phase: "prepare", rollbackState: "restored", errorCode: ONLINE_MOVE_FAILED_ERROR_CODE, canonical: null }, "failed and restored, not canceled");
    assert.match(failed.error ?? "", /original channel has been restored/);
    assert.equal(await channelType(host.room.id), "private");
    assert.deepEqual(await messagesIn(host.room.id), ["before the move 0", "before the move 1", "before the move 2"], "the history is back in the channel");
    const view = await expectStatus(await call(app.baseUrl, host.owner, "GET", `channels/conversion-jobs/${job.id}`, undefined, host.server.id), 200) as { conversionJob: { status: string; error: string | null; blocksSending: boolean; progress: Record<string, unknown> } };
    assert.deepEqual({ status: view.conversionJob.status, blocksSending: view.conversionJob.blocksSending, errorCode: view.conversionJob.progress.errorCode },
      { status: "failed", blocksSending: false, errorCode: ONLINE_MOVE_FAILED_ERROR_CODE });
    assert.match(view.conversionJob.error ?? "", /restored/);
    const row = await inviteRow(invite.id);
    assert.deepEqual({ status: row.status, phase: row.connectPhase, job: row.connectConversionJobId }, { status: "pending", phase: null, job: null });
    assert.equal((await hostList(app.baseUrl, host)).find((entry) => entry.id === invite.id)?.revocable, true);
    assert.equal(mail.deliveries.filter((delivery) => delivery.to === invitee.email && /couldn't be connected/.test(delivery.subject)).length, 1);
    assert.deepEqual(events.map((event) => event.result), ["error"]);

    // Connecting again, flags still on: the restored job's retry, which is
    // fenced and size-limited (over the limit: 409, nothing reserved).
    setConversionScopeLimitsForTest({ subconversations: 100, messages: 1 });
    try {
      await expectStatus(await connect(app.baseUrl, invitee, invite.token, target.id), 409, "channel_conversion_too_large");
    } finally {
      setConversionScopeLimitsForTest(null);
    }
    assert.equal((await inviteRow(invite.id)).status, "pending");
    assert.equal((await jobRow(job.id)).status, "failed");
    await expectStatus(await connect(app.baseUrl, invitee, invite.token, target.id), 202);
    const retried = await jobRow(job.id);
    assert.equal((await inviteRow(invite.id)).connectConversionJobId, job.id, "the same job, retried");
    assert.deepEqual({ status: retried.status, phase: retried.phase, state: retried.state }, { status: "pending", phase: "prepare", state: "fenced" });
    assert.ok(await activeFence(job.id), "fenced");
    await driveWorker(invite.id);
    assert.equal((await inviteRow(invite.id)).status, "accepted");
    assert.equal((await projectionOn(host.room.id, target.id))?.status, "active");
  } finally {
    setOnlineMoveFailureForTest(null);
    setBeforeOnlineMoveBatchCommitForTest(null);
    quiet.mockRestore();
  }
});

test(`the online move's busy bound (Cody, #wg-rbac:#100 cacec885): a move that only ever answers busy is bounded too; ${ONLINE_MOVE_MAX_BUSY} busy steps in a row forward run it back, ${ONLINE_MOVE_MAX_BUSY} more running back fail it with the channel not restored, and the host may then withdraw the invite`, async ({ app }) => {
  // More history than one batch moves (ONLINE_MOVE_BATCH_INITIAL_ROWS), within the size limit.
  const host = await seedHost(app.baseUrl, { history: 80 });
  await enableFlags(host.server.id, { onlineMove: true, externalConnect: true });
  const busy = Object.assign(new Error("canceling statement due to lock timeout"), { code: "55P03" });
  const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const { invite, job } = await reserveOnline(app.baseUrl, host);
    // Some history moves first (so the run back has rows to move); that commit resets the counts.
    const movedSoFar = async () => (progressOf(await jobRow(job.id)).onlineMover as { moved?: number } | undefined)?.moved ?? 0;
    if (await movedSoFar() === 0) await runOnlineMoveJob(job.id, { maxBatches: 1 });
    assert.ok(await movedSoFar() > 0, "some history moved");
    assert.ok(!progressOf(await jobRow(job.id)).onlineMoveBusy, "a committed batch leaves no busy count");

    // From now on every batch gives up a lock wait.
    setBeforeOnlineMoveBatchCommitForTest(async () => { throw busy; });
    for (let i = 0; i < ONLINE_MOVE_MAX_BUSY - 1; i += 1) await runOnlineMoveJob(job.id);
    assert.deepEqual({ phase: (await jobRow(job.id)).phase, busy: progressOf(await jobRow(job.id)).onlineMoveBusy, failures: progressOf(await jobRow(job.id)).onlineMoveFailures },
      { phase: "online_move", busy: ONLINE_MOVE_MAX_BUSY - 1, failures: undefined }, "busy is counted apart from errors");
    assert.equal((await hostList(app.baseUrl, host)).find((entry) => entry.id === invite.id)?.revocable, false, "not revocable while the move runs");
    await runOnlineMoveJob(job.id);
    const turned = await jobRow(job.id);
    assert.deepEqual({ status: turned.status, phase: turned.phase, busy: progressOf(turned).onlineMoveBusy, failedAt: typeof progressOf(turned).onlineMoveFailedAt },
      { status: "running", phase: "online_cancel", busy: 0, failedAt: "string" }, "the busy bound runs the move back");

    // Running back is just as busy: the bound fails it, the channel not restored.
    for (let i = 0; i < ONLINE_MOVE_MAX_BUSY && (await jobRow(job.id)).status === "running"; i += 1) await runOnlineMoveJob(job.id);
    const failed = await jobRow(job.id);
    assert.deepEqual({ status: failed.status, phase: failed.phase, sourceLock: progressOf(failed).sourceLock, errorCode: progressOf(failed).errorCode, errorClass: progressOf(failed).errorClass },
      { status: "failed", phase: "online_cancel", sourceLock: "retained", errorCode: ONLINE_MOVE_FAILED_ERROR_CODE, errorClass: "busy" });
    // The reservation is released to the host: revocable, and the revoke goes through.
    assert.equal((await hostList(app.baseUrl, host)).find((entry) => entry.id === invite.id)?.revocable, true);
    setBeforeOnlineMoveBatchCommitForTest(null);
    const revoked = await call(app.baseUrl, host.owner, "DELETE", `channels/${host.room.id}/external-invites/${invite.id}`, undefined, host.server.id);
    assert.ok(revoked.status < 300, `revoke answered ${revoked.status}: ${await revoked.text()}`);
    assert.equal((await inviteRow(invite.id)).status, "revoked");
  } finally {
    setBeforeOnlineMoveBatchCommitForTest(null);
    quiet.mockRestore();
  }
});

test("a failed online move whose channel is not restored (writers refused): a member still reads the channel's whole history through the message route, each message once, part on each side; a non-member reads none", async ({ app }) => {
  const host = await seedHost(app.baseUrl, { history: 80 });
  await enableFlags(host.server.id, { onlineMove: true, externalConnect: true });
  const busy = Object.assign(new Error("canceling statement due to lock timeout"), { code: "55P03" });
  const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
  const contentsOf = (value: unknown, into: string[] = []): string[] => {
    if (Array.isArray(value)) for (const item of value) contentsOf(item, into);
    else if (value && typeof value === "object") {
      const record = value as Record<string, unknown>;
      if (typeof record.content === "string" && record.content.startsWith("before the move ")) into.push(record.content);
      for (const [key, nested] of Object.entries(record)) if (key !== "content") contentsOf(nested, into);
    }
    return into;
  };
  const read = async (as: Person) => {
    const response = await call(app.baseUrl, as, "GET", `messages/channel/${host.room.id}?limit=200`, undefined, host.server.id);
    const text = await response.text();
    return { status: response.status, contents: response.status === 200 ? contentsOf(JSON.parse(text)).sort() : [], text };
  };
  try {
    const { job } = await reserveOnline(app.baseUrl, host);
    const movedSoFar = async () => (progressOf(await jobRow(job.id)).onlineMover as { moved?: number } | undefined)?.moved ?? 0;
    if (await movedSoFar() === 0) await runOnlineMoveJob(job.id, { maxBatches: 1 });
    // Forward and back only busy: failed, the channel not restored, part of the history on the canonical side.
    setBeforeOnlineMoveBatchCommitForTest(async () => { throw busy; });
    for (let i = 0; i < 3 * ONLINE_MOVE_MAX_BUSY && (await jobRow(job.id)).status === "running"; i += 1) await runOnlineMoveJob(job.id);
    setBeforeOnlineMoveBatchCommitForTest(null);
    const failed = await jobRow(job.id);
    assert.deepEqual({ status: failed.status, sourceLock: progressOf(failed).sourceLock }, { status: "failed", sourceLock: "retained" });
    assert.ok(failed.canonicalChannelId, "the canonical side still exists");
    const onSource = (await messagesIn(host.room.id)).filter((content) => content.startsWith("before the move ")).length;
    const onCanonical = (await messagesIn(failed.canonicalChannelId)).filter((content) => content.startsWith("before the move ")).length;
    assert.ok(onSource > 0 && onCanonical > 0, `history split across both sides (source ${onSource}, canonical ${onCanonical})`);

    const expected = Array.from({ length: 80 }, (_, i) => `before the move ${i}`).sort();
    for (const reader of [host.owner, host.admin]) {
      const seen = await read(reader);
      assert.equal(seen.status, 200, seen.text);
      assert.deepEqual(seen.contents, expected, "every message once, from both sides");
    }
    const outsider = await person(app.baseUrl, "cxo-outsider");
    await getDb().insert(serverMembers).values({ serverId: host.server.id, userId: outsider.id, role: "member" });
    const denied = await read(outsider);
    assert.ok(denied.status === 403 || denied.status === 404, `a server member outside the private channel: ${denied.status}`);
    assert.deepEqual(denied.contents, []);
  } finally {
    setBeforeOnlineMoveBatchCommitForTest(null);
    quiet.mockRestore();
  }
});

test("the online move's failure bound when running back fails too: the job is failed with the channel not restored (writers refused), the invite stays connecting but becomes revocable; the admin's Retry resumes the run back, which then restores it and settles the invite", async ({ app }) => {
  const host = await seedHost(app.baseUrl);
  await enableFlags(host.server.id, { onlineMove: true, externalConnect: true });
  const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const { invitee, invite, job } = await reserveOnline(app.baseUrl, host);
    setOnlineMoveFailureForTest(() => new Error("injected online move failure"));
    for (let i = 0; i < 4 * ONLINE_MOVE_MAX_FAILURES && (await jobRow(job.id)).status === "running"; i += 1) await runOnlineMoveJob(job.id);
    const failed = await jobRow(job.id);
    assert.deepEqual({
      status: failed.status, phase: failed.phase, sourceLock: progressOf(failed).sourceLock, rollbackState: progressOf(failed).rollbackState, errorCode: progressOf(failed).errorCode,
    }, { status: "failed", phase: "online_cancel", sourceLock: "retained", rollbackState: undefined, errorCode: ONLINE_MOVE_FAILED_ERROR_CODE });
    const view = await expectStatus(await call(app.baseUrl, host.owner, "GET", `channels/conversion-jobs/${job.id}`, undefined, host.server.id), 200) as { conversionJob: { status: string; error: string | null; blocksSending: boolean; canCancel: boolean } };
    assert.deepEqual({ status: view.conversionJob.status, blocksSending: view.conversionJob.blocksSending, canCancel: view.conversionJob.canCancel }, { status: "failed", blocksSending: true, canCancel: true });
    assert.match(view.conversionJob.error ?? "", /restoring the original channel/);
    // The worker leaves the reservation as it is (not rolled back), but the host may withdraw it now.
    setOnlineMoveFailureForTest(null);
    const passes = await connectFinished(async () => { await runChannelConversionWorkerPass(); });
    assert.deepEqual(passes, []);
    assert.equal((await jobRow(job.id)).status, "failed", "the worker does not resume a failed move by itself");
    assert.deepEqual({ status: (await inviteRow(invite.id)).status, phase: (await inviteRow(invite.id)).connectPhase }, { status: "connecting", phase: "conversion" });
    assert.equal((await hostList(app.baseUrl, host)).find((entry) => entry.id === invite.id)?.revocable, true);

    // Retry: the run back resumes (and its first batch runs after the command); it ends restored.
    await expectStatus(await call(app.baseUrl, host.owner, "POST", `channels/conversion-jobs/${job.id}/retry`, {}, host.server.id), 202);
    const mail = captureEmails();
    try {
      await driveWorker(invite.id);
    } finally {
      mail.stop();
    }
    const restored = await jobRow(job.id);
    assert.deepEqual({ status: restored.status, rollbackState: progressOf(restored).rollbackState }, { status: "failed", rollbackState: "restored" });
    assert.equal(await channelType(host.room.id), "private");
    assert.deepEqual(await messagesIn(host.room.id), ["before the move 0", "before the move 1", "before the move 2"]);
    assert.equal((await inviteRow(invite.id)).status, "pending");
    assert.equal(mail.deliveries.filter((delivery) => delivery.to === invitee.email).length, 1);
  } finally {
    setOnlineMoveFailureForTest(null);
    quiet.mockRestore();
  }
});

// By cause (#wg-rbac:#113): a lock wait is busy (try again); a statement over
// its time is the channel's size (a retry doesn't change it).
for (const abort of [
  { label: "a lock wait given up", error: () => Object.assign(new Error("canceling statement due to lock timeout"), { code: "55P03" }), code: "channel_conversion_online_start_busy" },
  { label: "a statement over its time", error: () => Object.assign(new Error("canceling statement due to statement timeout"), { code: "57014" }), code: "channel_conversion_too_large" },
] as const) {
  test(`an online reservation whose tail (after the start's work) meets ${abort.label}: 409 ${abort.code}, nothing reserved, no job`, async ({ app }) => {
    const host = await seedHost(app.baseUrl);
    await enableFlags(host.server.id, { onlineMove: true, externalConnect: true });
    const invitee = await person(app.baseUrl, "cxo-busy");
    const target = await seedTarget(invitee);
    const invite = await seedInvite(host, invitee.email);
    const steps: string[] = [];
    setOnlineMoveStepObserverForTest((step) => {
      steps.push(step);
      if (step === "reservation_write") throw abort.error();
    });
    try {
      await expectStatus(await connect(app.baseUrl, invitee, invite.token, target.id), 409, abort.code);
    } finally {
      setOnlineMoveStepObserverForTest(null);
    }
    // Every part of the transaction ran as a step of the one budget, the start's in the middle.
    for (const step of ["reservation_users", "reservation_conversion_lock", "reservation_admission", "reservation_active_job", "prepare", "reservation_checks", "reservation_write"]) {
      assert.ok(steps.includes(step), `${step} in ${steps.join(",")}`);
    }
    const row = await inviteRow(invite.id);
    assert.deepEqual({ status: row.status, phase: row.connectPhase, job: row.connectConversionJobId, generation: row.connectGeneration }, { status: "pending", phase: null, job: null, generation: null });
    assert.deepEqual(await getDb().select().from(channelConversionJobs).where(eq(channelConversionJobs.sourceChannelId, host.room.id)), []);
    assert.equal(await channelType(host.room.id), "private");
    // Nothing held: the next connect goes through.
    await expectStatus(await connect(app.baseUrl, invitee, invite.token, target.id), 202);
  });
}

// #wg-rbac:#113 (Tenny): an online start is tried, not counted. Through the
// invite's connect route (its reservation runs the start in its
// transaction): over the online cap it is a 409, and nothing is reserved.
for (const refusal of [
  { label: "over the online cap on threads and task conversations", arm: () => setConversionScopeLimitsForTest({ subconversations: 100, messages: 150, onlineSubconversations: 0 }), message: /more than 0 threads and task conversations/ },
] as const) {
  test(`an online reservation ${refusal.label}: 409 channel_conversion_too_large, nothing reserved, no job; the next connect goes through`, async ({ app }) => {
    const host = await seedHost(app.baseUrl);
    await enableFlags(host.server.id, { onlineMove: true, externalConnect: true });
    // One thread: the online cap of 0 is over at once.
    const parent = await createMessage(host.room.id, "user", host.owner.id, "a parent");
    await getOrCreateThread(parent.id, host.owner.id, "user");
    const invitee = await person(app.baseUrl, "cxo-too-large");
    const target = await seedTarget(invitee);
    const invite = await seedInvite(host, invitee.email);
    refusal.arm();
    try {
      const body = await expectStatus(await connect(app.baseUrl, invitee, invite.token, target.id), 409, "channel_conversion_too_large");
      assert.match(String(body.error), refusal.message);
      assert.match(String(body.error), /Nothing was changed/);
    } finally {
      setConversionScopeLimitsForTest(null);
    }
    const row = await inviteRow(invite.id);
    assert.deepEqual({ status: row.status, phase: row.connectPhase, job: row.connectConversionJobId, generation: row.connectGeneration }, { status: "pending", phase: null, job: null, generation: null });
    assert.deepEqual(await getDb().select().from(channelConversionJobs).where(eq(channelConversionJobs.sourceChannelId, host.room.id)), []);
    assert.equal(await channelType(host.room.id), "private");
    await expectStatus(await connect(app.baseUrl, invitee, invite.token, target.id), 202);
    const job = await jobOf(invite.id);
    assert.equal(job.phase, "online_prepare_threads", "online: no batch ran in the request");
    assert.equal(typeof progressOf(job).onlineStartMs, "number", "the start's time is recorded on the job");
  });
}
