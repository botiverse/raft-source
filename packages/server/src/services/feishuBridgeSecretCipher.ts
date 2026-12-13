import { hkdfSync } from "node:crypto";

import {
  aes256KeyFromBase64Env,
  openAesGcmEnvelope,
  sealAesGcmEnvelope,
} from "./aesGcmEnvelope";

// The Feishu bridge's registration secrets (design "飞书 bridge MVP" v5, 1.2):
// a customer's App Secret, Encrypt Key and Verification Token, each one row of
// external_app_registration_secrets, sealed with AES-256-GCM under an env
// keyring that only ever lives in the ECS secret.
//
// - FEISHU_BRIDGE_SECRET_KEYS: JSON `{"<keyId>": "<base64 32-byte key>"}`, at
//   most 16 keys, every key that can still open a row.
// - FEISHU_BRIDGE_SECRET_ACTIVE_KEY_ID: the key new rows are sealed with (not
//   a secret).
//
// A row records `env:FEISHU_BRIDGE_SECRET_KEYS:<keyId>` as its envelope key id,
// so rotation is: ship the new key to every replica as a read key, switch the
// active id, run `ops:feishu-bridge-rewrap-secrets`, then retire the old key.
//
// The AAD binds the ciphertext to its row's authority: the registration, its
// owner server and App ID, which of the three secrets it is and its revision.
// A ciphertext copied to another registration, purpose or revision does not open.
// Plaintext never leaves this module except to the caller that asked for it:
// no error message, log line or thrown value carries a key or a secret.

export const FEISHU_REGISTRATION_SECRET_SCHEMA = "feishu-registration-secret.v1" as const;
export const FEISHU_BRIDGE_SECRET_KEYRING_ENV = "FEISHU_BRIDGE_SECRET_KEYS" as const;
export const FEISHU_BRIDGE_SECRET_ACTIVE_KEY_ENV = "FEISHU_BRIDGE_SECRET_ACTIVE_KEY_ID" as const;
const ENVELOPE_KEY_ID_PREFIX = `env:${FEISHU_BRIDGE_SECRET_KEYRING_ENV}:`;
const LABEL = "Feishu bridge secret";
const MAX_KEYS = 16;
const KEY_ID_PATTERN = /^[A-Za-z0-9_.-]{1,64}$/u;
/** Design 1.1: each credential is 1 to 256 bytes. */
export const FEISHU_SECRET_MAX_BYTES = 256;
const AAD_VERSION = 1 as const;

export const FEISHU_SECRET_PURPOSES = [
  "feishu_app_secret",
  "feishu_encrypt_key",
  "feishu_verification_token",
] as const;
export type FeishuSecretPurpose = (typeof FEISHU_SECRET_PURPOSES)[number];

/** The row a secret belongs to: every field is in the AAD. */
export interface FeishuSecretAuthority {
  registrationId: string;
  ownerServerId: string;
  providerAppId: string;
  secretPurpose: FeishuSecretPurpose;
  secretRevision: number;
}

export interface FeishuSealedSecret {
  encryptedSecretRef: string;
  envelopeKeyId: string;
  aadVersion: typeof AAD_VERSION;
}

export interface FeishuBridgeSecretCipher {
  /** `env:FEISHU_BRIDGE_SECRET_KEYS:<active keyId>`. */
  readonly activeEnvelopeKeyId: string;
  /**
   * Whether this replica holds the key `envelopeKeyId` names. A row sealed
   * under a key this replica lacks (a rotation not yet everywhere) is waited
   * for, not ended; a row that does not open under a key it holds is ended.
   */
  holdsEnvelopeKey(envelopeKeyId: string): boolean;
  seal(authority: FeishuSecretAuthority, plaintext: string): FeishuSealedSecret;
  /** The secret, or null for anything that is not a row sealed for exactly this authority under a key this replica holds. */
  open(authority: FeishuSecretAuthority, sealed: { encryptedSecretRef: string; envelopeKeyId: string; aadVersion: number }): string | null;
  /** A decrypted callback event for feishu_ingress_events (F3), under the active key's ingress subkey. */
  sealIngressPayload(authority: FeishuIngressPayloadAuthority, plaintext: string): { encryptedPayload: string; envelopeKeyId: string };
  /** The event, or null for anything not sealed for exactly this row under a key this replica holds. */
  openIngressPayload(authority: FeishuIngressPayloadAuthority, sealed: { encryptedPayload: string; envelopeKeyId: string }): string | null;
  /** A normalized Feishu message for external_inbound_events (F4), under the active key's inbound subkey. */
  sealInboundPayload(aad: FeishuInboundPayloadAad, plaintext: string): { encryptedPayload: string; envelopeKeyId: string };
  /** The normalized message, or null for anything not sealed for exactly this shared event under a key this replica holds. */
  openInboundPayload(aad: FeishuInboundPayloadAad, sealed: { encryptedPayload: string; envelopeKeyId: string }): string | null;
}

