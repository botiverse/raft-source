import { randomBytes, randomUUID } from "node:crypto";

import { describe, expect, test } from "vitest";

import {
  createFeishuBridgeSecretCipher,
  feishuBridgeSecretCipherFromEnv,
  feishuInboundPayloadAadOf,
  type FeishuSecretAuthority,
} from "./feishuBridgeSecretCipher";

const keyA = randomBytes(32);
const keyB = randomBytes(32);

function authority(overrides: Partial<FeishuSecretAuthority> = {}): FeishuSecretAuthority {
  return {
    registrationId: randomUUID(),
    ownerServerId: randomUUID(),
    providerAppId: "cli_test0001",
    secretPurpose: "feishu_app_secret",
    secretRevision: 1,
    ...overrides,
  };
}

describe("feishuBridgeSecretCipher", () => {
  const cipher = createFeishuBridgeSecretCipher({ keys: new Map([["a", keyA]]), activeKeyId: "a" });
  const secret = `app-secret-${randomUUID()}`;

  test("seals under the active key and opens for the same row authority only", () => {
    const row = authority();
    const sealed = cipher.seal(row, secret);
    expect(sealed.envelopeKeyId).toBe("env:FEISHU_BRIDGE_SECRET_KEYS:a");
    expect(sealed.aadVersion).toBe(1);
    expect(sealed.encryptedSecretRef).not.toContain(secret);
    expect(cipher.open(row, sealed)).toBe(secret);
  });

  test("AAD binding: a ciphertext copied to another registration, owner, app, purpose or revision does not open", () => {
    const row = authority();
    const sealed = cipher.seal(row, secret);
    for (const moved of [
      { registrationId: randomUUID() },
      { ownerServerId: randomUUID() },
      { providerAppId: "cli_other0001" },
      { secretPurpose: "feishu_encrypt_key" as const },
      { secretPurpose: "feishu_verification_token" as const },
      { secretRevision: 2 },
    ]) {
      expect(cipher.open({ ...row, ...moved }, sealed)).toBeNull();
    }
    expect(cipher.open(row, { ...sealed, aadVersion: 2 })).toBeNull();
    expect(cipher.open(row, { ...sealed, envelopeKeyId: "env:FEISHU_BRIDGE_SECRET_KEYS:b" })).toBeNull();
  });

  test("keyring: a row sealed under an old key still opens after the active key changes; rewrap moves it", () => {
    const row = authority();
    const old = cipher.seal(row, secret);
    const rotated = createFeishuBridgeSecretCipher({ keys: new Map([["a", keyA], ["b", keyB]]), activeKeyId: "b" });
    expect(rotated.open(row, old)).toBe(secret);
    const rewrapped = rotated.seal(row, rotated.open(row, old)!);
    expect(rewrapped.envelopeKeyId).toBe("env:FEISHU_BRIDGE_SECRET_KEYS:b");
    const retired = createFeishuBridgeSecretCipher({ keys: new Map([["b", keyB]]), activeKeyId: "b" });
    expect(retired.open(row, old)).toBeNull();
    expect(retired.open(row, rewrapped)).toBe(secret);
  });

  test("refuses empty, oversized or NUL secrets and invalid authority without echoing the value", () => {
    for (const bad of ["", "   ", "a\0b", "x".repeat(257)]) {
      expect(() => cipher.seal(authority(), bad)).toThrow(/cannot be sealed/);
    }
    try {
      cipher.seal(authority({ secretRevision: 0 }), secret);
      throw new Error("expected a refusal");
    } catch (error) {
      expect(String(error)).not.toContain(secret);
    }
  });

  test("from env: absent, invalid and ready, never echoing key material", () => {
    expect(feishuBridgeSecretCipherFromEnv({})).toEqual({ kind: "absent" });
    const keyText = keyA.toString("base64");
    const invalid = [
      { FEISHU_BRIDGE_SECRET_KEYS: JSON.stringify({ a: keyText }) },
      { FEISHU_BRIDGE_SECRET_ACTIVE_KEY_ID: "a" },
      { FEISHU_BRIDGE_SECRET_KEYS: "not json", FEISHU_BRIDGE_SECRET_ACTIVE_KEY_ID: "a" },
      { FEISHU_BRIDGE_SECRET_KEYS: JSON.stringify({ a: keyText }), FEISHU_BRIDGE_SECRET_ACTIVE_KEY_ID: "b" },
      { FEISHU_BRIDGE_SECRET_KEYS: JSON.stringify({ "a:b": keyText }), FEISHU_BRIDGE_SECRET_ACTIVE_KEY_ID: "a:b" },
      { FEISHU_BRIDGE_SECRET_KEYS: JSON.stringify({ a: randomBytes(16).toString("base64") }), FEISHU_BRIDGE_SECRET_ACTIVE_KEY_ID: "a" },
      { FEISHU_BRIDGE_SECRET_KEYS: JSON.stringify(Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`k${i}`, keyText]))), FEISHU_BRIDGE_SECRET_ACTIVE_KEY_ID: "k0" },
    ];
    for (const env of invalid) {
      const config = feishuBridgeSecretCipherFromEnv(env);
      expect(config.kind).toBe("invalid");
      expect(JSON.stringify(config)).not.toContain(keyText);
    }
    const ready = feishuBridgeSecretCipherFromEnv({
      FEISHU_BRIDGE_SECRET_KEYS: JSON.stringify({ a: keyText, b: keyB.toString("base64") }),
      FEISHU_BRIDGE_SECRET_ACTIVE_KEY_ID: "b",
    });
    expect(ready.kind).toBe("ready");
    if (ready.kind !== "ready") return;
    const row = authority();
    expect(ready.cipher.activeEnvelopeKeyId).toBe("env:FEISHU_BRIDGE_SECRET_KEYS:b");
    expect(ready.cipher.open(row, cipher.seal(row, secret))).toBe(secret);
  });
});

