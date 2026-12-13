// Run from packages/server with node --import @oxc-node/core/register.
// All roles, rows, and fault injection live in a fresh in-memory PostgreSQL.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { KMSClient } from "@aws-sdk/client-kms";
import { getTableColumns, sql } from "drizzle-orm";
import { attachPgliteDatabase, getDb } from "../../src/db/index.ts";
import { messages } from "../../src/db/schema.ts";
import { initializeMessageShadowWrites } from "../../src/services/messageShadowRole.ts";
import { withPreparedChat, withDiscoveredEnvelope, isShadowControlFlow } from "../../src/services/messageShadowWrite.ts";
import { editMessageBody, insertChatBody, insertForwardBody } from "../../src/services/messageBodyWriter.ts";
import { messageShadowFallback, messageShadowHeldOff } from "../../src/metrics.ts";
import { installOrdinaryMessageOutboundRuntime, runSlackBridgeOutboundAdmissionStage } from "../../src/services/externalDeliveryOutboxService.ts";

const client = new PGlite();
const db = attachPgliteDatabase(client);
const owner = randomUUID();
const channel = randomUUID();
const columns = Object.values(getTableColumns(messages)).map(column =>
  '"' + column.name + '" ' + column.getSQLType());
await client.exec(`
  CREATE TABLE messages (${columns.join(",")}, body_revision bigint DEFAULT 1,
    key_owner_server_id uuid, body_ciphertext bytea, UNIQUE(random_id));
  ALTER TABLE messages ALTER COLUMN id SET DEFAULT gen_random_uuid();
  CREATE TABLE servers (id uuid, kind text);
  CREATE TABLE channels (id uuid, server_id uuid, type text, parent_channel_id uuid);
  CREATE TABLE joint_channels (id uuid, canonical_channel_id uuid);
  CREATE TABLE joint_channel_servers (joint_channel_id uuid, local_channel_id uuid, server_id uuid, role text, status text);
  INSERT INTO servers VALUES ('${owner}', 'normal');
  INSERT INTO channels VALUES ('${channel}', '${owner}', 'channel', NULL);
  CREATE SCHEMA message_keys;
  CREATE TABLE message_keys.message_owner_keys (owner_server_id uuid, key_version bigint, key_state text,
    wrapping_key_arn text, wrapped_key bytea, PRIMARY KEY(owner_server_id,key_version));
  CREATE ROLE slock_server_rw LOGIN;
  GRANT USAGE ON SCHEMA message_keys TO slock_server_rw;
  GRANT SELECT, INSERT, UPDATE ON ALL TABLES IN SCHEMA public, message_keys TO slock_server_rw;
  GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO slock_server_rw;
`);
const env = {RAFT_RELEASE_BRANCH:"staging", RAFT_MESSAGE_WRITE_MODE:"shadow", RAFT_MESSAGE_SHADOW_OWNER_IDS:owner,
  RAFT_MESSAGE_SHADOW_KEY_ARN:"arn:aws:kms:us-east-1:000000000000:key/"+randomUUID()};