// The callback inbox's payloads (design 2.2 A7, 4.1): the decrypted event,
// sealed with AES-256-GCM under a subkey HKDF-derived from each keyring key
// with its own info string, so a registration-secret key is never used
// directly for payloads and the two kinds of ciphertext never open as each
// other. The row's envelope_key_id names the keyring key; the AAD binds the
// registration and the event id. Rotation: the rewrap command re-seals the
// rows that still hold a payload (scripts/feishu-bridge-rewrap-secrets.ts).
export const FEISHU_INGRESS_PAYLOAD_SCHEMA = "feishu-ingress-payload.v1" as const;
const INGRESS_SUBKEY_INFO = "raft/feishu-bridge/ingress-payload/v1";
/** 2.2 A3: a decrypted callback is at most 512 KB. */
export const FEISHU_INGRESS_PAYLOAD_MAX_BYTES = 512 * 1024;

export interface FeishuIngressPayloadAuthority {
  registrationId: string;
  eventId: string;
}

function ingressSubkey(key: Buffer): Buffer {
  return Buffer.from(hkdfSync("sha256", key, Buffer.alloc(0), INGRESS_SUBKEY_INFO, 32));
}

function validIngressAuthority(authority: FeishuIngressPayloadAuthority): boolean {
  const text = (value: unknown) => typeof value === "string" && value.trim().length > 0 && value.length <= 512;
  return text(authority.registrationId) && text(authority.eventId);
}

function ingressAad(authority: FeishuIngressPayloadAuthority) {
  return {
    purpose: "feishu_ingress_payload",
    aadVersion: AAD_VERSION,
    provider: "feishu",
    registrationId: authority.registrationId,
    eventId: authority.eventId,
  } as const;
}

// The shared inbound queue's payloads (design 4.1, F4; Tenny #72 0f23d968):
// a Feishu message normalized for external_inbound_events, sealed under a
// third HKDF subkey with its own info string, so it never opens as a
// registration secret or an inbox payload. The AAD is the shared event's
// frozen coordinates, the same object the shared inbound worker hands its
// decryptor (externalInboundWorkerService.ts), so a ciphertext moved to
// another event, pair or generation does not open. The rewrap command
// re-seals the rows still holding a payload.
export const FEISHU_INBOUND_PAYLOAD_SCHEMA = "feishu-inbound-payload.v1" as const;
const INBOUND_SUBKEY_INFO = "raft/feishu-bridge/inbound-normalized-event/v1";
export const FEISHU_INBOUND_PAYLOAD_MAX_BYTES = 512 * 1024;

/** The shared event's coordinates a normalized Feishu payload is sealed to. */
export interface FeishuInboundPayloadAad {
  purpose: "external-inbound-normalized-event";
  aadVersion: 1;
  schemaVersion: 5;
  provider: "feishu";
  environment: "test" | "production";
  appRegistrationId: string;
  installId: string;
  workspaceId: string;
  providerAuthorityId: string;
  providerConversationId: string;
  providerEventId: string;
  bindingId: string;
  bindingEpoch: number;
  connectionEpoch: number;
  runtimeRevision: string;
  raftChannelId: string;
  privacyClass: "public" | "private";
}

