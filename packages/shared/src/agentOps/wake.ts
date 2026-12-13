// Wake-up signals for External Agents.
//
// A push notice (`raft-agent-inbox-notice.v1`) is a content-free wake-up:
// Raft POSTs it to the registered webhook, signed twice with the same key:
// Standard Webhooks headers (`webhook-id`, `webhook-timestamp`,
// `webhook-signature`, see ../standardWebhooks) and the older
// `x-raft-signature-256` (HMAC-SHA256 over the raw body), still sent. It
// carries no message bodies and acknowledges nothing; the agent pulls its
// inbox itself. Notices are idempotent wake-ups by design: a replay costs at
// most one extra pull, so verification checks the signature and the schema,
// and deliberately applies no time window (clock skew would drop real
// wake-ups, which costs far more than a replay).
//
// Runtime-neutral on purpose: WebCrypto only (Cloudflare Workers, Node ≥ 20,
// Deno, Bun), raw bytes in, no `node:crypto`, no filesystem.

import type { AgentApiClient } from "../agentApiClient";
import type { AgentApiPushWebhookStatusResponse } from "../agentApiContract";
import {
  STANDARD_WEBHOOK_ID_HEADER,
  STANDARD_WEBHOOK_SECRET_PREFIX,
  STANDARD_WEBHOOK_SIGNATURE_HEADER,
  STANDARD_WEBHOOK_TIMESTAMP_HEADER,
  standardWebhookBase64ToBytes,
} from "../standardWebhooks";
import { failureFromClientResult, type RaftOutcome } from "./outcome";

export const RAFT_INBOX_NOTICE_SCHEMA = "raft-agent-inbox-notice.v1" as const;
export const RAFT_NOTICE_SIGNATURE_HEADER = "x-raft-signature-256" as const;
export const RAFT_NOTICE_DELIVERY_ID_HEADER = "x-raft-delivery-id" as const;

export type RaftNoticeFlag = "mention" | "non_member_mention" | "thread" | "dm" | "task";

export interface RaftNoticeTarget {
  /** Canonical reply target for the conversation. */
  target: string;
  channelId: string | null;
  channelType: string | null;
  pendingCount: number;
  firstPendingMsgId: string | null;
  latestMsgId: string | null;
  /**
   * Seq of the latest pending message, a decimal string; null on older Servers
   * and for app events. Pass `channelId:latestSeq` as `/events` `wait_for`.
   */
  latestSeq: string | null;
  latestSenderName: string | null;
  latestSenderType: "human" | "agent" | "system" | "third_party_app" | null;
  /** `latestSenderName` is not a live account's own handle (a deleted agent, a retired person): text, never a handle. Only ever `true`; absent otherwise and from an older Server. */
  latestSenderNoCurrentHandle?: true;
  flags: RaftNoticeFlag[];
  /** True when any flag is a personal mention. */
  mentionsYou: boolean;
}

export interface RaftInboxNotice {
  noticeId: string;
  /** Header delivery id; equals `noticeId` on current Servers. */
  deliveryId: string | null;
  recipientAgentId: string;
  occurredAt: string;
  /** The same "Inbox update" summary text a managed agent gets. */
  text: string;
  targets: RaftNoticeTarget[];
}

export type VerifyNoticeRejection =
  | "missing_signature"
  | "bad_signature"
  | "invalid_body"
  | "unsupported_schema";

export type VerifyNoticeResult =
  | { ok: true; notice: RaftInboxNotice }
  | { ok: false; reason: VerifyNoticeRejection; message: string };

export interface VerifyNoticeInput {
  /** Request headers; any object with `get(name)` (Fetch `Headers`) or a plain record. */
  headers: { get(name: string): string | null } | Record<string, string | string[] | undefined>;
  /** The raw request body bytes, exactly as received. */
  body: Uint8Array;
  /**
   * The secret given to `PUT /push-webhook`, as given or in its Standard
   * Webhooks form (`whsec_` + base64 of it); either verifies either header set.
   */
  secret: string;
}

function headerValue(headers: VerifyNoticeInput["headers"], name: string): string | null {
  if (typeof (headers as { get?: unknown }).get === "function") {
    return (headers as { get(name: string): string | null }).get(name);
  }
  const record = headers as Record<string, string | string[] | undefined>;
  const key = Object.keys(record).find((k) => k.toLowerCase() === name);
  const value = key ? record[key] : undefined;
  return Array.isArray(value) ? value[0] ?? null : value ?? null;
}

function hexToBytes(hex: string): Uint8Array | null {
  if (hex.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(hex)) return null;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i += 1) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

