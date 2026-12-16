import { dbTest as test } from "../test/integration/dbTest";
import { closeTestDatabase } from "../test/integration/database";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { eq } from "drizzle-orm";
import { externalInboundEvents, slackVerifiedIngressEvents, slackVerifiedIngressReplayAudits } from "../db/schema";
import { resetStorageForTests } from "./storageService";
import { NOW, fixture } from "./slackBridgeDatabaseRuntimeAuthority.testkit";
import type { SlackVerifiedIngressPayloadCrypto } from "./slackVerifiedIngressContracts";
import { classifyQuarantinedSlackEchoes, classifySlackBroadcastEcho, readSlackEchoRecoveryExpiry, readSlackEchoRecoverySummary,
  SLACK_ECHO_RECOVERY_CUTOFF, SLACK_ECHO_RECOVERY_EXPIRY_SQL, SLACK_ECHO_RECOVERY_SUMMARY_SQL } from "./slackBroadcastEchoRecovery";
import { SLACK_INGRESS_TERMINAL_RETENTION_MS } from "./slackVerifiedIngressRetention";

afterEach(async () => {
  resetStorageForTests();
  await closeTestDatabase();
});

const ROOT_TS = "1785758340.000001";
const REPLY_TS = "1785758341.000002";

test("classifier: only the unchanged echo of a person's thread_broadcast is marked wouldRedeliver", () => {
  const reply = { type: "message", subtype: "thread_broadcast", user: "U_PERSON", text: "reply", ts: REPLY_TS, thread_ts: ROOT_TS };
  const echo = (message: Record<string, unknown>, previous: Record<string, unknown> = message) => ({ type: "event_callback",
    event: { type: "message", subtype: "message_changed", channel: "C1", ts: "1785758341.000900", message, previous_message: previous } });
  const cases: [unknown, string][] = [
    [echo(reply), "broadcast_echo_person"],
    [echo({ ...reply, bot_id: "B1" }), "broadcast_echo_bot"],
    [echo({ ...reply, user: undefined }), "broadcast_echo_no_sender"],
    [echo({ ...reply, thread_ts: undefined }), "broadcast_echo_unparseable"],
    [echo({ ...reply, text: "edited", edited: { ts: "1785758341.000900" } }, reply), "changed_message_edit"],
    [echo({ ...reply, subtype: undefined }), "metadata_change_other"],
    [echo({ ...reply, subtype: "tombstone", user: "USLACKBOT" }), "changed_message_notice"],
    [{ type: "event_callback", event: reply }, "not_message_changed"],
  ];
  for (const [envelope, branch] of cases) {
    assert.deepEqual(classifySlackBroadcastEcho(envelope), { branch, wouldRedeliver: branch === "broadcast_echo_person" }, branch);
  }
});

test("the summary queries in the runbook are the ones the script runs", () => {
  const doc = readFileSync(new URL("../../../../docs/operations/slack-bridge-production-app.md", import.meta.url), "utf8");
  for (const query of [SLACK_ECHO_RECOVERY_SUMMARY_SQL, SLACK_ECHO_RECOVERY_EXPIRY_SQL]) {
    assert.ok(doc.includes(query), "docs carry the same read-only query");
    assert.ok(query.includes("2026-12-12T10:06:57.000Z"));
    assert.ok(query.includes("interval '720 hours'"));
  }
  assert.equal(SLACK_INGRESS_TERMINAL_RETENTION_MS, 30 * 24 * 60 * 60_000, "the queries' 30 days is the retention");
});

