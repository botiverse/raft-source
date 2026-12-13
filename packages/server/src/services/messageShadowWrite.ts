import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { KMSClient } from "@aws-sdk/client-kms";
import { sql } from "drizzle-orm";
import { messageShadowFallback } from "../metrics";
import { type DatabaseExecutor, getDb } from "../db/index";
import { afterAmbientCommit, isInTransaction } from "../db/ambientTransaction";
import { createWrappedOwnerKey, unwrapOwnerKey } from "../lib/messageOwnerKey";
import { sealMessageField, openMessageField, type MessageFieldIdentity } from "../lib/messageFieldEnvelope";
import { type FallbackReason, holdShadowForRole, messageShadowRole, shadowPilot } from "./messageShadowRole";

export type { FallbackReason } from "./messageShadowRole";
export class ShadowFailure extends Error {
  constructor(readonly reason: FallbackReason) { super("Message shadow write: " + reason); }
}
export class StaleMessageEnvelope extends ShadowFailure { constructor() { super("stale"); } }

function kmsReason(error: unknown): FallbackReason {
  const e = error as { name?: string; code?: string; $metadata?: { httpStatusCode?: number } } | null;
  if ((e?.$metadata?.httpStatusCode ?? 0) >= 500 || e?.$metadata?.httpStatusCode === 429
    || ["TimeoutError","RequestTimeout","ThrottlingException","DependencyTimeoutException","KMSInternalException","ServiceUnavailableException"].includes(e?.name ?? "")
    || ["ETIMEDOUT","ECONNRESET","ECONNREFUSED","EAI_AGAIN","ENETUNREACH"].includes(e?.code ?? "")) return "kms_retryable";
  return "kms_refused";
}

function evictOwner(owner: string) {
  for (const [id, entry] of keys) if (id.startsWith(owner + "/")) {
    entry.key.fill(0);
    keys.delete(id);
  }
}
export interface PreparedMessageEnvelope {
  owner: string;
  id: string;
  version: string;
  revision: string;
  fields: ShadowFields;
  bytes: Buffer;
}

// Resolve the root channel before selecting the current active host. A joint
// storage server is never a key owner. Multiple hosts are a data error (the
// scalar subquery must return at most one), and unknown ownership fails closed.
export function messageOwnerSql(channelId: string) {
  return sql`(WITH RECURSIVE lineage AS (
    SELECT id, server_id, type, parent_channel_id FROM channels WHERE id = ${channelId}::uuid
    UNION
    SELECT p.id, p.server_id, p.type, p.parent_channel_id FROM channels p
    JOIN lineage l ON l.parent_channel_id = p.id
  ) SELECT CASE WHEN j.id IS NOT NULL THEN (
    SELECT (array_agg(host.server_id))[1] FROM joint_channel_servers host WHERE host.joint_channel_id = j.id
      AND host.role = 'host' AND host.status = 'active' HAVING count(*) = 1
  ) WHEN s.kind = 'normal' AND root.type NOT IN ('joint','thread','task') THEN root.server_id END
  FROM lineage root JOIN servers s ON s.id = root.server_id
  LEFT JOIN joint_channel_servers face ON face.local_channel_id = root.id
  LEFT JOIN joint_channels j ON j.canonical_channel_id = root.id OR j.id = face.joint_channel_id
  WHERE root.parent_channel_id IS NULL)`;
}

export async function resolveShadowOwner(db: DatabaseExecutor, channel: string) {
  try {
    const lookup = await db.execute<{ owner: string | null }>(sql`SELECT ${messageOwnerSql(channel)} AS owner`);
    const owner = lookup.rows[0]?.owner;
    if (owner) return owner;
  } catch {
    // The scalar owner query also refuses ambiguous lineage.
  }
  throw new ShadowFailure("owner");
}

const kms = new KMSClient({});
const keys = new Map<string, { key: Uint8Array; fetched: number }>();
const hour = 3_600_000;

