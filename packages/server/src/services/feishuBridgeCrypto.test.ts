import { createCipheriv, createHash } from "node:crypto";
import { readFileSync } from "node:fs";

import { describe, expect, test } from "vitest";

import {
  checkFeishuRequestTimestamp,
  computeFeishuSignature,
  decryptFeishuCiphertext,
  decryptFeishuPayload,
  FEISHU_MAX_DECRYPTED_PAYLOAD_BYTES,
  feishuSecretEquals,
  parseFeishuEncryptedBody,
  verifyFeishuSignature,
} from "./feishuBridgeCrypto";
import { encryptFeishuPayload } from "./feishuBridgeFakeServer.testkit";

const KEY = "test key";
const IV = Buffer.alloc(16, 7);

/** Encrypts raw bytes with no padding added: the test supplies its own (bad) padding. */
function encryptRawBlocks(padded: Buffer, key = KEY): string {
  const cipher = createCipheriv("aes-256-cbc", createHash("sha256").update(key).digest(), IV);
  cipher.setAutoPadding(false);
  return Buffer.concat([IV, cipher.update(padded), cipher.final()]).toString("base64");
}

describe("official Feishu vector", () => {
  // 加密与签名 (open.feishu.cn …/encrypt-key-encryption-configuration-case): every language sample decrypts
  // this ciphertext with Encrypt Key "test key" to "hello world".
  test("decrypts the documented ciphertext to the documented plaintext", () => {
    expect(decryptFeishuCiphertext("P37w+VZImNgPEO1RBhJ6RtKl7n6zymIbEG1pReEzghk=", "test key")).toEqual({
      ok: true,
      plaintext: "hello world",
    });
  });

  test("a different key fails as padding_invalid, never yields text", () => {
    const result = decryptFeishuCiphertext("P37w+VZImNgPEO1RBhJ6RtKl7n6zymIbEG1pReEzghk=", "test key 2");
    expect(result.ok).toBe(false);
  });

  test("the documented vector is not JSON, so the event decryptor refuses it", () => {
    expect(decryptFeishuPayload("P37w+VZImNgPEO1RBhJ6RtKl7n6zymIbEG1pReEzghk=", "test key")).toEqual({
      ok: false,
      reason: "plaintext_not_json",
    });
  });

  test("the fake server's encryption round-trips through the strict decryptor", () => {
    const plaintext = JSON.stringify({ schema: "2.0", text: "你好 <at>" });
    for (const length of [0, 1, 15, 16, 17, 31, 32]) {
      const value = `${plaintext}${" ".repeat(length)}`;
      expect(decryptFeishuPayload(encryptFeishuPayload(value, KEY), KEY)).toMatchObject({ ok: true, plaintext: value });
    }
  });
});

describe("PKCS#7 is strict", () => {
  const block = Buffer.from("{\"a\":1}", "utf8"); // 7 bytes

  test.each([
    ["pad byte 0", Buffer.concat([block, Buffer.alloc(9, 0)])],
    ["pad byte 17 (> block)", Buffer.concat([block, Buffer.alloc(8, 0x20), Buffer.from([17])])],
    ["pad bytes disagree", Buffer.concat([block, Buffer.alloc(8, 9), Buffer.from([9])]).fill(8, 7, 8)],
    ["one padding byte wrong in the middle", (() => {
      const padded = Buffer.concat([block, Buffer.alloc(9, 9)]);
      padded[10] = 3;
      return padded;
    })()],
  ])("%s → padding_invalid", (_name, padded) => {
    expect(padded.length % 16).toBe(0);
    expect(decryptFeishuCiphertext(encryptRawBlocks(padded), KEY)).toEqual({ ok: false, reason: "padding_invalid" });
  });

  test("a full padding block of sixteen 16s is accepted", () => {
    const padded = Buffer.concat([Buffer.from("0123456789abcdef"), Buffer.alloc(16, 16)]);
    expect(decryptFeishuCiphertext(encryptRawBlocks(padded), KEY)).toEqual({ ok: true, plaintext: "0123456789abcdef" });
  });

  test("Go's lenient brace trimming is not reproduced: trailing junk after JSON with bad padding is refused", () => {
    const padded = Buffer.concat([Buffer.from("{\"a\":1}garbage!!"), Buffer.alloc(16, 0)]);
    expect(decryptFeishuCiphertext(encryptRawBlocks(padded), KEY)).toEqual({ ok: false, reason: "padding_invalid" });
  });
});