async function hmacSha256(key: Uint8Array, ...parts: Uint8Array[]): Promise<Uint8Array> {
  // Copy into fresh ArrayBuffers: WebCrypto's BufferSource excludes views over SharedArrayBuffer.
  const keyBytes = new Uint8Array(key.byteLength);
  keyBytes.set(key);
  const imported = await crypto.subtle.importKey("raw", keyBytes.buffer, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const bytes = new Uint8Array(parts.reduce((sum, part) => sum + part.byteLength, 0));
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.byteLength;
  }
  return new Uint8Array(await crypto.subtle.sign("HMAC", imported, bytes.buffer));
}

/**
 * The HMAC keys a secret may stand for. The registered secret's own UTF-8
 * bytes always; a `whsec_` secret also its base64-decoded bytes (the
 * Standard Webhooks form of the registered secret), first.
 */
function noticeKeys(secret: string): Uint8Array[] {
  const raw = new TextEncoder().encode(secret);
  if (!secret.startsWith(STANDARD_WEBHOOK_SECRET_PREFIX)) return [raw];
  const decoded = standardWebhookBase64ToBytes(secret.slice(STANDARD_WEBHOOK_SECRET_PREFIX.length));
  return decoded && decoded.byteLength > 0 ? [decoded, raw] : [raw];
}

type SignatureCheck = { ok: true; deliveryId: string | null } | { ok: false; reason: "missing_signature" | "bad_signature"; message: string };

/** `webhook-signature: v1,<base64>` (space-separated, any one may match) over `${id}.${timestamp}.${body}`. */
async function checkStandardSignature(input: VerifyNoticeInput, header: string): Promise<SignatureCheck> {
  const id = headerValue(input.headers, STANDARD_WEBHOOK_ID_HEADER)?.trim() ?? "";
  const timestamp = headerValue(input.headers, STANDARD_WEBHOOK_TIMESTAMP_HEADER)?.trim() ?? "";
  if (!id || !/^\d+$/.test(timestamp)) {
    return { ok: false, reason: "bad_signature", message: `${STANDARD_WEBHOOK_SIGNATURE_HEADER} needs ${STANDARD_WEBHOOK_ID_HEADER} and a numeric ${STANDARD_WEBHOOK_TIMESTAMP_HEADER}.` };
  }
  const presented = header.split(" ").flatMap((part) => {
    const [version, encoded] = part.split(",", 2);
    const bytes = version === "v1" && encoded ? standardWebhookBase64ToBytes(encoded) : null;
    return bytes ? [bytes] : [];
  });
  if (presented.length === 0) return { ok: false, reason: "bad_signature", message: "Signature header has no `v1,<base64>` entry." };
  const signed = new TextEncoder().encode(`${id}.${timestamp}.`);
  for (const key of noticeKeys(input.secret)) {
    const expected = await hmacSha256(key, signed, input.body);
    if (presented.some((given) => constantTimeEqual(given, expected))) return { ok: true, deliveryId: id };
  }
  return { ok: false, reason: "bad_signature", message: "Signature does not match the body." };
}

/** `x-raft-signature-256: sha256=<hex>` over the raw body. */
async function checkRaftSignature(input: VerifyNoticeInput): Promise<SignatureCheck> {
  const header = headerValue(input.headers, RAFT_NOTICE_SIGNATURE_HEADER)?.trim() ?? "";
  if (!header) {
    return { ok: false, reason: "missing_signature", message: `Missing ${STANDARD_WEBHOOK_SIGNATURE_HEADER} (or ${RAFT_NOTICE_SIGNATURE_HEADER}) header.` };
  }
  const presented = header.toLowerCase().startsWith("sha256=") ? hexToBytes(header.slice("sha256=".length)) : null;
  if (!presented) return { ok: false, reason: "bad_signature", message: "Signature header is not `sha256=<hex>`." };
  for (const key of noticeKeys(input.secret)) {
    if (constantTimeEqual(presented, await hmacSha256(key, input.body))) {
      return { ok: true, deliveryId: headerValue(input.headers, RAFT_NOTICE_DELIVERY_ID_HEADER) };
    }
  }
  return { ok: false, reason: "bad_signature", message: "Signature does not match the body." };
}

const SENDER_TYPES = new Set(["human", "agent", "system", "third_party_app"]);
const FLAGS = new Set<RaftNoticeFlag>(["mention", "non_member_mention", "thread", "dm", "task"]);

