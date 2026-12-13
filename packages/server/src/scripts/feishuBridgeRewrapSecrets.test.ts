// ops:feishu-bridge-rewrap-secrets (scripts/feishu-bridge-rewrap-secrets.ts):
// a dry run counts and writes nothing; --apply re-seals every row under the
// active key with the same AAD and revision; a row no key opens is left and
// counted; no line printed carries a secret.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";

import { eq } from "drizzle-orm";
import { afterEach, beforeEach } from "vitest";

import { externalAppRegistrationSecrets, externalInboundEvents, feishuIngressEvents, feishuIngressPartitions } from "../db/schema";
import { feishuInboundPayloadAadOf } from "../services/feishuBridgeSecretCipher";
import { createFakeFeishuServer, type FakeFeishuServer } from "../services/feishuBridgeFakeServer.testkit";
import { createFeishuTestRuntime, fakeAppCredentials, feishuTestCipher } from "../test/feishuBridgeFixture";
import { dbTest as test } from "../test/integration/dbTest";
import { countFeishuCiphertextNotUnderKey, parseArgs, rewrapFeishuBridgeSecrets } from "../../scripts/feishu-bridge-rewrap-secrets";

let fake: FakeFeishuServer;
beforeEach(async () => {
  fake = await createFakeFeishuServer();
});
afterEach(async () => {
  await fake.close();
});

test("parseArgs defaults to dry-run", () => {
  assert.deepEqual(parseArgs([]), { mode: "dry-run", batchSize: 100 });
  assert.deepEqual(parseArgs(["--", "--apply", "--batch", "5"]), { mode: "apply", batchSize: 5 });
  assert.throws(() => parseArgs(["--batch", "0"]));
  assert.throws(() => parseArgs(["--force"]));
});

test("rotation: dry-run counts, apply re-seals under the active key keeping revisions, the old key can then go", async ({ seed, db }) => {
  const oldKey = randomBytes(32);
  const newKey = randomBytes(32);
  const before = feishuTestCipher(new Map([["old", oldKey]]), "old");
  const owner = await seed.human();
  const server = await seed.server({ owner });
  const runtime = createFeishuTestRuntime(db, fake, { cipher: before });
  const credentials = fakeAppCredentials(fake);
  const { response } = await runtime.controlPlane.connect({ serverId: server.id, requestingUserId: owner.id, request: { ...credentials } });
  const registrationId = response.connection!.registrationId;
  const rowsBefore = await db.select().from(externalAppRegistrationSecrets).where(eq(externalAppRegistrationSecrets.registrationId, registrationId));

  const rotated = feishuTestCipher(new Map([["old", oldKey], ["new", newKey]]), "new");
  const lines: string[] = [];
  const dry = await rewrapFeishuBridgeSecrets(db, rotated, { mode: "dry-run", batchSize: 2 }, (line) => lines.push(line));
  assert.ok(dry.rewrapped >= 3 && dry.remaining === dry.rewrapped + dry.unreadable);
  assert.deepEqual(await db.select().from(externalAppRegistrationSecrets).where(eq(externalAppRegistrationSecrets.registrationId, registrationId)), rowsBefore, "dry run writes nothing");

  const applied = await rewrapFeishuBridgeSecrets(db, rotated, { mode: "apply", batchSize: 2 }, (line) => lines.push(line));
  assert.equal(applied.remaining, 0);
  const after = await db.select().from(externalAppRegistrationSecrets).where(eq(externalAppRegistrationSecrets.registrationId, registrationId));
  const retired = feishuTestCipher(new Map([["new", newKey]]), "new");
  const values = { feishu_app_secret: credentials.appSecret, feishu_encrypt_key: credentials.encryptKey, feishu_verification_token: credentials.verificationToken };
  for (const row of after) {
    const old = rowsBefore.find((candidate) => candidate.id === row.id)!;
    assert.equal(row.envelopeKeyId, "env:FEISHU_BRIDGE_SECRET_KEYS:new");
    assert.equal(row.secretRevision, old.secretRevision, "the revision stays");
    assert.equal(row.updatedAt.getTime(), old.updatedAt.getTime(), "not a credential change");
    assert.equal(retired.open({ registrationId, ownerServerId: server.id, providerAppId: credentials.appId, secretPurpose: row.purpose as never, secretRevision: row.secretRevision }, row),
      values[row.purpose as keyof typeof values]);
  }
  const again = await rewrapFeishuBridgeSecrets(db, rotated, { mode: "apply", batchSize: 100 }, (line) => lines.push(line));
  assert.equal(again.rewrapped, 0, "idempotent");

  // A row no key held opens (its key already dropped) is left as it is and counted.
  const lost = await rewrapFeishuBridgeSecrets(db, feishuTestCipher(new Map([["other", randomBytes(32)]]), "other"), { mode: "apply", batchSize: 100 }, (line) => lines.push(line));
  assert.ok(lost.unreadable >= 3 && lost.remaining === lost.unreadable);
  const printed = lines.join("\n");
  for (const value of Object.values(values)) assert.ok(!printed.includes(value));
});