describe("ciphertext shape", () => {
  const good = encryptFeishuPayload("{}", KEY);

  test.each([
    ["not base64", "!!!!"],
    ["url-safe alphabet", good.replace(/\+/gu, "-").replace(/\//gu, "_").replace(/=+$/u, "") + "-_"],
    ["missing padding", good.replace(/=+$/u, "")],
    ["whitespace", ` ${good}`],
    ["non-canonical trailing bits", (() => {
      // 32 bytes of 0x01 end in "E="; "F=" decodes to the same bytes but sets a padding bit.
      const raw = Buffer.alloc(32, 1).toString("base64");
      return `${raw.slice(0, -2)}F=`;
    })()],
  ])("%s → ciphertext_not_base64", (_name, value) => {
    expect(decryptFeishuCiphertext(value, KEY)).toEqual({ ok: false, reason: "ciphertext_not_base64" });
  });

  test.each([
    ["only an IV", Buffer.alloc(16).toString("base64")],
    ["IV + a partial block", Buffer.alloc(24).toString("base64")],
    ["empty", ""],
  ])("%s → ciphertext_bad_length", (_name, value) => {
    expect(decryptFeishuCiphertext(value, KEY)).toEqual({ ok: false, reason: "ciphertext_bad_length" });
  });

  test("a payload over the plaintext cap is refused", () => {
    const big = JSON.stringify({ text: "x".repeat(FEISHU_MAX_DECRYPTED_PAYLOAD_BYTES) });
    expect(decryptFeishuPayload(encryptFeishuPayload(big, KEY), KEY)).toEqual({ ok: false, reason: "ciphertext_too_large" });
    expect(decryptFeishuPayload(`${"A".repeat(800_000)}`, KEY)).toEqual({ ok: false, reason: "ciphertext_too_large" });
  });

  test("invalid UTF-8 is refused", () => {
    const padded = Buffer.concat([Buffer.from([0x7b, 0xff, 0xfe, 0x7d]), Buffer.alloc(12, 12)]);
    expect(decryptFeishuCiphertext(encryptRawBlocks(padded), KEY)).toEqual({ ok: false, reason: "plaintext_not_utf8" });
  });
});

describe("signature", () => {
  const rawBody = Buffer.from(JSON.stringify({ encrypt: "abc" }));
  const input = { timestamp: "1700000000", nonce: "nonce-1", encryptKey: KEY, rawBody };

  test("is hex sha256(timestamp + nonce + encryptKey + body)", () => {
    const expected = createHash("sha256").update(`1700000000nonce-1${KEY}${rawBody.toString()}`).digest("hex");
    expect(computeFeishuSignature(input)).toBe(expected);
    expect(verifyFeishuSignature({ ...input, signature: expected })).toBe(true);
  });

  test("any change to timestamp, nonce, key or body fails", () => {
    const signature = computeFeishuSignature(input);
    expect(verifyFeishuSignature({ ...input, signature, timestamp: "1700000001" })).toBe(false);
    expect(verifyFeishuSignature({ ...input, signature, nonce: "nonce-2" })).toBe(false);
    expect(verifyFeishuSignature({ ...input, signature, encryptKey: "other" })).toBe(false);
    expect(verifyFeishuSignature({ ...input, signature, rawBody: Buffer.from(`${rawBody.toString()} `) })).toBe(false);
  });

  test("a malformed header (uppercase, short, long, empty) is refused before comparing", () => {
    const signature = computeFeishuSignature(input);
    for (const bad of [signature.toUpperCase(), signature.slice(0, 63), `${signature}0`, ""]) {
      expect(verifyFeishuSignature({ ...input, signature: bad })).toBe(false);
    }
  });

  test("the comparison is constant-time (timingSafeEqual over the digest bytes)", () => {
    // Source check: the module must compare with timingSafeEqual, never === on the hex strings.
    const source = readFileSync(new URL("./feishuBridgeCrypto.ts", import.meta.url), "utf8");
    const verify = source.slice(source.indexOf("export function verifyFeishuSignature"), source.indexOf("export type FeishuTimestampCheck"));
    expect(verify).toContain("timingSafeEqual(expected, presented)");
    expect(verify).not.toMatch(/signature\s*===|===\s*input\.signature/u);
  });
});

describe("timestamp window", () => {
  const nowMs = 1_700_000_000_000;
  test("300 s either way by default", () => {
    expect(checkFeishuRequestTimestamp({ timestamp: "1700000000", nowMs })).toEqual({ ok: true });
    expect(checkFeishuRequestTimestamp({ timestamp: String(1_700_000_000 - 300), nowMs })).toEqual({ ok: true });
    expect(checkFeishuRequestTimestamp({ timestamp: String(1_700_000_000 - 301), nowMs })).toEqual({ ok: false, reason: "timestamp_too_old" });
    expect(checkFeishuRequestTimestamp({ timestamp: String(1_700_000_000 + 300), nowMs })).toEqual({ ok: true });
    expect(checkFeishuRequestTimestamp({ timestamp: String(1_700_000_000 + 301), nowMs })).toEqual({ ok: false, reason: "timestamp_in_future" });
  });

  test("the past window can widen to 7 h; the future window never exceeds 300 s", () => {
    const sevenHours = 7 * 3600;
    expect(checkFeishuRequestTimestamp({ timestamp: String(1_700_000_000 - sevenHours), nowMs, pastSkewSeconds: sevenHours })).toEqual({ ok: true });
    expect(checkFeishuRequestTimestamp({ timestamp: String(1_700_000_000 + 600), nowMs, futureSkewSeconds: 3600 }))
      .toEqual({ ok: false, reason: "timestamp_in_future" });
  });

  test.each(["", "abc", "1.5", "-1", "17000000000000"])("malformed %j", (timestamp) => {
    expect(checkFeishuRequestTimestamp({ timestamp, nowMs })).toEqual({ ok: false, reason: "timestamp_malformed" });
  });
});

describe("request body and token", () => {
  test("only exactly {\"encrypt\": string} is accepted", () => {
    expect(parseFeishuEncryptedBody(Buffer.from("{\"encrypt\":\"x\"}"))).toEqual({ ok: true, encrypt: "x" });
    expect(parseFeishuEncryptedBody(Buffer.from("not json"))).toEqual({ ok: false, reason: "body_not_json" });
    for (const body of ["[]", "null", "{\"encrypt\":1}", "{\"encrypt\":\"x\",\"type\":\"url_verification\"}", "{\"challenge\":\"x\"}"]) {
      expect(parseFeishuEncryptedBody(Buffer.from(body))).toEqual({ ok: false, reason: "body_not_encrypted_envelope" });
    }
  });

  test("secret equality is exact for any lengths", () => {
    expect(feishuSecretEquals("token-a", "token-a")).toBe(true);
    expect(feishuSecretEquals("token-a", "token-b")).toBe(false);
    expect(feishuSecretEquals("token-a", "token-a ")).toBe(false);
    expect(feishuSecretEquals("", "token-a")).toBe(false);
  });
});