function remember(id: string, key: Uint8Array) {
  keys.get(id)?.key.fill(0);
  keys.delete(id);
  if (keys.size >= 128) {
    const oldest = keys.keys().next().value!;
    keys.get(oldest)!.key.fill(0);
    keys.delete(oldest);
  }
  keys.set(id, { key, fetched: Date.now() });
}

function keyStoreFailure(): never { throw new ShadowFailure("key_store"); }

async function activeKey(owner: string, arn: string) {
  const db = getDb();
  const role = await db.execute<{ ok: boolean }>(sql`SELECT ${messageShadowRole} AS ok`).catch(keyStoreFailure);
  if (!role.rows[0]?.ok) { holdShadowForRole(); throw new ShadowFailure("role"); }
  const lookup = () => db.execute<{ version: string; wrapped_key: Buffer; wrapping_key_arn: string }>(sql`
    SELECT key_version::text AS version, wrapped_key, wrapping_key_arn
      FROM message_keys.message_owner_keys WHERE owner_server_id = ${owner} AND key_state = 'active'`).catch(keyStoreFailure);
  let row = (await lookup()).rows[0];
  if (!row) {
    const fresh = await createWrappedOwnerKey(kms, arn, { ownerServerId: owner, keyVersion: "1" }).catch(error => {
      const reason = kmsReason(error);
      if (reason === "kms_refused") evictOwner(owner);
      throw new ShadowFailure(reason);
    });
    try {
      const write = await db.execute<{ allowed: boolean }>(sql`WITH permitted AS MATERIALIZED (
        SELECT ${messageShadowRole} AS allowed
      ), inserted AS (
        INSERT INTO message_keys.message_owner_keys (owner_server_id,key_version,key_state,wrapping_key_arn,wrapped_key)
        SELECT ${owner}::uuid,1,'active',${arn},${Buffer.from(fresh.wrapped)} FROM permitted WHERE allowed
        ON CONFLICT DO NOTHING
      ) SELECT allowed FROM permitted`).catch(keyStoreFailure);
      if (!write.rows[0]?.allowed) {
        holdShadowForRole();
        throw new ShadowFailure("role");
      }
    } finally { fresh.plaintext.fill(0); }
    row = (await lookup()).rows[0];
    if (!row) throw new StaleMessageEnvelope();
  }
  if (row.wrapping_key_arn !== arn) throw new ShadowFailure("mismatch");
  const cacheId = owner + "/" + row.version;
  const cached = keys.get(cacheId);
  if (cached && Date.now() - cached.fetched < hour) return { key: Buffer.from(cached.key), version: row.version };
  try {
    const unwrapped = await unwrapOwnerKey(kms, arn, { ownerServerId: owner, keyVersion: row.version }, row.wrapped_key);
    remember(cacheId, unwrapped.plaintext);
    return { key: Buffer.from(unwrapped.plaintext), version: row.version };
  } catch (error) {
    const reason = kmsReason(error);
    if (reason === "kms_refused") evictOwner(owner);
    const stale = keys.get(cacheId);
    if (stale && Date.now() - stale.fetched < 6 * hour) return { key: Buffer.from(stale.key), version: row.version };
    throw new ShadowFailure(reason);
  }
}

export interface ShadowFields { content: string; search_text: string | null; action_metadata: string | null }

export async function prepareMessageEnvelope(owner: string, id: string, revision: string, fields: ShadowFields) {
  if (isInTransaction()) throw new ShadowFailure("transaction");
  const pilot = shadowPilot();
  if (!pilot?.owners.has(owner)) throw new Error("Message owner outside staging pilot");
  const { key, version } = await activeKey(owner, pilot.arn);
  try {
    const entries = Object.entries(fields).map(([name, value]) => {
      if (value === null) return [name, null];
      const identity: MessageFieldIdentity = { owner, id, revision, field: name as keyof ShadowFields };
      const encrypted = sealMessageField(key, identity, value);
      if (openMessageField(key, identity, encrypted) !== value) throw new ShadowFailure("mismatch");
      return [name, encrypted];
    });
    return { id, owner, revision, version, fields, bytes: Buffer.from(JSON.stringify({ v: 1, keyVersion: version, fields: Object.fromEntries(entries) })) };
  } catch { throw new ShadowFailure("mismatch"); } finally { key.fill(0); }
}