/** The AAD of a Feishu row of external_inbound_events, from its own columns. */
export function feishuInboundPayloadAadOf(event: {
  environment: string; appRegistrationId: string; installId: string; workspaceId: string; providerAuthorityId: string;
  providerConversationId: string; providerEventId: string; bindingId: string; bindingEpoch: number; connectionEpoch: number;
  runtimeRevision: string; raftChannelId: string; privacyClass: string;
}): FeishuInboundPayloadAad {
  return {
    purpose: "external-inbound-normalized-event",
    aadVersion: 1,
    schemaVersion: 5,
    provider: "feishu",
    environment: event.environment as FeishuInboundPayloadAad["environment"],
    appRegistrationId: event.appRegistrationId,
    installId: event.installId,
    workspaceId: event.workspaceId,
    providerAuthorityId: event.providerAuthorityId,
    providerConversationId: event.providerConversationId,
    providerEventId: event.providerEventId,
    bindingId: event.bindingId,
    bindingEpoch: event.bindingEpoch,
    connectionEpoch: event.connectionEpoch,
    runtimeRevision: event.runtimeRevision,
    raftChannelId: event.raftChannelId,
    privacyClass: event.privacyClass as FeishuInboundPayloadAad["privacyClass"],
  };
}

function inboundSubkey(key: Buffer): Buffer {
  return Buffer.from(hkdfSync("sha256", key, Buffer.alloc(0), INBOUND_SUBKEY_INFO, 32));
}

/** Only exactly the documented fields, so the AAD is the same object whoever builds it. */
function inboundAad(aad: FeishuInboundPayloadAad): FeishuInboundPayloadAad | null {
  const text = (value: unknown) => typeof value === "string" && value.trim().length > 0 && value.length <= 320;
  const epoch = (value: unknown) => Number.isSafeInteger(value) && (value as number) > 0;
  if (aad.purpose !== "external-inbound-normalized-event" || aad.aadVersion !== 1 || aad.schemaVersion !== 5 || aad.provider !== "feishu"
    || (aad.environment !== "test" && aad.environment !== "production")
    || (aad.privacyClass !== "public" && aad.privacyClass !== "private")
    || !epoch(aad.bindingEpoch) || !epoch(aad.connectionEpoch)
    || ![aad.appRegistrationId, aad.installId, aad.workspaceId, aad.providerAuthorityId, aad.providerConversationId,
      aad.providerEventId, aad.bindingId, aad.runtimeRevision, aad.raftChannelId].every(text)) return null;
  return {
    purpose: aad.purpose,
    aadVersion: aad.aadVersion,
    schemaVersion: aad.schemaVersion,
    provider: aad.provider,
    environment: aad.environment,
    appRegistrationId: aad.appRegistrationId,
    installId: aad.installId,
    workspaceId: aad.workspaceId,
    providerAuthorityId: aad.providerAuthorityId,
    providerConversationId: aad.providerConversationId,
    providerEventId: aad.providerEventId,
    bindingId: aad.bindingId,
    bindingEpoch: aad.bindingEpoch,
    connectionEpoch: aad.connectionEpoch,
    runtimeRevision: aad.runtimeRevision,
    raftChannelId: aad.raftChannelId,
    privacyClass: aad.privacyClass,
  };
}

export type FeishuBridgeSecretCipherConfig =
  | { kind: "ready"; cipher: FeishuBridgeSecretCipher }
  | { kind: "absent" }
  /** Configured but unusable; `reason` names the problem, never a value. */
  | { kind: "invalid"; reason: string };

function validAuthority(authority: FeishuSecretAuthority): boolean {
  const text = (value: unknown) => typeof value === "string" && value.trim().length > 0 && value.length <= 320;
  return text(authority.registrationId)
    && text(authority.ownerServerId)
    && text(authority.providerAppId)
    && (FEISHU_SECRET_PURPOSES as readonly string[]).includes(authority.secretPurpose)
    && Number.isSafeInteger(authority.secretRevision)
    && authority.secretRevision > 0;
}

function aad(authority: FeishuSecretAuthority) {
  return {
    purpose: "feishu_registration_secret",
    aadVersion: AAD_VERSION,
    provider: "feishu",
    registrationId: authority.registrationId,
    ownerServerId: authority.ownerServerId,
    providerAppId: authority.providerAppId,
    secretPurpose: authority.secretPurpose,
    secretRevision: authority.secretRevision,
  } as const;
}

/** A credential the bridge accepts: 1 to 256 bytes, no NUL, not only whitespace. */
export function validFeishuSecretText(value: unknown): value is string {
  return typeof value === "string"
    && value.trim().length > 0
    && !value.includes("\0")
    && Buffer.byteLength(value, "utf8") <= FEISHU_SECRET_MAX_BYTES;
}

