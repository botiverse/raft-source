// Standard Webhooks (https://www.standardwebhooks.com) as Raft's outgoing
// webhooks send them, beside Raft's own headers: `webhook-id`,
// `webhook-timestamp` (unix seconds) and `webhook-signature: v1,<base64>`,
// an HMAC-SHA256 over `${id}.${timestamp}.${body}`.
//
// One secret signs both header sets. Raft's own headers use the UTF-8 bytes
// of the secret as the HMAC key; its Standard Webhooks form is `whsec_` +
// base64 of those same bytes, which a Standard Webhooks library decodes back
// to the same key. Nothing is rotated or stored twice.
//
// Runtime-neutral (browser, Node, Workers): no Buffer, no node:crypto.

export const STANDARD_WEBHOOK_ID_HEADER = "webhook-id" as const;
export const STANDARD_WEBHOOK_TIMESTAMP_HEADER = "webhook-timestamp" as const;
export const STANDARD_WEBHOOK_SIGNATURE_HEADER = "webhook-signature" as const;
export const STANDARD_WEBHOOK_SECRET_PREFIX = "whsec_" as const;

export function standardWebhookBytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/** Standard base64 to bytes; null when it isn't base64. */
export function standardWebhookBase64ToBytes(value: string): Uint8Array | null {
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(value) || value.length % 4 === 1) return null;
  try {
    const binary = atob(value);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

/**
 * A Raft webhook secret in Standard Webhooks form: `whsec_` + base64 of its
 * UTF-8 bytes. Verifies the `webhook-*` headers with any Standard Webhooks
 * library; the secret as Raft issued it keeps verifying Raft's own headers.
 */
export function standardWebhookSecret(secret: string): string {
  return `${STANDARD_WEBHOOK_SECRET_PREFIX}${standardWebhookBytesToBase64(new TextEncoder().encode(secret))}`;
}