function parseNotice(value: unknown, deliveryId: string | null): RaftInboxNotice | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  if (typeof v.noticeId !== "string" || typeof v.recipientAgentId !== "string" || typeof v.occurredAt !== "string" || !Array.isArray(v.targets)) return null;
  const targets: RaftNoticeTarget[] = [];
  for (const raw of v.targets) {
    if (!raw || typeof raw !== "object") return null;
    const t = raw as Record<string, unknown>;
    if (typeof t.target !== "string") return null;
    const flags = Array.isArray(t.flags) ? t.flags.filter((f): f is RaftNoticeFlag => typeof f === "string" && FLAGS.has(f as RaftNoticeFlag)) : [];
    targets.push({
      target: t.target,
      channelId: typeof t.channelId === "string" ? t.channelId : null,
      channelType: typeof t.channelType === "string" ? t.channelType : null,
      pendingCount: typeof t.pendingCount === "number" ? t.pendingCount : 0,
      firstPendingMsgId: typeof t.firstPendingMsgId === "string" ? t.firstPendingMsgId : null,
      latestMsgId: typeof t.latestMsgId === "string" ? t.latestMsgId : null,
      latestSeq: typeof t.latestSeq === "string" && /^[0-9]+$/.test(t.latestSeq) ? t.latestSeq : null,
      latestSenderName: typeof t.latestSenderName === "string" ? t.latestSenderName : null,
      latestSenderType: typeof t.latestSenderType === "string" && SENDER_TYPES.has(t.latestSenderType)
        ? t.latestSenderType as RaftNoticeTarget["latestSenderType"]
        : null,
      ...(t.latestSenderNoCurrentHandle === true ? { latestSenderNoCurrentHandle: true as const } : {}),
      flags,
      mentionsYou: flags.includes("mention") || flags.includes("non_member_mention"),
    });
  }
  return {
    noticeId: v.noticeId,
    deliveryId,
    recipientAgentId: v.recipientAgentId,
    occurredAt: v.occurredAt,
    text: typeof v.text === "string" ? v.text : "",
    targets,
  };
}

/**
 * Verify and parse a push notice. Async, WebCrypto, raw bytes. Checks the
 * Standard Webhooks signature when the request has one (current Servers),
 * else `x-raft-signature-256` (older Servers). Never rejects on time, not
 * even on `webhook-timestamp`: treat every accepted notice as "pull your
 * inbox now".
 */
export async function verifyInboxNotice(input: VerifyNoticeInput): Promise<VerifyNoticeResult> {
  const standard = headerValue(input.headers, STANDARD_WEBHOOK_SIGNATURE_HEADER)?.trim() ?? "";
  const signature = standard ? await checkStandardSignature(input, standard) : await checkRaftSignature(input);
  if (!signature.ok) return { ok: false, reason: signature.reason, message: signature.message };

  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(input.body));
  } catch {
    return { ok: false, reason: "invalid_body", message: "Body is not JSON." };
  }
  const schema = parsed && typeof parsed === "object" ? (parsed as { schema?: unknown }).schema : undefined;
  if (schema !== RAFT_INBOX_NOTICE_SCHEMA) {
    return { ok: false, reason: "unsupported_schema", message: `Expected schema ${RAFT_INBOX_NOTICE_SCHEMA}.` };
  }
  const notice = parseNotice(parsed, signature.deliveryId);
  if (!notice) return { ok: false, reason: "invalid_body", message: "Notice body does not match the contract." };
  return { ok: true, notice };
}

// ── webhook registration ─────────────────────────────────────────────────

export type RaftWebhookStatus = AgentApiPushWebhookStatusResponse;

function statusText(status: RaftWebhookStatus): string {
  if (!status.registered) return "Push webhook: not registered.";
  return `Push webhook: ${status.url ?? "(url hidden)"} · ${status.enabled ? "enabled" : `disabled (${status.disabledReason ?? "unknown"})`}`
    + `${status.lastDeliveryAt ? ` · last delivery ${status.lastDeliveryAt}` : ""}`
    + `${status.consecutiveFailures > 0 ? ` · ${status.consecutiveFailures} consecutive failures` : ""}`;
}

export async function webhookStatus(client: Pick<AgentApiClient, "pushWebhook">): Promise<RaftOutcome<RaftWebhookStatus, "status">> {
  const result = await client.pushWebhook.status();
  if (!result.ok) return failureFromClientResult(result);
  return { ok: true, state: "status", data: result.data, next: null, text: statusText(result.data) };
}

export async function registerWebhook(
  client: Pick<AgentApiClient, "pushWebhook">,
  request: { url: string; secret: string },
): Promise<RaftOutcome<RaftWebhookStatus, "registered">> {
  const result = await client.pushWebhook.register({ url: request.url, secret: request.secret });
  if (!result.ok) return failureFromClientResult(result);
  return { ok: true, state: "registered", data: result.data, next: null, text: statusText(result.data) };
}

export async function unregisterWebhook(client: Pick<AgentApiClient, "pushWebhook">): Promise<RaftOutcome<null, "unregistered">> {
  const result = await client.pushWebhook.unregister();
  if (!result.ok) return failureFromClientResult(result);
  return { ok: true, state: "unregistered", data: null, next: null, text: "Push webhook: removed." };
}
