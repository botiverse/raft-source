/**
 * Feishu (飞书) event callback crypto: the request signature and the
 * AES-256-CBC payload, as pure functions (design "飞书 bridge MVP" v5, 2.2).
 * Nothing calls these yet: the callback route that uses them is a later PR
 * (F3), behind `feishu_bridge_v0`.
 *
 * Feishu's rules (加密与签名,
 * https://open.feishu.cn/document/ukTMukTMukTM/uYDNxYjL2QTM24iN0EjN/event-subscription-configure-/encrypt-key-encryption-configuration-case):
 * - Signature: hex sha256 of `X-Lark-Request-Timestamp + X-Lark-Request-Nonce
 *   + Encrypt Key + raw body`, compared with `X-Lark-Signature`.
 * - Payload: the body is `{"encrypt": base64}`; the AES key is
 *   `SHA256(Encrypt Key)`, the first 16 decoded bytes are the IV, the rest is
 *   AES-256-CBC with PKCS#7 padding.
 *
 * Where Feishu's own samples are lenient (Go keeps the text between the first
 * `{` and the last `}`, Java trims bytes <= 16 by hand) this module is strict:
 * canonical base64 only, whole blocks only, and the PKCS#7 padding must be
 * exactly right or the payload is refused. On the unsigned url_verification
 * path (2.2 B) the caller must still answer every failure here identically
 * (F3); the reason codes are for the signed path's logs and for tests.
 */
import { createDecipheriv, createHash, timingSafeEqual } from "node:crypto";

/** Upper bound for a decrypted payload (2.2 A3): text messages are at most 150 KB, plus the event envelope. */
export const FEISHU_MAX_DECRYPTED_PAYLOAD_BYTES = 512 * 1024;
/** Default allowed clock skew either way for `X-Lark-Request-Timestamp` (2.2 A1). */
export const FEISHU_SIGNATURE_DEFAULT_SKEW_SECONDS = 300;

const AES_BLOCK_BYTES = 16;
const SIGNATURE_HEX = /^[0-9a-f]{64}$/u;
const TIMESTAMP_SECONDS = /^[0-9]{1,12}$/u;
const STRICT_BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u;

/** The AES-256 key Feishu derives from an Encrypt Key: its SHA-256. */
export function feishuAesKey(encryptKey: string): Buffer {
  return createHash("sha256").update(encryptKey, "utf8").digest();
}

/** `X-Lark-Signature` for a request: hex sha256(timestamp + nonce + encryptKey + raw body). */
export function computeFeishuSignature(input: {
  timestamp: string;
  nonce: string;
  encryptKey: string;
  rawBody: Buffer;
}): string {
  return createHash("sha256")
    .update(Buffer.from(input.timestamp + input.nonce + input.encryptKey, "utf8"))
    .update(input.rawBody)
    .digest("hex");
}

/**
 * Whether `signature` is the request's signature. The comparison is
 * constant-time over the 32 digest bytes; a header that is not 64 lowercase
 * hex characters (what Feishu sends) is refused before comparing.
 */
export function verifyFeishuSignature(input: {
  timestamp: string;
  nonce: string;
  signature: string;
  encryptKey: string;
  rawBody: Buffer;
}): boolean {
  if (!SIGNATURE_HEX.test(input.signature)) return false;
  const expected = Buffer.from(computeFeishuSignature(input), "hex");
  const presented = Buffer.from(input.signature, "hex");
  return expected.length === presented.length && timingSafeEqual(expected, presented);
}

export type FeishuTimestampCheck =
  | { ok: true }
  | { ok: false; reason: "timestamp_malformed" | "timestamp_too_old" | "timestamp_in_future" };

/**
 * 2.2 A1: the future direction always allows at most `futureSkewSeconds`
 * (300); the past direction defaults to 300 and is widened only by the caller
 * once staging shows Feishu retries keep the original timestamp (8.5 item 11).
 */
export function checkFeishuRequestTimestamp(input: {
  timestamp: string;
  nowMs: number;
  pastSkewSeconds?: number;
  futureSkewSeconds?: number;
}): FeishuTimestampCheck {
  if (!TIMESTAMP_SECONDS.test(input.timestamp)) return { ok: false, reason: "timestamp_malformed" };
  const deltaSeconds = Math.floor(input.nowMs / 1000) - Number(input.timestamp);
  const past = input.pastSkewSeconds ?? FEISHU_SIGNATURE_DEFAULT_SKEW_SECONDS;
  const future = Math.min(input.futureSkewSeconds ?? FEISHU_SIGNATURE_DEFAULT_SKEW_SECONDS, FEISHU_SIGNATURE_DEFAULT_SKEW_SECONDS);
  if (deltaSeconds > past) return { ok: false, reason: "timestamp_too_old" };
  if (-deltaSeconds > future) return { ok: false, reason: "timestamp_in_future" };
  return { ok: true };
}

/**
 * Constant-time equality for two secret strings of any length (the
 * Verification Token): both sides are hashed first, so neither the length nor
 * the first differing byte shows in the time taken.
 */
export function feishuSecretEquals(presented: string, expected: string): boolean {
  const left = createHash("sha256").update(presented, "utf8").digest();
  const right = createHash("sha256").update(expected, "utf8").digest();
  return timingSafeEqual(left, right);
}