let calls = 0;
const original = KMSClient.prototype.send;
KMSClient.prototype.send = async cmd => {
  calls++;
  return cmd.input.Plaintext ? {$metadata:{},CiphertextBlob:Buffer.from(cmd.input.Plaintext)} : {$metadata:{},Plaintext:Buffer.from(cmd.input.CiphertextBlob)};
};
const uninstall = installOrdinaryMessageOutboundRuntime({
  provider: "slack",
  authorizationResolver: async () => { throw Error("unexpected authorization lookup"); },
  reconciliationMarkerMinter: async () => { throw Error("unexpected marker mint"); }
});
const fields = {content:"fixture", search_text:"fixture", action_metadata:null};
const counter = async reason => (await messageShadowFallback.get()).values.find(x => x.labels.reason === reason)?.value ?? 0;
const read = async id => (await client.query("SELECT body_revision::int AS rev, body_ciphertext, key_owner_server_id FROM messages WHERE id=$1", [id])).rows[0];
async function send({ deny = false, storage = channel } = {}) {
  const row = {randomId:randomUUID(), channelId:channel, content:fields.content, searchText:fields.search_text};
  return withPreparedChat(async () => storage, () => fields, envelope => getDb().transaction(async tx => {
    if (deny && envelope) await tx.execute(sql`SET LOCAL SESSION AUTHORIZATION postgres`);
    return runSlackBridgeOutboundAdmissionStage("source_insert", () => insertChatBody(tx,row,envelope,true), {preserveError:isShadowControlFlow});
  }));
}
try {
  await client.exec("ALTER TABLE messages DROP COLUMN body_revision, DROP COLUMN body_ciphertext, DROP COLUMN key_owner_server_id");
  await client.exec("SET SESSION AUTHORIZATION slock_server_rw");
  for (const configuration of [{}, env]) {
    await initializeMessageShadowWrites(configuration);
    assert.deepEqual((await messageShadowFallback.get()).values, []);
    const schemaGauge = (await messageShadowHeldOff.get()).values.find(x => x.labels.reason === "schema");
    assert.equal(schemaGauge?.value, configuration === env ? 1 : undefined);
    const [plain] = await send();
    await withDiscoveredEnvelope(match => db.transaction(tx => editMessageBody(tx, plain.id,
      {content:"edited", searchText:"edited", updatedAt:new Date()}, undefined, match)));
    const forwarded = await withDiscoveredEnvelope(match => db.transaction(tx => insertForwardBody(tx,
      {channelId:channel, content:"forward", randomId:randomUUID(),senderType:"user",senderId:"fixture"},
      randomUUID(),match)));
    assert.equal(forwarded.length,1);
  }
  await client.exec("SET SESSION AUTHORIZATION postgres; TRUNCATE messages; ALTER TABLE messages ADD body_revision bigint DEFAULT 1, ADD body_ciphertext bytea, ADD key_owner_server_id uuid");
  await initializeMessageShadowWrites(env);
  assert.deepEqual((await messageShadowFallback.get()).values, []);
  const [held] = await send();
  assert.equal((await read(held.id)).body_ciphertext,null);
  assert.equal(await counter("role"),0);
  assert.equal(calls,0);
  await client.exec("SET SESSION AUTHORIZATION slock_server_rw");
  await initializeMessageShadowWrites(env);
  const series = (await messageShadowFallback.get()).values;
  assert.deepEqual(series.map(sample => sample.labels.reason).sort(),
    ["key_store", "kms_refused", "kms_retryable", "mismatch", "owner", "role", "stale", "transaction"]);
  assert.ok(series.every(sample => sample.value === 0));
  const [ambient] = await db.transaction(() => send());
  assert.equal((await read(ambient.id)).body_ciphertext, null);
  await db.transaction(() => withDiscoveredEnvelope(match => getDb().transaction(tx =>
    editMessageBody(tx, ambient.id, {content:"ambient", searchText:"ambient", updatedAt:new Date()}, undefined, match))));
  assert.equal((await read(ambient.id)).rev, 2);
  assert.equal(await counter("transaction"), 2);
  assert.equal(calls, 0);
  await assert.rejects(db.transaction(async () => {
    await send();
    throw new Error("abort outer transaction");
  }), /abort outer transaction/);
  assert.equal(await counter("transaction"), 2);
  const [encrypted] = await send();
  assert.ok((await read(encrypted.id)).body_ciphertext);
  const edit = metadata => withDiscoveredEnvelope(match => db.transaction(tx => editMessageBody(tx,encrypted.id,
    {content:fields.content, searchText:fields.search_text, actionMetadata:metadata, updatedAt:new Date()},undefined,match)));
  await edit({value:1});
  assert.equal((await read(encrypted.id)).rev,2);
  assert.ok((await read(encrypted.id)).body_ciphertext);
  await send({storage:randomUUID()});
  assert.equal(await counter("owner"),1);
  await client.exec("SET SESSION AUTHORIZATION postgres; ALTER TABLE message_keys.message_owner_keys RENAME COLUMN wrapped_key TO unavailable; SET SESSION AUTHORIZATION slock_server_rw");
  await send();
  assert.equal(await counter("key_store"),1);
  await edit({value:2});
  assert.deepEqual(await read(encrypted.id),{rev:3,body_ciphertext:null,key_owner_server_id:owner});
  assert.equal(await counter("key_store"),2);
  await client.exec("SET SESSION AUTHORIZATION postgres; ALTER TABLE message_keys.message_owner_keys RENAME COLUMN unavailable TO wrapped_key; SET SESSION AUTHORIZATION slock_server_rw");
  const [denied] = await send({deny:true});
  assert.deepEqual(await read(denied.id),{rev:1,body_ciphertext:null,key_owner_server_id:null});
  assert.equal(await counter("role"),1);
  assert.equal(await counter("role"),1);
  assert.equal((await client.query("SELECT count(*)::int AS count FROM messages")).rows[0].count,6);
} finally {
  uninstall();
  KMSClient.prototype.send = original;
  await client.close();
}