// This mode permits a fresh legacy transaction only after the shadow transaction
// has unwound. Business/authority/idempotency errors propagate unchanged.
const fallbackWrites = new AsyncLocalStorage<{ rows: number }>();
export function isShadowFallback() { return fallbackWrites.getStore() !== undefined; }
export function recordLegacyRows(count: number) {
  const scope = fallbackWrites.getStore();
  if (scope) scope.rows = Math.max(scope.rows, count);
}
export async function runShadowAttempt<T>(attempt: () => Promise<T>, fallback: () => Promise<T>) {
  for (let n = 0; ; n++) {
    try { return await attempt(); }
    catch (error) {
      if (!(error instanceof ShadowFailure)) throw error;
      if (error.reason === "stale" && n < 2) continue;
      const scope = { rows: 0 };
      const result = await fallbackWrites.run(scope, fallback);
      if (scope.rows) afterAmbientCommit(randomUUID(), () => messageShadowFallback.inc({ reason: error.reason }, scope.rows));
      return result;
    }
  }
}

export async function withPreparedChat<T>(resolveStorage: () => Promise<string>, fields: () => ShadowFields,
  run: (envelope?: PreparedMessageEnvelope) => Promise<T>): Promise<T> {
  const pilot = shadowPilot();
  if (!pilot || pilot.held) return run();
  const id = randomUUID();
  return runShadowAttempt(async () => {
    const storage = await resolveStorage();
    const owner = await resolveShadowOwner(getDb(), storage);
    if (!shadowPilot()?.owners.has(owner)) return run();
    if (shadowPilot()?.held) throw new ShadowFailure("role");
    if (isInTransaction()) throw new ShadowFailure("transaction");
    return run(await prepareMessageEnvelope(owner, id, "1", fields()));
  }, () => run());
}

// Forward projections and provider edits discover their final fields under the
// caller's authority locks. Roll back that transaction before unwrapping a
// key. The retry repeats the authority checks and matches every field.
interface EnvelopeInput {
  owner: string;
  id: string;
  revision: string;
  fields: ShadowFields;
}

class PrepareOutsideTransaction extends Error {
  constructor(readonly input: EnvelopeInput) { super("Prepare message envelope outside transaction"); }
}

export function isShadowControlFlow(error: unknown) {
  return error instanceof ShadowFailure || error instanceof PrepareOutsideTransaction;
}

export type MatchEnvelope = (input: EnvelopeInput) => PreparedMessageEnvelope | undefined;
export async function withDiscoveredEnvelope<T>(run: (match?: MatchEnvelope) => Promise<T>): Promise<T> {
  const pilot = shadowPilot();
  if (!pilot || pilot.held) return run();
  return runShadowAttempt(async () => {
    let prepared: PreparedMessageEnvelope | undefined;
    const match: MatchEnvelope = input => {
      if (!shadowPilot()?.owners.has(input.owner)) return;
      if (shadowPilot()?.held) throw new ShadowFailure("role");
      if (!prepared) throw new PrepareOutsideTransaction(input);
      if (input.owner !== prepared.owner || input.id !== prepared.id || input.revision !== prepared.revision
        || input.fields.content !== prepared.fields.content || input.fields.search_text !== prepared.fields.search_text
        || input.fields.action_metadata !== prepared.fields.action_metadata) throw new StaleMessageEnvelope();
      return prepared;
    };
    try { return await run(match); }
    catch (error) {
      if (!(error instanceof PrepareOutsideTransaction)) throw error;
      const { owner, id, revision, fields } = error.input;
      prepared = await prepareMessageEnvelope(owner, id, revision, fields);
      return run(match);
    }
  }, () => run());
}
