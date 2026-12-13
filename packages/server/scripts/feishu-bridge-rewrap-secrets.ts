#!/usr/bin/env -S node --import=@oxc-node/core/register
/**
 * Re-seal every Feishu bridge registration secret under the active key of
 * FEISHU_BRIDGE_SECRET_KEYS (design "飞书 bridge MVP" v5, 1.2, key rotation):
 *   1. ship the new key to every replica as a read key (both keys in
 *      FEISHU_BRIDGE_SECRET_KEYS), deploy;
 *   2. switch FEISHU_BRIDGE_SECRET_ACTIVE_KEY_ID to it, deploy;
 *   3. run this with --apply until it reports remaining=0;
 *   4. only then drop the old key from FEISHU_BRIDGE_SECRET_KEYS.
 *
 * Each row: opened with the key its envelope_key_id names, sealed again under
 * the active key with the same AAD (registration, owner server, App ID,
 * purpose, secret_revision unchanged), in its own short transaction holding
 * the row FOR UPDATE and re-checking it, so a concurrent credential
 * replacement (which writes a new revision) is never overwritten. A row that
 * does not open with any key held is counted `unreadable` and left alone.
 * Idempotent: rows already under the active key are skipped.
 *
 * The callback inbox's payloads (feishu_ingress_events rows still holding
 * one: queued, processing, quarantined; F3) are sealed under the same
 * keyring's ingress subkey and re-sealed by the same walk, with the same AAD
 * (registration, event id). So are the Feishu rows of the shared inbound
 * queue (external_inbound_events, provider feishu, still holding a payload;
 * F4), under the inbound subkey with the shared event's coordinates as AAD.
 * The counts below cover all three, so remaining=0 means no row anywhere
 * still needs the old key.
 *
 * Security: never prints a secret, a key or a ciphertext; only counts and row
 * ids. Running --apply in production needs a person's approval (yezizp), as
 * does adding FEISHU_BRIDGE_SECRET_KEYS to production config (Tenny,
 * #botiverse-raft-IM-bridge:#70).
 *
 * Usage (defaults to --dry-run: the same walk, counting, no writes):
 *   DATABASE_URL=... FEISHU_BRIDGE_SECRET_KEYS=... FEISHU_BRIDGE_SECRET_ACTIVE_KEY_ID=... \
 *     pnpm --filter @botiverse/raft-server ops:feishu-bridge-rewrap-secrets [-- --dry-run]
 *   ... ops:feishu-bridge-rewrap-secrets -- --apply
 * Output: [FEISHU_REWRAP_DONE] mode=... scanned=... current=... rewrapped=... unreadable=... remaining=...
 */
import "dotenv/config";
import { pathToFileURL } from "node:url";
import { and, asc, eq, gt, inArray, isNotNull, ne, sql } from "drizzle-orm";
import { closeDatabase, getDb, initDatabase, type Database } from "../src/db/index";
import { externalAppRegistrations, externalAppRegistrationSecrets, externalInboundEvents, feishuIngressEvents } from "../src/db/schema";
import {
  FEISHU_SECRET_PURPOSES,
  feishuBridgeSecretCipherFromEnv,
  feishuInboundPayloadAadOf,
  type FeishuBridgeSecretCipher,
  type FeishuSecretPurpose,
} from "../src/services/feishuBridgeSecretCipher";

export interface RewrapOptions {
  mode: "dry-run" | "apply";
  batchSize: number;
}

export interface RewrapSummary {
  mode: RewrapOptions["mode"];
  scanned: number;
  /** Already under the active key. */
  current: number;
  /** Would be (dry-run) or were (apply) re-sealed. */
  rewrapped: number;
  /** Open with no key held: left alone. */
  unreadable: number;
  /** Rows still not under the active key after the run. */
  remaining: number;
}

export function parseArgs(argv: readonly string[]): RewrapOptions {
  const args = argv.filter((arg) => arg !== "--");
  let mode: RewrapOptions["mode"] = "dry-run";
  let batchSize = 100;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--dry-run") mode = "dry-run";
    else if (arg === "--apply") mode = "apply";
    else if (arg === "--batch") {
      batchSize = Number(args[++index]);
      if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 1000) throw new Error("--batch must be 1 to 1000");
    } else throw new Error(`unknown argument ${arg}`);
  }
  return { mode, batchSize };
}

const FEISHU_PURPOSES = [...FEISHU_SECRET_PURPOSES] as FeishuSecretPurpose[];

