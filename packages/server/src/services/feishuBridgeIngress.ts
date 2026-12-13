/**
 * The Feishu event callback (design "飞书 bridge MVP" v5, 2.1-2.3, 4.1; F3):
 * `POST /api/im-bridges/feishu/events/:endpointId`, every check in 2.2's
 * order, behind `feishu_bridge_v0`.
 *
 * Nothing here calls Feishu: every step reads or writes the database only, so
 * no Feishu request can sit inside a transaction and the answer comes well
 * within Feishu's 3 seconds (a slow database answers 503 at
 * FEISHU_INGRESS_RESPONSE_DEADLINE_MS and Feishu's retry is deduplicated).
 *
 * Two paths (2.2):
 * - A, signed (all of X-Lark-Signature, X-Lark-Request-Timestamp and
 *   X-Lark-Request-Nonce): timestamp, signature, then decrypt, then the
 *   header's token, app_id and tenant_key, then the event.
 * - B, unsigned: only url_verification. Every failure answers the same 401
 *   and the same bytes (FEISHU_INGRESS_REJECTED), so this path, which decrypts
 *   anyone's ciphertext with the customer's Encrypt Key, is no padding oracle.
 *
 * Budgets (feishuBridgeIngressRateLimit.ts): B and A's pre-verification
 * failures (a signed 404, body, timestamp or signature) are counted per IP in
 * two separate Redis windows (#botiverse-raft-IM-bridge:#80 16bfcde5), so
 * Feishu's signed 404s to removed endpoints cannot 429 a url_verification
 * from the same Feishu egress IP; a verified event spends only its
 * endpoint's in-process bucket.
 *
 * The protocol checks are F1's (feishuBridgeCrypto.ts, feishuBridgeEvents.ts).
 * No body, header, token, chat_id, open_id or message_id is logged, traced or
 * put in a response; a non-200 logs one line: its fixed reason code and the
 * registration id when known.
 */
import { createHash } from "node:crypto";

import { and, eq, inArray, isNull, sql } from "drizzle-orm";

import type { Database, DatabaseTransaction } from "../db/index";
import {
  channels,
  externalAppIngressEndpoints,
  externalAppInstalls,
  externalAppRegistrationSecrets,
  externalAppRegistrations,
  externalChannelBindings,
  externalIngressDiscardReceipts,
  externalMessageLinks,
  feishuIngressDedupe,
  feishuIngressEvents,
  feishuIngressPartitions,
} from "../db/schema";
import { feishuIngressTotal } from "../metrics";
import {
  checkFeishuRequestTimestamp,
  decryptFeishuPayload,
  feishuSecretEquals,
  parseFeishuEncryptedBody,
  verifyFeishuSignature,
} from "./feishuBridgeCrypto";
import { checkFeishuEventHeader, parseFeishuCallback, type FeishuEvent } from "./feishuBridgeEvents";
import type { FeishuIngressLimiter } from "./feishuBridgeIngressRateLimit";
import { FEISHU_INGRESS_PAYLOAD_MAX_BYTES, type FeishuBridgeSecretCipher } from "./feishuBridgeSecretCipher";

export const FEISHU_INGRESS_RESPONSE_DEADLINE_MS = 2_500;
/** The key of the bridge's intake facts in a stored event (F4): `{ raft_audience: "private" | "channel" }`. */
export const FEISHU_INGRESS_RAFT_INTAKE_KEY = "raft_intake";

/** Fixed bodies: the same bytes for every request that gets them. */
export const FEISHU_INGRESS_REJECTED = JSON.stringify({ ok: false, code: "feishu_callback_rejected" });
export const FEISHU_INGRESS_NOT_FOUND = JSON.stringify({ ok: false, code: "feishu_callback_not_found" });
export const FEISHU_INGRESS_INVALID = JSON.stringify({ ok: false, code: "feishu_callback_invalid" });
export const FEISHU_INGRESS_RATE_LIMITED = JSON.stringify({ ok: false, code: "feishu_callback_rate_limited" });
export const FEISHU_INGRESS_UNAVAILABLE = JSON.stringify({ ok: false, code: "feishu_callback_unavailable" });
export const FEISHU_INGRESS_ACCEPTED = JSON.stringify({ ok: true });

/** The metric's outcome label and the log line's reason: a closed set. */
export const FEISHU_INGRESS_OUTCOMES = [
  "accepted",
  "duplicate",
  "discarded_unsupported",
  "discarded_unpaired",
  /** A reaction by an app (the bot's own among them): never shown in Raft. */
  "discarded_app_reaction",
  /** A reaction on a message the bridge has not seen in a paired group (before the pair, or another group). */
  "discarded_reaction_target_unknown",
  "url_verified",
  "not_found",
  "rate_limited",
  "limiter_unavailable",
  "body_invalid",
  "timestamp_invalid",
  "signature_invalid",
  "decrypt_failed",
  "header_mismatch",
  "event_malformed",
  "unsigned_rejected",
  "store_failed",
  "authority_changed",
  "deadline_exceeded",
  "runtime_unavailable",
] as const;
export type FeishuIngressOutcome = (typeof FEISHU_INGRESS_OUTCOMES)[number];