async function harness() {
  const { enableTestSlackIngress } = await import("../test/integration/slackIngressRollout");
  const { enqueueSlackVerifiedIngress } = await import("./slackVerifiedIngressInbox");
  const { sealSlackVerifiedIngress, openSlackVerifiedIngress } = await import("./slackVerifiedIngressCrypto");
  const { processVerifiedSlackIngressOnce } = await import("./slackVerifiedIngressRuntime");
  const surface = await fixture("public");
  await enableTestSlackIngress();
  const key = Buffer.alloc(32, 17);
  const scope = { registrationId: surface.registration.id, environment: "test" as const };
  const aad = (providerEventId: string) => ({ purpose: "slack-verified-ingress" as const, version: 1 as const, ...scope,
    providerAppId: surface.registration.providerAppId, providerAuthorityId: surface.install.providerAuthorityId,
    providerConversationId: surface.binding.providerConversationId, providerEventId });
  const crypto: SlackVerifiedIngressPayloadCrypto = { async seal() { throw new Error("unused"); },
    async open(input) { return openSlackVerifiedIngress({ envelope: input.encryptedPayload, key, aad: input.aad }); } };
  let clock = new Date(NOW);
  const enqueue = async (providerEventId: string, event: Record<string, unknown>) => {
    const bytes = Buffer.from(JSON.stringify({ type: "event_callback", api_app_id: surface.registration.providerAppId,
      team_id: surface.install.providerAuthorityId, event_id: providerEventId,
      event: { channel: surface.binding.providerConversationId, ...event } }));
    return enqueueSlackVerifiedIngress({ db: surface.db, aad: aad(providerEventId), rawDigest: createHash("sha256").update(bytes).digest("hex"),
      encryptedPayload: sealSlackVerifiedIngress({ bytes, key, aad: aad(providerEventId) }), envelopeKeyId: "test-key", now: clock,
      validateEndpoint: async () => true });
  };
  // The shape check before v1.64.0 refused the echo's inner thread_broadcast.
  const beforeFix = async () => ({ kind: "unrecognized" as const, reason: "invalid_event_shape" as const });
  const tick = () => processVerifiedSlackIngressOnce({ db: surface.db, leaseOwner: "echo-recovery",
    leaseMs: 30_000, now: () => clock, scope, prepare: beforeFix, crypto });
  const reply = (text: string, ts = REPLY_TS) => ({ type: "message", subtype: "thread_broadcast",
    user: surface.projection.externalActorId, text, ts, thread_ts: ROOT_TS });
  const echo = (message: Record<string, unknown>) => ({ type: "message", subtype: "message_changed", hidden: true,
    ts: `${message.ts as string}9`, event_ts: `${message.ts as string}9`, message, previous_message: message });
  /** As before v1.64.0: three shape failures, then quarantine with the payload. */
  const quarantineBeforeFix = async (providerEventId: string, event: Record<string, unknown>) => {
    const receipt = await enqueue(providerEventId, event);
    for (let attempt = 1; attempt <= 3; attempt++) {
      assert.equal((await tick()).kind, attempt === 3 ? "quarantined" : "deferred");
      clock = new Date(clock.getTime() + 60_000);
    }
    return receipt.id;
  };
  const receipt = async (id: string) => (await surface.db.select().from(slackVerifiedIngressEvents)
    .where(eq(slackVerifiedIngressEvents.id, id)))[0]!;
  const classify = () => classifyQuarantinedSlackEchoes({ db: surface.db, crypto, ...scope, now: clock });
  return { surface, scope, crypto, quarantineBeforeFix, receipt, classify, reply, echo,
    setClock: (at: Date) => { clock = at; }, clock: () => clock };
}