export async function rewrapFeishuBridgeSecrets(
  db: Database,
  cipher: FeishuBridgeSecretCipher,
  options: RewrapOptions,
  log: (line: string) => void = console.log,
): Promise<RewrapSummary> {
  const summary: RewrapSummary = { mode: options.mode, scanned: 0, current: 0, rewrapped: 0, unreadable: 0, remaining: 0 };
  let cursor = "00000000-0000-0000-0000-000000000000";
  for (;;) {
    const rows = await db.select({ id: externalAppRegistrationSecrets.id })
      .from(externalAppRegistrationSecrets)
      .where(and(gt(externalAppRegistrationSecrets.id, cursor), inArray(externalAppRegistrationSecrets.purpose, FEISHU_PURPOSES)))
      .orderBy(asc(externalAppRegistrationSecrets.id))
      .limit(options.batchSize);
    if (rows.length === 0) break;
    cursor = rows[rows.length - 1]!.id;
    for (const { id } of rows) {
      const outcome = await db.transaction(async (tx) => {
        const [row] = await tx.select({ secret: externalAppRegistrationSecrets, registration: externalAppRegistrations })
          .from(externalAppRegistrationSecrets)
          .innerJoin(externalAppRegistrations, eq(externalAppRegistrations.id, externalAppRegistrationSecrets.registrationId))
          .where(eq(externalAppRegistrationSecrets.id, id))
          .for("update", { of: externalAppRegistrationSecrets })
          .limit(1);
        if (!row) return "gone" as const;
        if (row.secret.envelopeKeyId === cipher.activeEnvelopeKeyId) return "current" as const;
        if (!row.registration.ownerServerId) return "unreadable" as const;
        const authority = {
          registrationId: row.registration.id,
          ownerServerId: row.registration.ownerServerId,
          providerAppId: row.registration.providerAppId,
          secretPurpose: row.secret.purpose as FeishuSecretPurpose,
          secretRevision: row.secret.secretRevision,
        };
        const plaintext = cipher.open(authority, row.secret);
        if (plaintext === null) return "unreadable" as const;
        if (options.mode === "dry-run") return "rewrap" as const;
        const sealed = cipher.seal(authority, plaintext);
        const [updated] = await tx.update(externalAppRegistrationSecrets).set({
          encryptedSecretRef: sealed.encryptedSecretRef,
          envelopeKeyId: sealed.envelopeKeyId,
          aadVersion: sealed.aadVersion,
          // secret_revision and updated_at stay: the secret itself did not change.
        }).where(and(
          eq(externalAppRegistrationSecrets.id, row.secret.id),
          eq(externalAppRegistrationSecrets.secretRevision, row.secret.secretRevision),
          eq(externalAppRegistrationSecrets.envelopeKeyId, row.secret.envelopeKeyId),
        )).returning({ id: externalAppRegistrationSecrets.id });
        return updated ? "rewrap" as const : "gone" as const;
      });
      if (outcome === "gone") continue;
      summary.scanned += 1;
      if (outcome === "current") summary.current += 1;
      else if (outcome === "rewrap") summary.rewrapped += 1;
      else {
        summary.unreadable += 1;
        log(`[FEISHU_REWRAP_UNREADABLE] secret_id=${id}`);
      }
    }
  }
  // The callback inbox's payloads (same keyring, ingress subkey).
  cursor = "00000000-0000-0000-0000-000000000000";
  for (;;) {
    const rows = await db.select({ id: feishuIngressEvents.id })
      .from(feishuIngressEvents)
      .where(and(gt(feishuIngressEvents.id, cursor), isNotNull(feishuIngressEvents.encryptedPayload)))
      .orderBy(asc(feishuIngressEvents.id))
      .limit(options.batchSize);
    if (rows.length === 0) break;
    cursor = rows[rows.length - 1]!.id;
    for (const { id } of rows) {
      const outcome = await db.transaction(async (tx) => {
        const [row] = await tx.select().from(feishuIngressEvents).where(eq(feishuIngressEvents.id, id)).for("update").limit(1);
        if (!row || row.encryptedPayload === null || row.envelopeKeyId === null) return "gone" as const;
        if (row.envelopeKeyId === cipher.activeEnvelopeKeyId) return "current" as const;
        const authority = { registrationId: row.registrationId, eventId: row.eventId };
        const plaintext = cipher.openIngressPayload(authority, { encryptedPayload: row.encryptedPayload, envelopeKeyId: row.envelopeKeyId });
        if (plaintext === null) return "unreadable" as const;
        if (options.mode === "dry-run") return "rewrap" as const;
        const sealed = cipher.sealIngressPayload(authority, plaintext);
        const [updated] = await tx.update(feishuIngressEvents).set({
          encryptedPayload: sealed.encryptedPayload,
          envelopeKeyId: sealed.envelopeKeyId,
        }).where(and(
          eq(feishuIngressEvents.id, row.id),
          eq(feishuIngressEvents.envelopeKeyId, row.envelopeKeyId),
          eq(feishuIngressEvents.state, row.state),
        )).returning({ id: feishuIngressEvents.id });
        return updated ? "rewrap" as const : "gone" as const;
      });
      if (outcome === "gone") continue;
      summary.scanned += 1;
      if (outcome === "current") summary.current += 1;
      else if (outcome === "rewrap") summary.rewrapped += 1;
      else {
        summary.unreadable += 1;
        log(`[FEISHU_REWRAP_UNREADABLE] ingress_event_id=${id}`);
      }
    }
  }
  // The shared inbound queue's Feishu payloads (F4; same keyring, inbound subkey; Tenny #72 0f23d968).
  cursor = "00000000-0000-0000-0000-000000000000";
  for (;;) {
    const rows = await db.select({ id: externalInboundEvents.id })
      .from(externalInboundEvents)
      .where(and(gt(externalInboundEvents.id, cursor), eq(externalInboundEvents.provider, "feishu"), isNotNull(externalInboundEvents.encryptedPayload)))
      .orderBy(asc(externalInboundEvents.id))
      .limit(options.batchSize);
    if (rows.length === 0) break;
    cursor = rows[rows.length - 1]!.id;
    for (const { id } of rows) {
      const outcome = await db.transaction(async (tx) => {
        const [row] = await tx.select().from(externalInboundEvents)
          .where(and(eq(externalInboundEvents.id, id), eq(externalInboundEvents.provider, "feishu"))).for("update").limit(1);
        if (!row || row.encryptedPayload === null || row.envelopeKeyId === null) return "gone" as const;
        if (row.envelopeKeyId === cipher.activeEnvelopeKeyId) return "current" as const;
        const aad = feishuInboundPayloadAadOf(row);
        const plaintext = cipher.openInboundPayload(aad, { encryptedPayload: row.encryptedPayload, envelopeKeyId: row.envelopeKeyId });
        if (plaintext === null) return "unreadable" as const;
        if (options.mode === "dry-run") return "rewrap" as const;
        const sealed = cipher.sealInboundPayload(aad, plaintext);
        const [updated] = await tx.update(externalInboundEvents).set({
          encryptedPayload: sealed.encryptedPayload,
          envelopeKeyId: sealed.envelopeKeyId,
        }).where(and(
          eq(externalInboundEvents.id, row.id),
          eq(externalInboundEvents.envelopeKeyId, row.envelopeKeyId),
          eq(externalInboundEvents.status, row.status),
        )).returning({ id: externalInboundEvents.id });
        return updated ? "rewrap" as const : "gone" as const;
      });
      if (outcome === "gone") continue;
      summary.scanned += 1;
      if (outcome === "current") summary.current += 1;
      else if (outcome === "rewrap") summary.rewrapped += 1;
      else {
        summary.unreadable += 1;
        log(`[FEISHU_REWRAP_UNREADABLE] inbound_event_id=${id}`);
      }
    }
  }
  // What is left is measured, not inferred from this walk (peng #71): every Feishu secret row and every
  // inbox row still holding a payload whose envelope key is not the active one. Retiring the old key also
  // needs every replica already sealing under the active key (step 2 above), so nothing new appears.
  summary.remaining = await countFeishuCiphertextNotUnderKey(db, cipher.activeEnvelopeKeyId);
  log(`[FEISHU_REWRAP_DONE] mode=${summary.mode} scanned=${summary.scanned} current=${summary.current} rewrapped=${summary.rewrapped} unreadable=${summary.unreadable} remaining=${summary.remaining}`);
  return summary;
}