export interface FeishuIngressResult {
  status: 200 | 400 | 401 | 404 | 429 | 503;
  body: string;
  retryAfterSeconds?: number;
  outcome: FeishuIngressOutcome;
}

export interface FeishuIngressRequest {
  endpointId: string;
  rawBody: Buffer | null;
  headers: Record<string, string | string[] | undefined>;
  /** The real source IP (clientIpForRateLimit), a limiter key only. */
  clientIp: string;
}

export interface FeishuIngressDependencies {
  db: Database;
  /** Null when the keyring is not configured: every callback answers 503. */
  cipher: FeishuBridgeSecretCipher | null;
  limiter: FeishuIngressLimiter;
  isLaunchEnabled(serverId: string): Promise<boolean>;
  nowMs?: () => number;
  /** 2.2 A1's past direction; 300 until staging shows Feishu retries keep the first timestamp. */
  pastSkewSeconds?: number;
  responseDeadlineMs?: number;
  log?: (line: string) => void;
}

export type FeishuIngressHandler = (request: FeishuIngressRequest) => Promise<FeishuIngressResult>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

/** A registration's callback authority: endpoint, registration, the two secrets it needs, and its tenant install. */
interface IngressAuthority {
  endpointId: string;
  endpointRevision: number;
  signingSecretRevision: number;
  environment: "test" | "production";
  urlVerifiedAt: Date | null;
  registrationId: string;
  ownerServerId: string;
  providerAppId: string;
  installId: string;
  installConnectionEpoch: number;
  tenantKey: string;
  encryptKeyRowId: string;
  encryptKeyRevision: number;
  encryptKey: string;
  tokenRowId: string;
  tokenRevision: number;
  verificationToken: string;
}

function header(headers: FeishuIngressRequest["headers"], name: string): string | null {
  const value = headers[name];
  return typeof value === "string" && value.length > 0 ? value : null;
}

function sha256Hex(value: Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

class DeadlineExceeded extends Error {}

/** The decrypted event without `header.token` (verified already; never stored). */
function withoutHeaderToken(json: unknown): unknown {
  if (!json || typeof json !== "object" || Array.isArray(json)) return json;
  const record = json as Record<string, unknown>;
  const header = record.header;
  if (!header || typeof header !== "object" || Array.isArray(header)) return json;
  const { token: _token, ...rest } = header as Record<string, unknown>;
  return { ...record, header: rest };
}

/**
 * What the inbox seals for an event (F4): the decrypted event without any
 * key the callback itself sent under FEISHU_INGRESS_RAFT_INTAKE_KEY (only the
 * bridge writes intake facts; Tenny and peng #72), then the bridge's own
 * intake facts under it, when that still fits the payload cap. When it does
 * not, the event is stored without them and the worker reads its audience as
 * unknown.
 */
export function feishuIngressStoredPlaintext(
  plaintext: string,
  raftAudience: "private" | "channel",
  maxBytes: number = FEISHU_INGRESS_PAYLOAD_MAX_BYTES,
): string {
  const { [FEISHU_INGRESS_RAFT_INTAKE_KEY]: _callbackOwn, ...event } = JSON.parse(plaintext) as Record<string, unknown>;
  const withIntake = JSON.stringify({ ...event, [FEISHU_INGRESS_RAFT_INTAKE_KEY]: { raft_audience: raftAudience } });
  return Buffer.byteLength(withIntake, "utf8") <= maxBytes ? withIntake : JSON.stringify(event);
}

/** A failure's class name and SQLSTATE (from it or its causes), never its message. */
function failureOf(error: unknown): { name: string; sqlstate: string | null } {
  const name = error instanceof Error && /^[A-Za-z][A-Za-z0-9_]{0,63}$/u.test(error.name) ? error.name : "unknown";
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current && typeof current === "object"; depth += 1) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === "string" && /^[0-9A-Z]{5}$/u.test(code)) return { name, sqlstate: code };
    current = (current as { cause?: unknown }).cause;
  }
  return { name, sqlstate: null };
}