export type FeishuEncryptedBodyParse =
  | { ok: true; encrypt: string }
  | { ok: false; reason: "body_not_json" | "body_not_encrypted_envelope" };

/** 2.2 step 3: the callback body must be exactly `{"encrypt": string}`; nothing else is read. */
export function parseFeishuEncryptedBody(rawBody: Buffer): FeishuEncryptedBodyParse {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody.toString("utf8"));
  } catch {
    return { ok: false, reason: "body_not_json" };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, reason: "body_not_encrypted_envelope" };
  }
  const keys = Object.keys(parsed);
  const encrypt = (parsed as { encrypt?: unknown }).encrypt;
  if (keys.length !== 1 || keys[0] !== "encrypt" || typeof encrypt !== "string") {
    return { ok: false, reason: "body_not_encrypted_envelope" };
  }
  return { ok: true, encrypt };
}

export type FeishuDecryptFailureReason =
  | "ciphertext_not_base64"
  | "ciphertext_bad_length"
  | "ciphertext_too_large"
  | "padding_invalid"
  | "plaintext_not_utf8"
  | "plaintext_not_json";

export type FeishuDecryptTextResult =
  | { ok: true; plaintext: string }
  | { ok: false; reason: Exclude<FeishuDecryptFailureReason, "plaintext_not_json"> };

export type FeishuDecryptResult =
  | { ok: true; plaintext: string; json: unknown }
  | { ok: false; reason: FeishuDecryptFailureReason };

/** Strict PKCS#7: the last byte n is 1..16 and the last n bytes all equal n. Constant work over the final block. */
function strictPkcs7PaddingLength(plaintext: Buffer): number | null {
  if (plaintext.length === 0 || plaintext.length % AES_BLOCK_BYTES !== 0) return null;
  const padLength = plaintext[plaintext.length - 1]!;
  let bad = padLength === 0 || padLength > AES_BLOCK_BYTES ? 1 : 0;
  for (let index = 1; index <= AES_BLOCK_BYTES; index += 1) {
    const byte = plaintext[plaintext.length - index]!;
    // Only the bytes inside the claimed padding must equal padLength.
    const inPadding = index <= padLength ? 1 : 0;
    bad |= inPadding & (byte !== padLength ? 1 : 0);
  }
  return bad === 0 ? padLength : null;
}

/**
 * Decrypt `encrypt` with the Encrypt Key to UTF-8 text. Refuses
 * non-canonical base64, a length that is not IV + whole blocks (at least
 * one), a payload over FEISHU_MAX_DECRYPTED_PAYLOAD_BYTES, any PKCS#7 padding
 * error and invalid UTF-8.
 */
export function decryptFeishuCiphertext(encrypt: string, encryptKey: string): FeishuDecryptTextResult {
  if (!STRICT_BASE64.test(encrypt)) return { ok: false, reason: "ciphertext_not_base64" };
  // 4/3 of the largest allowed ciphertext (IV + plaintext + one padding block), checked before decoding.
  const maxCipherBytes = AES_BLOCK_BYTES + FEISHU_MAX_DECRYPTED_PAYLOAD_BYTES + AES_BLOCK_BYTES;
  if (encrypt.length > Math.ceil(maxCipherBytes / 3) * 4) return { ok: false, reason: "ciphertext_too_large" };
  const raw = Buffer.from(encrypt, "base64");
  if (raw.toString("base64") !== encrypt) return { ok: false, reason: "ciphertext_not_base64" };
  if (raw.length < 2 * AES_BLOCK_BYTES || (raw.length - AES_BLOCK_BYTES) % AES_BLOCK_BYTES !== 0) {
    return { ok: false, reason: "ciphertext_bad_length" };
  }
  const decipher = createDecipheriv("aes-256-cbc", feishuAesKey(encryptKey), raw.subarray(0, AES_BLOCK_BYTES));
  decipher.setAutoPadding(false);
  const padded = Buffer.concat([decipher.update(raw.subarray(AES_BLOCK_BYTES)), decipher.final()]);
  const padLength = strictPkcs7PaddingLength(padded);
  if (padLength === null) return { ok: false, reason: "padding_invalid" };
  const body = padded.subarray(0, padded.length - padLength);
  if (body.length > FEISHU_MAX_DECRYPTED_PAYLOAD_BYTES) return { ok: false, reason: "ciphertext_too_large" };
  let plaintext: string;
  try {
    plaintext = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(body);
  } catch {
    return { ok: false, reason: "plaintext_not_utf8" };
  }
  return { ok: true, plaintext };
}

/** 2.2 A3: decryptFeishuCiphertext, then the plaintext must be JSON. */
export function decryptFeishuPayload(encrypt: string, encryptKey: string): FeishuDecryptResult {
  const decrypted = decryptFeishuCiphertext(encrypt, encryptKey);
  if (!decrypted.ok) return decrypted;
  const { plaintext } = decrypted;
  let json: unknown;
  try {
    json = JSON.parse(plaintext);
  } catch {
    return { ok: false, reason: "plaintext_not_json" };
  }
  return { ok: true, plaintext, json };
}