/** Feishu ciphertext rows not under `envelopeKeyId`: registration secrets, inbox payloads (F3), shared inbound payloads (F4). */
export async function countFeishuCiphertextNotUnderKey(db: Database, envelopeKeyId: string): Promise<number> {
  const [secrets] = await db.select({ count: sql<number>`count(*)::int` }).from(externalAppRegistrationSecrets).where(and(
    inArray(externalAppRegistrationSecrets.purpose, FEISHU_PURPOSES),
    ne(externalAppRegistrationSecrets.envelopeKeyId, envelopeKeyId),
  ));
  const [payloads] = await db.select({ count: sql<number>`count(*)::int` }).from(feishuIngressEvents).where(and(
    isNotNull(feishuIngressEvents.encryptedPayload),
    ne(feishuIngressEvents.envelopeKeyId, envelopeKeyId),
  ));
  const [inbound] = await db.select({ count: sql<number>`count(*)::int` }).from(externalInboundEvents).where(and(
    eq(externalInboundEvents.provider, "feishu"),
    isNotNull(externalInboundEvents.encryptedPayload),
    ne(externalInboundEvents.envelopeKeyId, envelopeKeyId),
  ));
  return Number(secrets?.count ?? 0) + Number(payloads?.count ?? 0) + Number(inbound?.count ?? 0);
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const databaseUrl = process.env.DATABASE_URL?.trim();
  if (!databaseUrl) throw new Error("DATABASE_URL environment variable is required");
  const config = feishuBridgeSecretCipherFromEnv(process.env);
  if (config.kind !== "ready") {
    throw new Error(config.kind === "absent" ? "FEISHU_BRIDGE_SECRET_KEYS and FEISHU_BRIDGE_SECRET_ACTIVE_KEY_ID are required" : config.reason);
  }
  await initDatabase(databaseUrl);
  try {
    const summary = await rewrapFeishuBridgeSecrets(getDb(), config.cipher, options);
    if (summary.remaining > 0) process.exitCode = 1;
  } finally {
    await closeDatabase();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => {
    // Only the error's kind and message: neither carries a key or a secret (the cipher's errors never do).
    console.error("[FEISHU_REWRAP_ERROR]", error instanceof Error ? `${error.name}: ${error.message}` : "error");
    process.exit(1);
  });
}