export function feishuEnvelopeKeyId(keyId: string): string {
  return `${ENVELOPE_KEY_ID_PREFIX}${keyId}`;
}

/** Build a cipher from an explicit keyring (tests, and the env reader below). */
export function createFeishuBridgeSecretCipher(input: {
  keys: ReadonlyMap<string, Buffer>;
  activeKeyId: string;
}): FeishuBridgeSecretCipher {
  if (input.keys.size === 0 || input.keys.size > MAX_KEYS) throw new Error(`${LABEL} keyring is invalid`);
  const keys = new Map<string, Buffer>();
  const ingressKeys = new Map<string, Buffer>();
  const inboundKeys = new Map<string, Buffer>();
  for (const [keyId, key] of input.keys) {
    if (!KEY_ID_PATTERN.test(keyId) || !Buffer.isBuffer(key) || key.byteLength !== 32) {
      throw new Error(`${LABEL} keyring is invalid`);
    }
    keys.set(feishuEnvelopeKeyId(keyId), Buffer.from(key));
    ingressKeys.set(feishuEnvelopeKeyId(keyId), ingressSubkey(key));
    inboundKeys.set(feishuEnvelopeKeyId(keyId), inboundSubkey(key));
  }
  const activeEnvelopeKeyId = feishuEnvelopeKeyId(input.activeKeyId);
  const activeKey = keys.get(activeEnvelopeKeyId);
  const activeIngressKey = ingressKeys.get(activeEnvelopeKeyId);
  const activeInboundKey = inboundKeys.get(activeEnvelopeKeyId);
  if (!KEY_ID_PATTERN.test(input.activeKeyId) || !activeKey || !activeIngressKey || !activeInboundKey) throw new Error(`${LABEL} active key is unavailable`);
  return {
    activeEnvelopeKeyId,
    holdsEnvelopeKey: (envelopeKeyId) => keys.has(envelopeKeyId),
    sealInboundPayload(aad, plaintext) {
      const bound = inboundAad(aad);
      if (!bound || typeof plaintext !== "string") throw new Error(`${LABEL} inbound payload cannot be sealed`);
      return {
        encryptedPayload: sealAesGcmEnvelope({
          label: `${LABEL} inbound payload`,
          schema: FEISHU_INBOUND_PAYLOAD_SCHEMA,
          plaintext,
          aad: bound,
          key: activeInboundKey,
          maxPlaintextBytes: FEISHU_INBOUND_PAYLOAD_MAX_BYTES,
        }),
        envelopeKeyId: activeEnvelopeKeyId,
      };
    },
    openInboundPayload(aad, sealed) {
      const key = inboundKeys.get(sealed.envelopeKeyId);
      const bound = inboundAad(aad);
      if (!key || !bound) return null;
      return openAesGcmEnvelope({
        label: `${LABEL} inbound payload`,
        envelope: sealed.encryptedPayload,
        schema: FEISHU_INBOUND_PAYLOAD_SCHEMA,
        aad: bound,
        key,
        maxBytes: FEISHU_INBOUND_PAYLOAD_MAX_BYTES,
      });
    },
    sealIngressPayload(authority, plaintext) {
      if (!validIngressAuthority(authority) || typeof plaintext !== "string") throw new Error(`${LABEL} payload cannot be sealed`);
      return {
        encryptedPayload: sealAesGcmEnvelope({
          label: `${LABEL} payload`,
          schema: FEISHU_INGRESS_PAYLOAD_SCHEMA,
          plaintext,
          aad: ingressAad(authority),
          key: activeIngressKey,
          maxPlaintextBytes: FEISHU_INGRESS_PAYLOAD_MAX_BYTES,
        }),
        envelopeKeyId: activeEnvelopeKeyId,
      };
    },
    openIngressPayload(authority, sealed) {
      const key = ingressKeys.get(sealed.envelopeKeyId);
      if (!key || !validIngressAuthority(authority)) return null;
      return openAesGcmEnvelope({
        label: `${LABEL} payload`,
        envelope: sealed.encryptedPayload,
        schema: FEISHU_INGRESS_PAYLOAD_SCHEMA,
        aad: ingressAad(authority),
        key,
        maxBytes: FEISHU_INGRESS_PAYLOAD_MAX_BYTES,
      });
    },
    seal(authority, plaintext) {
      if (!validAuthority(authority) || !validFeishuSecretText(plaintext)) {
        throw new Error(`${LABEL} cannot be sealed`);
      }
      return {
        encryptedSecretRef: sealAesGcmEnvelope({
          label: LABEL,
          schema: FEISHU_REGISTRATION_SECRET_SCHEMA,
          plaintext,
          aad: aad(authority),
          key: activeKey,
          maxPlaintextBytes: FEISHU_SECRET_MAX_BYTES,
        }),
        envelopeKeyId: activeEnvelopeKeyId,
        aadVersion: AAD_VERSION,
      };
    },
    open(authority, sealed) {
      const key = keys.get(sealed.envelopeKeyId);
      if (!key || sealed.aadVersion !== AAD_VERSION || !validAuthority(authority)) return null;
      const plaintext = openAesGcmEnvelope({
        label: LABEL,
        envelope: sealed.encryptedSecretRef,
        schema: FEISHU_REGISTRATION_SECRET_SCHEMA,
        aad: aad(authority),
        key,
        maxBytes: FEISHU_SECRET_MAX_BYTES,
      });
      return plaintext !== null && validFeishuSecretText(plaintext) ? plaintext : null;
    },
  };
}