async function withDeadline<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new DeadlineExceeded()), ms);
  });
  // The work may still settle after the deadline answered; its rejection is not unhandled.
  work.catch(() => undefined);
  try {
    return await Promise.race([work, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/** The inbox's own identity keys: a violation of one means the same event or message committed first. */
const DUPLICATE_KEYS = new Set(["uq_feishu_ingress_event", "uq_feishu_ingress_message"]);

/** Whether `error` is a unique violation of one of DUPLICATE_KEYS (any other 23505 stays a failure). */
function isDuplicateKeyViolation(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current && typeof current === "object"; depth += 1) {
    const { code, constraint } = current as { code?: unknown; constraint?: unknown };
    if (code === "23505") return typeof constraint === "string" && DUPLICATE_KEYS.has(constraint);
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

export function createFeishuIngressHandler(dependencies: FeishuIngressDependencies): FeishuIngressHandler {
  const { db, limiter } = dependencies;
  const nowMs = dependencies.nowMs ?? Date.now;
  const deadlineMs = dependencies.responseDeadlineMs ?? FEISHU_INGRESS_RESPONSE_DEADLINE_MS;
  const log = dependencies.log ?? ((line: string) => console.warn(line));

  const finish = (result: FeishuIngressResult, registrationId: string | null, failure?: { name: string; sqlstate: string | null }): FeishuIngressResult => {
    feishuIngressTotal.inc({ provider: "feishu", outcome: result.outcome });
    if (result.status !== 200) {
      // Never an error message (it can carry query parameters): the class name and SQLSTATE only.
      const detail = failure ? ` error=${failure.name}${failure.sqlstate ? ` sqlstate=${failure.sqlstate}` : ""}` : "";
      log(`[feishu-ingress] status=${result.status} reason=${result.outcome}${registrationId ? ` registration=${registrationId}` : ""}${detail}`);
    }
    return result;
  };
  const answer = (status: FeishuIngressResult["status"], body: string, outcome: FeishuIngressOutcome, retryAfterSeconds?: number): FeishuIngressResult =>
    retryAfterSeconds === undefined ? { status, body, outcome } : { status, body, outcome, retryAfterSeconds };
  const refusedByLimiter = (admission: { reason: "rate_limited"; retryAfterSeconds: number } | { reason: "limiter_unavailable" }) =>
    admission.reason === "rate_limited"
      ? answer(429, FEISHU_INGRESS_RATE_LIMITED, "rate_limited", admission.retryAfterSeconds)
      : answer(503, FEISHU_INGRESS_UNAVAILABLE, "limiter_unavailable");

  /** 2.2 step 2: the endpoint's authority, or null for anything that answers 404. */
  const loadAuthority = async (endpointId: string): Promise<IngressAuthority | null | "secrets_unreadable"> => {
    const rows = await db.select({
      endpoint: externalAppIngressEndpoints,
      registration: externalAppRegistrations,
    }).from(externalAppIngressEndpoints)
      .innerJoin(externalAppRegistrations, eq(externalAppRegistrations.id, externalAppIngressEndpoints.registrationId))
      .where(and(
        eq(externalAppIngressEndpoints.id, endpointId),
        eq(externalAppIngressEndpoints.state, "active"),
        eq(externalAppRegistrations.provider, "feishu"),
        eq(externalAppRegistrations.state, "active"),
      ))
      .limit(1);
    const row = rows[0];
    if (!row || !row.registration.ownerServerId) return null;
    const registration = row.registration;
    const ownerServerId = registration.ownerServerId!;
    const [secrets, installs] = await Promise.all([
      db.select().from(externalAppRegistrationSecrets).where(and(
        eq(externalAppRegistrationSecrets.registrationId, registration.id),
        inArray(externalAppRegistrationSecrets.purpose, ["feishu_encrypt_key", "feishu_verification_token"]),
        isNull(externalAppRegistrationSecrets.revokedAt),
      )),
      db.select({ id: externalAppInstalls.id, tenantKey: externalAppInstalls.providerAuthorityId, connectionEpoch: externalAppInstalls.connectionEpoch })
        .from(externalAppInstalls).where(and(
          eq(externalAppInstalls.registrationId, registration.id),
          eq(externalAppInstalls.provider, "feishu"),
          inArray(externalAppInstalls.state, ["active", "reauth_required"]),
        )).limit(2),
    ]);
    const encryptKeyRow = secrets.find((secret) => secret.purpose === "feishu_encrypt_key");
    const tokenRow = secrets.find((secret) => secret.purpose === "feishu_verification_token");
    // A self-built app lives in one tenant: exactly one live install.
    if (!encryptKeyRow || !tokenRow || installs.length !== 1) return null;
    if (!(await dependencies.isLaunchEnabled(ownerServerId))) return null;
    const cipher = dependencies.cipher!;
    const open = (secret: typeof encryptKeyRow, purpose: "feishu_encrypt_key" | "feishu_verification_token") => cipher.open({
      registrationId: registration.id,
      ownerServerId,
      providerAppId: registration.providerAppId,
      secretPurpose: purpose,
      secretRevision: secret.secretRevision,
    }, secret);
    const encryptKey = open(encryptKeyRow, "feishu_encrypt_key");
    const verificationToken = open(tokenRow, "feishu_verification_token");
    if (encryptKey === null || verificationToken === null) return "secrets_unreadable";
    return {
      endpointId: row.endpoint.id,
      endpointRevision: row.endpoint.endpointRevision,
      signingSecretRevision: row.endpoint.signingSecretRevision,
      environment: row.endpoint.environment,
      urlVerifiedAt: row.endpoint.urlVerifiedAt,
      registrationId: registration.id,
      ownerServerId,
      providerAppId: registration.providerAppId,
      installId: installs[0]!.id,
      installConnectionEpoch: installs[0]!.connectionEpoch,
      tenantKey: installs[0]!.tenantKey,
      encryptKeyRowId: encryptKeyRow.id,
      encryptKeyRevision: encryptKeyRow.secretRevision,
      encryptKey,
      tokenRowId: tokenRow.id,
      tokenRevision: tokenRow.secretRevision,
      verificationToken,
    };
  };

  /**
   * Record that this endpoint answered with the current credentials: only
   * while unset (an unsigned challenge has no timestamp, so a replayed one
   * must not move it), and only if the Encrypt Key and Verification Token
   * rows this request was checked with are still the current ones (replacing
   * either clears the proof, feishuBridgeControlPlane.ts replaceCredentials),
   * so a late request checked with the old credentials cannot prove the new.
   */
  const markVerified = async (authority: IngressAuthority) => {
    if (authority.urlVerifiedAt) return;
    const current = (rowId: string, revision: number) => sql`EXISTS (SELECT 1 FROM ${externalAppRegistrationSecrets} s
      WHERE s.id = ${rowId} AND s.registration_id = ${authority.registrationId}
        AND s.secret_revision = ${revision} AND s.revoked_at IS NULL)`;
    await db.update(externalAppIngressEndpoints).set({ urlVerifiedAt: new Date(nowMs()) }).where(and(
      eq(externalAppIngressEndpoints.id, authority.endpointId),
      eq(externalAppIngressEndpoints.state, "active"),
      isNull(externalAppIngressEndpoints.urlVerifiedAt),
      current(authority.encryptKeyRowId, authority.encryptKeyRevision),
      current(authority.tokenRowId, authority.tokenRevision),
    ));
  };

  /** 2.3 / B2: answer the challenge; the only side effect is the first url_verified_at. */
  const answerChallenge = async (authority: IngressAuthority, challenge: string): Promise<FeishuIngressResult> => {
    await markVerified(authority);
    return answer(200, JSON.stringify({ challenge }), "url_verified");
  };

  const discardReceipt = async (
    executor: Database | DatabaseTransaction,
    authority: IngressAuthority,
    input: { eventId: string; reason: "unsupported_event" | "conversation_unpaired" | "provider_loop_suppressed"; rawDigest: string },
  ) => {
    // 2.2: event id, reason and the request's digest only; never the chat or the sender.
    await executor.insert(externalIngressDiscardReceipts).values({
      provider: "feishu",
      environment: authority.environment,
      appRegistrationId: authority.registrationId,
      endpointId: authority.endpointId,
      endpointRevision: authority.endpointRevision,
      signingSecretRevision: authority.encryptKeyRevision,
      providerAuthorityId: authority.tenantKey,
      providerConversationId: null,
      providerEventId: input.eventId,
      outcomeReason: input.reason,
      payloadDigest: input.rawDigest,
      receivedAt: new Date(nowMs()),
    });
  };

  /**
   * The authority this request was verified with, still current, held for the
   * rest of the transaction (peng #71 7fe37723): the registration, the install
   * and the secret and endpoint rows FOR SHARE, in the order disconnect and
   * replace-credentials lock them FOR UPDATE (registration, install, secrets,
   * endpoint), so neither can commit between this check and this transaction's
   * write: a callback in flight when a disconnect, a credential replacement or a
   * reconnect commits either finishes first (and the disconnect's cleanup then
   * sees its row) or finds the authority changed and writes nothing.
   */
  const lockCurrentAuthority = async (tx: DatabaseTransaction, authority: IngressAuthority): Promise<boolean> => {
    const [registration] = await tx.select({ id: externalAppRegistrations.id }).from(externalAppRegistrations).where(and(
      eq(externalAppRegistrations.id, authority.registrationId),
      eq(externalAppRegistrations.provider, "feishu"),
      eq(externalAppRegistrations.state, "active"),
      eq(externalAppRegistrations.ownerServerId, authority.ownerServerId),
    )).for("share").limit(1);
    if (!registration) return false;
    const [install] = await tx.select({ id: externalAppInstalls.id }).from(externalAppInstalls).where(and(
      eq(externalAppInstalls.id, authority.installId),
      eq(externalAppInstalls.registrationId, authority.registrationId),
      inArray(externalAppInstalls.state, ["active", "reauth_required"]),
      eq(externalAppInstalls.connectionEpoch, authority.installConnectionEpoch),
      eq(externalAppInstalls.providerAuthorityId, authority.tenantKey),
    )).for("share").limit(1);
    if (!install) return false;
    const secrets = await tx.select({ id: externalAppRegistrationSecrets.id }).from(externalAppRegistrationSecrets).where(and(
      eq(externalAppRegistrationSecrets.registrationId, authority.registrationId),
      isNull(externalAppRegistrationSecrets.revokedAt),
      sql`((${externalAppRegistrationSecrets.id} = ${authority.encryptKeyRowId} AND ${externalAppRegistrationSecrets.secretRevision} = ${authority.encryptKeyRevision})
        OR (${externalAppRegistrationSecrets.id} = ${authority.tokenRowId} AND ${externalAppRegistrationSecrets.secretRevision} = ${authority.tokenRevision}))`,
    )).for("share");
    if (secrets.length !== 2) return false;
    const [endpoint] = await tx.select({ id: externalAppIngressEndpoints.id }).from(externalAppIngressEndpoints).where(and(
      eq(externalAppIngressEndpoints.id, authority.endpointId),
      eq(externalAppIngressEndpoints.registrationId, authority.registrationId),
      eq(externalAppIngressEndpoints.state, "active"),
      eq(externalAppIngressEndpoints.endpointRevision, authority.endpointRevision),
      eq(externalAppIngressEndpoints.signingSecretRevision, authority.signingSecretRevision),
    )).for("share").limit(1);
    return Boolean(endpoint);
  };

  /** A5: an unsupported event's receipt, written only while the verified authority is current. */
  const discardUnsupported = async (authority: IngressAuthority, eventId: string, rawDigest: string): Promise<"discarded_unsupported" | "authority_changed"> =>
    db.transaction(async (tx) => {
      if (!(await lockCurrentAuthority(tx, authority))) return "authority_changed";
      await discardReceipt(tx, authority, { eventId, reason: "unsupported_event", rawDigest });
      return "discarded_unsupported";
    });

  /**
   * The group a reacted-to message is in (a reaction event names no chat): the group its Raft link records
   * (a message the bridge sent or committed), else the group its received event was stored for (received, not
   * committed yet; not one it dropped). Null when the bridge has no such message, or when its links disagree on the
   * group. A reaction that comes before its message's callback is stored (that callback refused and retried later)
   * is not kept either: nothing names its group yet.
   */
  const reactionChat = async (tx: DatabaseTransaction, authority: IngressAuthority, messageId: string): Promise<string | null> => {
    const links = await tx.selectDistinct({ chatId: externalMessageLinks.providerConversationId }).from(externalMessageLinks).where(and(
      eq(externalMessageLinks.provider, "feishu"),
      eq(externalMessageLinks.installId, authority.installId),
      eq(externalMessageLinks.providerAuthorityId, authority.tenantKey),
      eq(externalMessageLinks.providerMessageId, messageId),
    )).limit(2);
    if (links.length > 0) return links.length === 1 ? links[0]!.chatId : null;
    const [received] = await tx.select({ chatId: feishuIngressEvents.chatId }).from(feishuIngressEvents).where(and(
      eq(feishuIngressEvents.registrationId, authority.registrationId),
      eq(feishuIngressEvents.providerMessageId, messageId),
      // A message the worker dropped (another app's, too large) never gets a link: its reactions are not kept.
      inArray(feishuIngressEvents.state, ["queued", "processing", "handed_off", "completed"]),
    )).limit(1);
    return received?.chatId ?? null;
  };

  /** 2.2 A6-A7 in one transaction (4.1): authority, dedupe, pairing check, partition lock, position, sealed payload. */
  const store = async (
    authority: IngressAuthority,
    event: Exclude<FeishuEvent, { kind: "unsupported" }>,
    plaintext: string,
    rawDigest: string,
  ): Promise<"accepted" | "duplicate" | "discarded_unpaired" | "discarded_app_reaction" | "discarded_reaction_target_unknown" | "authority_changed"> => {
    const cipher = dependencies.cipher!;
    const eventId = event.header.eventId;
    const isMessage = event.kind === "message_received";
    // A reaction is kept in its chat's order like a message; its message id stays in the sealed event only (the
    // inbox's message id is the received message's own identity).
    const ordered = isMessage || event.kind === "reaction";
    const messageId = isMessage ? event.message.messageId : null;
    const rootId = isMessage ? event.message.rootId : null;
    /**
     * Seen before: in the inbox, compacted into the dedupe table (the same keys either way), or already
     * discarded (a receipt for this event id, kept 7 days): a redelivery keeps the first disposition, so an
     * event discarded while its chat was unpaired is not queued into a pair made since (peng #71 e90c896a).
     */
    const seen = async (tx: DatabaseTransaction) => {
      const [discarded] = await tx.select({ one: sql<number>`1` }).from(externalIngressDiscardReceipts).where(and(
        eq(externalIngressDiscardReceipts.provider, "feishu"),
        eq(externalIngressDiscardReceipts.appRegistrationId, authority.registrationId),
        eq(externalIngressDiscardReceipts.providerEventId, eventId),
      )).limit(1);
      if (discarded) return true;
      const [inbox] = await tx.select({ one: sql<number>`1` }).from(feishuIngressEvents).where(and(
        eq(feishuIngressEvents.registrationId, authority.registrationId),
        messageId
          ? sql`(${feishuIngressEvents.eventId} = ${eventId} OR ${feishuIngressEvents.providerMessageId} = ${messageId})`
          : eq(feishuIngressEvents.eventId, eventId),
      )).limit(1);
      if (inbox) return true;
      const [compacted] = await tx.select({ one: sql<number>`1` }).from(feishuIngressDedupe).where(and(
        eq(feishuIngressDedupe.registrationId, authority.registrationId),
        messageId
          ? sql`(${feishuIngressDedupe.eventId} = ${eventId} OR ${feishuIngressDedupe.providerMessageId} = ${messageId})`
          : eq(feishuIngressDedupe.eventId, eventId),
      )).limit(1);
      return Boolean(compacted);
    };
    try {
      return await db.transaction(async (tx) => {
        if (!(await lockCurrentAuthority(tx, authority))) return "authority_changed";
        // One event at a time (peng #71 14f30e49): the unpaired path (a receipt) and the paired path (a row
        // under the chat's partition lock) write different tables, so without this a retry overlapping the
        // first delivery's commit and a new pair could pass both checks. A retry now waits for the first
        // delivery's commit and then sees its receipt or its row.
        await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`feishu_ingress_event:${authority.registrationId}:${eventId}`}, 0))`);
        if (await seen(tx)) return "duplicate";
        // Feishu reactions in Raft (③): a person's only; an app's (the bot's own Raft reactions) is not shown.
        if (event.kind === "reaction" && event.reaction.operatorType !== "user") {
          await discardReceipt(tx, authority, { eventId, reason: "provider_loop_suppressed", rawDigest });
          return "discarded_app_reaction";
        }
        const chatId = event.kind === "message_received" ? event.message.chatId
          : event.kind === "reaction" ? await reactionChat(tx, authority, event.reaction.messageId)
          : event.chat.chatId;
        if (chatId === null) {
          // No paired group the bridge knows has this message: as for an unpaired group's event.
          await discardReceipt(tx, authority, { eventId, reason: "conversation_unpaired", rawDigest });
          return "discarded_reaction_target_unknown";
        }
        // A6: messages and reactions need an active or paused pair; lifecycle events any pair not revoked. The
        // binding row is held FOR SHARE (after the install, as unpair / pause / resume and disconnect order theirs),
        // so a re-pair or pause cannot commit before this row records the binding and epochs it read.
        const [binding] = await tx.select({
          id: externalChannelBindings.id,
          channelId: externalChannelBindings.channelId,
          connectionEpoch: externalChannelBindings.connectionEpoch,
          bindingEpoch: externalChannelBindings.bindingEpoch,
        }).from(externalChannelBindings).where(and(
          eq(externalChannelBindings.registrationId, authority.registrationId),
          eq(externalChannelBindings.installId, authority.installId),
          eq(externalChannelBindings.providerConversationId, chatId),
          eq(externalChannelBindings.providerConversationKind, "feishu_group"),
          eq(externalChannelBindings.connectionEpoch, authority.installConnectionEpoch),
          inArray(externalChannelBindings.state, ordered ? ["active", "paused"] : ["active", "paused", "quarantined"]),
        )).for("share").limit(1);
        if (!binding) {
          await discardReceipt(tx, authority, { eventId, reason: "conversation_unpaired", rawDigest });
          return "discarded_unpaired";
        }
        // The chat's partition row, locked: the retention compaction holds the same lock while it moves this
        // chat's rows into the dedupe table, so the check below and a compaction never interleave.
        const at = new Date(nowMs());
        await tx.insert(feishuIngressPartitions).values({ registrationId: authority.registrationId, chatId, createdAt: at, updatedAt: at })
          .onConflictDoNothing({ target: [feishuIngressPartitions.registrationId, feishuIngressPartitions.chatId] });
        const [partition] = await tx.select({ id: feishuIngressPartitions.id, lastPosition: feishuIngressPartitions.lastPosition })
          .from(feishuIngressPartitions)
          .where(and(eq(feishuIngressPartitions.registrationId, authority.registrationId), eq(feishuIngressPartitions.chatId, chatId)))
          .for("update").limit(1);
        if (await seen(tx)) return "duplicate";
        const position = partition!.lastPosition + 1;
        await tx.update(feishuIngressPartitions).set({ lastPosition: position, updatedAt: at })
          .where(eq(feishuIngressPartitions.id, partition!.id));
        // The paired Raft channel's audience when Feishu's callback was accepted (F4, peng #72): sealed with the
        // event, so a reply that ends up top-level much later is never put before a wider audience than this.
        // A payload with no room for it is stored without it, and is then treated as of unknown audience.
        const [raftChannel] = await tx.select({ type: channels.type }).from(channels).where(eq(channels.id, binding.channelId)).limit(1);
        const sealed = cipher.sealIngressPayload({ registrationId: authority.registrationId, eventId },
          feishuIngressStoredPlaintext(plaintext, raftChannel?.type === "private" ? "private" : "channel"));
        await tx.insert(feishuIngressEvents).values({
          registrationId: authority.registrationId,
          eventId,
          eventType: event.header.eventType,
          providerMessageId: messageId,
          providerRootId: rootId,
          chatId,
          partitionId: partition!.id,
          position,
          bindingId: binding.id,
          raftChannelId: binding.channelId,
          connectionEpoch: binding.connectionEpoch,
          bindingEpoch: binding.bindingEpoch,
          rawDigest,
          encryptedPayload: sealed.encryptedPayload,
          envelopeKeyId: sealed.envelopeKeyId,
          state: "queued",
          nextAttemptAt: at,
          receivedAt: at,
          updatedAt: at,
        });
        return "accepted";
      });
    } catch (error) {
      // A concurrent delivery of the same event or message committed first.
      if (isDuplicateKeyViolation(error)) return "duplicate";
      throw error;
    }
  };

  const handle = async (
    request: FeishuIngressRequest,
    /** Set as soon as the registration is known, so a deadline or failure line can name it. */
    known: { registrationId: string | null },
  ): Promise<{ result: FeishuIngressResult; registrationId: string | null }> => {
    const none = (result: FeishuIngressResult) => ({ result, registrationId: null });
    if (!dependencies.cipher) return none(answer(503, FEISHU_INGRESS_UNAVAILABLE, "runtime_unavailable"));
    const timestamp = header(request.headers, "x-lark-request-timestamp");
    const nonce = header(request.headers, "x-lark-request-nonce");
    const signature = header(request.headers, "x-lark-signature");
    const signed = timestamp !== null && nonce !== null && signature !== null;
    const endpointId = UUID.test(request.endpointId) ? request.endpointId : null;

    /**
     * Count a signed request that failed before verification against the per-IP failure budget (not the unsigned
     * one, so Feishu's signed 404s to removed endpoints never 429 a url_verification); a refusal answers instead.
     */
    const countThen = async (otherwise: FeishuIngressResult) => {
      const admission = await limiter.countSignedFailure({ ip: request.clientIp });
      return admission.admitted ? otherwise : refusedByLimiter(admission);
    };
    const notFound = answer(404, FEISHU_INGRESS_NOT_FOUND, "not_found");

    // Step 1. B is counted (its own per-IP and per-endpoint windows) before anything is read, so each of its failures
    // counts; an unsigned 404 is counted here only.
    if (!signed) {
      const admission = await limiter.countUnsigned({ ip: request.clientIp, endpointId });
      if (!admission.admitted) return none(refusedByLimiter(admission));
    }
    if (!endpointId) return none(signed ? await countThen(notFound) : notFound);

    // Step 2.
    const authority = await loadAuthority(endpointId);
    if (authority === "secrets_unreadable") return none(answer(503, FEISHU_INGRESS_UNAVAILABLE, "runtime_unavailable"));
    if (!authority) return none(signed ? await countThen(notFound) : notFound);
    const registrationId = authority.registrationId;
    known.registrationId = registrationId;
    const done = (result: FeishuIngressResult) => ({ result, registrationId });
    const rawBody = request.rawBody;

    if (!signed) {
      // B: one answer for every failure, whatever failed.
      const rejected = answer(401, FEISHU_INGRESS_REJECTED, "unsigned_rejected");
      if (!rawBody) return done(rejected);
      const envelope = parseFeishuEncryptedBody(rawBody);
      if (!envelope.ok) return done(rejected);
      const decrypted = decryptFeishuPayload(envelope.encrypt, authority.encryptKey);
      if (!decrypted.ok) return done(rejected);
      const parsed = parseFeishuCallback(decrypted.json);
      if (parsed.kind !== "url_verification") return done(rejected);
      if (!feishuSecretEquals(parsed.token, authority.verificationToken)) return done(rejected);
      return done(await answerChallenge(authority, parsed.challenge));
    }

    // Step 3 (signed): the body is exactly {"encrypt": string}. Not yet authenticated: counts in the IP's failure window.
    const envelope = rawBody ? parseFeishuEncryptedBody(rawBody) : null;
    if (!rawBody || !envelope?.ok) return done(await countThen(answer(400, FEISHU_INGRESS_INVALID, "body_invalid")));
    // A1, A2: a failure counts in the IP's failure window, like a signed 404.
    const clock = checkFeishuRequestTimestamp({
      timestamp: timestamp!,
      nowMs: nowMs(),
      ...(dependencies.pastSkewSeconds !== undefined ? { pastSkewSeconds: dependencies.pastSkewSeconds } : {}),
    });
    if (!clock.ok) return done(await countThen(answer(401, FEISHU_INGRESS_REJECTED, "timestamp_invalid")));
    if (!verifyFeishuSignature({ timestamp: timestamp!, nonce: nonce!, signature: signature!, encryptKey: authority.encryptKey, rawBody })) {
      return done(await countThen(answer(401, FEISHU_INGRESS_REJECTED, "signature_invalid")));
    }
    // Verified: only now does the request spend the endpoint's budget (in process; never Redis).
    const admission = limiter.takeVerified(authority.endpointId);
    if (!admission.admitted) return done(refusedByLimiter(admission));
    // A3.
    const decrypted = decryptFeishuPayload(envelope.encrypt, authority.encryptKey);
    if (!decrypted.ok) return done(answer(400, FEISHU_INGRESS_INVALID, "decrypt_failed"));
    // A4.
    const parsed = parseFeishuCallback(decrypted.json);
    if (parsed.kind === "url_verification") {
      if (!feishuSecretEquals(parsed.token, authority.verificationToken)) return done(answer(401, FEISHU_INGRESS_REJECTED, "header_mismatch"));
      return done(await answerChallenge(authority, parsed.challenge));
    }
    const eventHeader = parsed.kind === "event" ? parsed.event.header : parsed.header;
    if (!eventHeader) return done(answer(401, FEISHU_INGRESS_REJECTED, "header_mismatch"));
    const expected = { verificationToken: authority.verificationToken, appId: authority.providerAppId, tenantKey: authority.tenantKey };
    if (!checkFeishuEventHeader(eventHeader, expected).ok) return done(answer(401, FEISHU_INGRESS_REJECTED, "header_mismatch"));
    // A4 also requires `schema == "2.0"` and a whole envelope: only a body malformed under a good envelope is 400.
    if (parsed.kind === "malformed") {
      return done(parsed.reason === "event_body_malformed"
        ? answer(400, FEISHU_INGRESS_INVALID, "event_malformed")
        : answer(401, FEISHU_INGRESS_REJECTED, "header_mismatch"));
    }
    const rawDigest = sha256Hex(rawBody);
    // A5.
    if (parsed.event.kind === "unsupported") {
      const discarded = await discardUnsupported(authority, eventHeader.eventId, rawDigest);
      if (discarded === "authority_changed") return done(answer(401, FEISHU_INGRESS_REJECTED, "authority_changed"));
      await markVerified(authority);
      return done(answer(200, FEISHU_INGRESS_ACCEPTED, "discarded_unsupported"));
    }
    // A6-A8.
    // Tenny (#71 2d089978): the Verification Token is never stored, not even sealed. The rest of the event is.
    const stored = await store(authority, parsed.event, JSON.stringify(withoutHeaderToken(decrypted.json)), rawDigest);
    // Disconnected, reconnected or credentials replaced while this request was being checked: nothing written.
    if (stored === "authority_changed") return done(answer(401, FEISHU_INGRESS_REJECTED, "authority_changed"));
    // A signed event Feishu sent with these credentials proves the callback as well as a challenge does.
    await markVerified(authority);
    return done(answer(200, FEISHU_INGRESS_ACCEPTED, stored));
  };

  return async (request) => {
    const known: { registrationId: string | null } = { registrationId: null };
    try {
      const outcome = await withDeadline(handle(request, known), deadlineMs);
      return finish(outcome.result, outcome.registrationId);
    } catch (error) {
      // A8: Feishu retries; a commit that lands after the deadline is deduplicated then.
      if (error instanceof DeadlineExceeded) return finish(answer(503, FEISHU_INGRESS_UNAVAILABLE, "deadline_exceeded"), known.registrationId);
      return finish(answer(503, FEISHU_INGRESS_UNAVAILABLE, "store_failed"), known.registrationId, failureOf(error));
    }
  };
}