describe("feishuBridgeSecretCipher ingress payloads (F3)", () => {
  const cipher = createFeishuBridgeSecretCipher({ keys: new Map([["a", keyA]]), activeKeyId: "a" });
  const payload = JSON.stringify({ schema: "2.0", event: { text: `hello-${randomUUID()}` } });
  const row = { registrationId: randomUUID(), eventId: "ev_0001" };

  test("seals under the active key's ingress subkey and opens for the same registration and event only", () => {
    const sealed = cipher.sealIngressPayload(row, payload);
    expect(sealed.envelopeKeyId).toBe("env:FEISHU_BRIDGE_SECRET_KEYS:a");
    expect(sealed.encryptedPayload).not.toContain("hello-");
    expect(cipher.openIngressPayload(row, sealed)).toBe(payload);
    expect(cipher.openIngressPayload({ ...row, eventId: "ev_0002" }, sealed)).toBeNull();
    expect(cipher.openIngressPayload({ ...row, registrationId: randomUUID() }, sealed)).toBeNull();
  });

  test("domain separation: a payload never opens as a registration secret and a secret never opens as a payload", () => {
    const secretAuthority = authority();
    const sealedSecret = cipher.seal(secretAuthority, "short-secret");
    expect(cipher.openIngressPayload(row, { encryptedPayload: sealedSecret.encryptedSecretRef, envelopeKeyId: sealedSecret.envelopeKeyId })).toBeNull();
    const sealedPayload = cipher.sealIngressPayload(row, "short-secret");
    expect(cipher.open(secretAuthority, { encryptedSecretRef: sealedPayload.encryptedPayload, envelopeKeyId: sealedPayload.envelopeKeyId, aadVersion: 1 })).toBeNull();
  });

  test("rotation: a payload sealed under a retired key opens while the key is held, and not after", () => {
    const sealed = cipher.sealIngressPayload(row, payload);
    const rotated = createFeishuBridgeSecretCipher({ keys: new Map([["a", keyA], ["b", keyB]]), activeKeyId: "b" });
    expect(rotated.openIngressPayload(row, sealed)).toBe(payload);
    expect(rotated.sealIngressPayload(row, payload).envelopeKeyId).toBe("env:FEISHU_BRIDGE_SECRET_KEYS:b");
    const retired = createFeishuBridgeSecretCipher({ keys: new Map([["b", keyB]]), activeKeyId: "b" });
    expect(retired.openIngressPayload(row, sealed)).toBeNull();
  });
});

describe("feishuBridgeSecretCipher shared inbound payloads (F4)", () => {
  const cipher = createFeishuBridgeSecretCipher({ keys: new Map([["a", keyA]]), activeKeyId: "a" });
  const payload = JSON.stringify({ schema: "external-inbound-normalized-event.feishu.v1", content: `hi-${randomUUID()}` });
  const aad = feishuInboundPayloadAadOf({
    environment: "test", appRegistrationId: randomUUID(), installId: randomUUID(), workspaceId: "tenant", providerAuthorityId: "tenant",
    providerConversationId: "oc_1", providerEventId: "om_1", bindingId: randomUUID(), bindingEpoch: 2, connectionEpoch: 1,
    runtimeRevision: "feishu-inbound.v1", raftChannelId: randomUUID(), privacyClass: "private",
  });

  test("opens only for exactly the shared event it was sealed to: another event, pair, generation or channel does not open", () => {
    const sealed = cipher.sealInboundPayload(aad, payload);
    expect(sealed.envelopeKeyId).toBe("env:FEISHU_BRIDGE_SECRET_KEYS:a");
    expect(sealed.encryptedPayload).not.toContain("hi-");
    expect(cipher.openInboundPayload(aad, sealed)).toBe(payload);
    for (const moved of [
      { providerEventId: "om_2" }, { bindingId: randomUUID() }, { bindingEpoch: 3 }, { connectionEpoch: 2 },
      { raftChannelId: randomUUID() }, { providerConversationId: "oc_2" }, { privacyClass: "public" as const },
    ]) {
      expect(cipher.openInboundPayload({ ...aad, ...moved }, sealed)).toBeNull();
    }
  });

  test("its own subkey: an inbox payload or a registration secret never opens as a shared payload, nor the reverse", () => {
    const inbox = cipher.sealIngressPayload({ registrationId: aad.appRegistrationId, eventId: "om_1" }, payload);
    expect(cipher.openInboundPayload(aad, inbox)).toBeNull();
    const sealed = cipher.sealInboundPayload(aad, payload);
    expect(cipher.openIngressPayload({ registrationId: aad.appRegistrationId, eventId: "om_1" }, sealed)).toBeNull();
    const secret = cipher.seal(authority(), "short-secret");
    expect(cipher.openInboundPayload(aad, { encryptedPayload: secret.encryptedSecretRef, envelopeKeyId: secret.envelopeKeyId })).toBeNull();
  });

  test("an AAD that is not a Feishu shared event's is refused, without echoing the payload", () => {
    expect(() => cipher.sealInboundPayload({ ...aad, provider: "slack" as never }, payload)).toThrow(/cannot be sealed/u);
    try {
      cipher.sealInboundPayload({ ...aad, bindingEpoch: 0 }, payload);
    } catch (error) {
      expect(String(error)).not.toContain("hi-");
    }
  });
});