test("stage 1 classifies only pre-v1.64.0 shape quarantines, delivers nothing and leaves the receipts as they were", async () => {
  const h = await harness();
  const person = await h.quarantineBeforeFix("Ev_ECHO_PERSON", h.echo(h.reply("the only copy")));
  const tombstone = await h.quarantineBeforeFix("Ev_ECHO_TOMBSTONE", h.echo({ type: "message", subtype: "tombstone", hidden: true,
    user: "USLACKBOT", text: "This message was deleted.", ts: ROOT_TS, thread_ts: ROOT_TS }));
  h.setClock(new Date(SLACK_ECHO_RECOVERY_CUTOFF.getTime() + 1_000));
  const afterCutoff = await h.quarantineBeforeFix("Ev_ECHO_AFTER", h.echo(h.reply("held after the deploy", "1785758342.000003")));
  const before = new Map(await Promise.all([person, tombstone, afterCutoff].map(async id => [id, await h.receipt(id)] as const)));
  // Within the 30-day quarantine retention the same tick also runs.
  h.setClock(new Date(NOW.getTime() + 10 * 60_000));

  // Through the worker runtime: stage 1 is on with the release.
  const { createSlackVerifiedIngressWorkerRuntime } = await import("./slackVerifiedIngressRuntime");
  const errors: unknown[] = [];
  const runtime = createSlackVerifiedIngressWorkerRuntime({ db: h.surface.db, crypto: h.crypto, scope: h.scope, leaseOwner: "stage-1",
    leaseMs: 30_000, now: h.clock, prepare: async () => { throw new Error("stage 1 prepares nothing"); }, onError: error => errors.push(error) });
  runtime.tick();
  await runtime.stop();
  assert.deepEqual(errors, []);
  for (const [id, branch] of [[person, "broadcast_echo_person"], [tombstone, "changed_message_notice"]] as const) {
    const after = await h.receipt(id);
    const was = before.get(id)!;
    assert.deepEqual({ ...after, outcomeDetail: was.outcomeDetail }, was, "state, reason, held_at, updated_at and payload unchanged");
    assert.partialDeepStrictEqual(after.outcomeDetail, { subtype: "message_changed",
      recovery: { schema: "slack-echo-recovery.v1", branch, wouldRedeliver: branch === "broadcast_echo_person" } });
  }
  assert.deepEqual(await h.receipt(afterCutoff), before.get(afterCutoff), "held after the v1.64.0 deploy: not a candidate");
  assert.deepEqual(await h.classify(), { selected: 0, classified: 0, unavailable: [] }, "idempotent: nothing left to classify");
  assert.equal((await h.surface.db.select().from(slackVerifiedIngressReplayAudits)).length, 0, "nothing requeued");
  assert.equal((await h.surface.db.select().from(externalInboundEvents)).length, 0, "nothing delivered");

  const summary = await readSlackEchoRecoverySummary(h.surface.db);
  assert.deepEqual(summary.map(row => [row.branch, row.receipts, row.servers, row.channels]), [
    ["broadcast_echo_person", 1, 1, 1], ["changed_message_notice", 1, 1, 1], ["all", 2, 1, 1]]);
  assert.ok(summary[2]!.earliestHeldAt! < SLACK_ECHO_RECOVERY_CUTOFF.toISOString());
  assert.equal(new Date(summary[0]!.earliestExpiresAt!).getTime(),
    new Date(summary[0]!.earliestHeldAt!).getTime() + SLACK_INGRESS_TERMINAL_RETENTION_MS);
  const expiresOn = new Date(new Date(summary[0]!.earliestHeldAt!).getTime() + SLACK_INGRESS_TERMINAL_RETENTION_MS).toISOString().slice(0, 10);
  assert.deepEqual(await readSlackEchoRecoveryExpiry(h.surface.db), [{ expiresOn, wouldRedeliver: 1, unclassified: 0 }],
    "per day: only receipts a redelivery could need (the tombstone is not one)");
});

test("stage 1 keeps a receipt's earlier attachments record when it adds the recovery detail", async () => {
  const h = await harness();
  const id = await h.quarantineBeforeFix("Ev_ECHO_FILES", h.echo(h.reply("with files")));
  // Written by the inbound worker (#92) before the receipt ended in quarantine; no discard detail yet.
  const attachments = { schema: "slack-ingress-attachments.v1" as const, inboundEventId: "inbound-1",
    prepare: { failures: 3, firstFailedAt: NOW.toISOString(), lastReason: "network" },
    unavailable: [{ providerFileId: "F0001", reason: "file_not_found", attempts: 1 }] };
  const { writeSlackFixture } = await import("../test/integration/slackIngressRollout");
  await writeSlackFixture(() => h.surface.db.update(slackVerifiedIngressEvents).set({ outcomeDetail: { attachments } })
    .where(eq(slackVerifiedIngressEvents.id, id)));
  assert.deepEqual(await h.classify(), { selected: 1, classified: 1, unavailable: [] });
  assert.partialDeepStrictEqual((await h.receipt(id)).outcomeDetail, { schema: "slack-ingress-outcome.v1", subtype: "message_changed",
    attachments, recovery: { schema: "slack-echo-recovery.v1", branch: "broadcast_echo_person", wouldRedeliver: true } });
});