/**
 * The cipher from the process env. `absent` when neither variable is set
 * (the Feishu bridge is off: its routes answer 503, Slack is unaffected);
 * `invalid` when either is set but they do not make a usable keyring.
 */
export function feishuBridgeSecretCipherFromEnv(env: NodeJS.ProcessEnv): FeishuBridgeSecretCipherConfig {
  const raw = env[FEISHU_BRIDGE_SECRET_KEYRING_ENV]?.trim() ?? "";
  const activeKeyId = env[FEISHU_BRIDGE_SECRET_ACTIVE_KEY_ENV]?.trim() ?? "";
  if (!raw && !activeKeyId) return { kind: "absent" };
  if (!raw) return { kind: "invalid", reason: `${FEISHU_BRIDGE_SECRET_KEYRING_ENV} is not set` };
  if (!activeKeyId) return { kind: "invalid", reason: `${FEISHU_BRIDGE_SECRET_ACTIVE_KEY_ENV} is not set` };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { kind: "invalid", reason: `${FEISHU_BRIDGE_SECRET_KEYRING_ENV} is not JSON` };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { kind: "invalid", reason: `${FEISHU_BRIDGE_SECRET_KEYRING_ENV} is not a JSON object` };
  }
  const entries = Object.entries(parsed as Record<string, unknown>);
  if (entries.length === 0 || entries.length > MAX_KEYS) {
    return { kind: "invalid", reason: `${FEISHU_BRIDGE_SECRET_KEYRING_ENV} must hold 1 to ${MAX_KEYS} keys` };
  }
  const keys = new Map<string, Buffer>();
  for (const [keyId, value] of entries) {
    if (!KEY_ID_PATTERN.test(keyId)) {
      return { kind: "invalid", reason: `${FEISHU_BRIDGE_SECRET_KEYRING_ENV} has a key id outside [A-Za-z0-9_.-]{1,64}` };
    }
    if (typeof value !== "string") {
      return { kind: "invalid", reason: `${FEISHU_BRIDGE_SECRET_KEYRING_ENV} key ${keyId} is not a string` };
    }
    try {
      keys.set(keyId, aes256KeyFromBase64Env(value, LABEL, "key"));
    } catch {
      return { kind: "invalid", reason: `${FEISHU_BRIDGE_SECRET_KEYRING_ENV} key ${keyId} is not a base64 32-byte key` };
    }
  }
  if (!KEY_ID_PATTERN.test(activeKeyId) || !keys.has(activeKeyId)) {
    return { kind: "invalid", reason: `${FEISHU_BRIDGE_SECRET_ACTIVE_KEY_ENV} names no key in ${FEISHU_BRIDGE_SECRET_KEYRING_ENV}` };
  }
  return { kind: "ready", cipher: createFeishuBridgeSecretCipher({ keys, activeKeyId }) };
}