test("rotation covers the callback inbox: a queued payload under the old key is re-sealed, counted, and opens once the old key is gone", async ({ seed, db }) => {
  const oldKey = randomBytes(32);
  const newKey = randomBytes(32);
  const before = feishuTestCipher(new Map([["old", oldKey]]), "old");
  const owner = await seed.human();
  const server = await seed.server({ owner });
  const runtime = createFeishuTestRuntime(db, fake, { cipher: before });
  const { response } = await runtime.controlPlane.connect({ serverId: server.id, requestingUserId: owner.id, request: { ...fakeAppCredentials(fake) } });
  const registrationId = response.connection!.registrationId;
  const [partition] = await db.insert(feishuIngressPartitions).values({ registrationId, chatId: "oc_rewrap", lastPosition: 1 }).returning();
  const payload = JSON.stringify({ schema: "2.0", event: { message: { text: "queued while rotating" } } });
  const sealed = before.sealIngressPayload({ registrationId, eventId: "ev_rewrap" }, payload);
  await db.insert(feishuIngressEvents).values({
    registrationId, eventId: "ev_rewrap", eventType: "im.message.receive_v1", providerMessageId: "om_rewrap", chatId: "oc_rewrap",
    partitionId: partition!.id, position: 1, bindingId: randomUUID(), raftChannelId: randomUUID(), connectionEpoch: 1, bindingEpoch: 1,
    rawDigest: "0".repeat(64), encryptedPayload: sealed.encryptedPayload, envelopeKeyId: sealed.envelopeKeyId,
  });
  const rotated = feishuTestCipher(new Map([["old", oldKey], ["new", newKey]]), "new");
  const lines: string[] = [];
  const dry = await rewrapFeishuBridgeSecrets(db, rotated, { mode: "dry-run", batchSize: 100 }, (line) => lines.push(line));
  assert.equal(dry.rewrapped, 4, "three secrets and the payload");
  const applied = await rewrapFeishuBridgeSecrets(db, rotated, { mode: "apply", batchSize: 100 }, (line) => lines.push(line));
  assert.equal(applied.remaining, 0);
  const [row] = await db.select().from(feishuIngressEvents).where(eq(feishuIngressEvents.eventId, "ev_rewrap"));
  assert.equal(row!.envelopeKeyId, "env:FEISHU_BRIDGE_SECRET_KEYS:new");
  const retired = feishuTestCipher(new Map([["new", newKey]]), "new");
  assert.equal(retired.openIngressPayload({ registrationId, eventId: "ev_rewrap" }, { encryptedPayload: row!.encryptedPayload!, envelopeKeyId: row!.envelopeKeyId! }), payload);
  assert.ok(!lines.join("\n").includes("queued while rotating"));
});

test("rotation covers the shared inbound queue's Feishu rows (F4): re-sealed under the inbound subkey, counted in remaining", async ({ seed, db }) => {
  const oldKey = randomBytes(32);
  const newKey = randomBytes(32);
  const before = feishuTestCipher(new Map([["old", oldKey]]), "old");
  const owner = await seed.human();
  const server = await seed.server({ owner });
  const channel = await seed.channel({ server, members: [owner] });
  const event = {
    environment: "test" as const, appRegistrationId: randomUUID(), installId: randomUUID(), workspaceId: "tenant", providerAuthorityId: "tenant",
    providerConversationId: "oc_rewrap", providerEventId: "om_rewrap_shared", bindingId: randomUUID(), bindingEpoch: 1, connectionEpoch: 1,
    runtimeRevision: "feishu-inbound.v1", raftChannelId: channel.id, privacyClass: "private" as const,
  };
  const payload = JSON.stringify({ content: "shared while rotating" });
  const sealed = before.sealInboundPayload(feishuInboundPayloadAadOf(event), payload);
  await db.insert(externalInboundEvents).values({
    ...event, provider: "feishu", normalizedPayloadDigest: "0".repeat(64), encryptedPayload: sealed.encryptedPayload,
    envelopeKeyId: sealed.envelopeKeyId, payloadSchemaVersion: 5, payloadExpiresAt: new Date(Date.now() + 60_000),
  });
  const rotated = feishuTestCipher(new Map([["old", oldKey], ["new", newKey]]), "new");
  assert.equal(await countFeishuCiphertextNotUnderKey(db, rotated.activeEnvelopeKeyId), 1);
  const lines: string[] = [];
  const applied = await rewrapFeishuBridgeSecrets(db, rotated, { mode: "apply", batchSize: 100 }, (line) => lines.push(line));
  assert.equal(applied.rewrapped, 1);
  assert.equal(applied.remaining, 0);
  const [row] = await db.select().from(externalInboundEvents).where(eq(externalInboundEvents.providerEventId, "om_rewrap_shared"));
  const retired = feishuTestCipher(new Map([["new", newKey]]), "new");
  assert.equal(retired.openInboundPayload(feishuInboundPayloadAadOf(row!), { encryptedPayload: row!.encryptedPayload!, envelopeKeyId: row!.envelopeKeyId! }), payload);
  assert.ok(!lines.join("\n").includes("shared while rotating"));
});
