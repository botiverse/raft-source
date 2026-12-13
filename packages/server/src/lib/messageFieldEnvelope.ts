import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";

export interface MessageFieldIdentity {
  owner: string;
  id: string;
  revision: string;
  field: "content" | "search_text" | "action_metadata";
}

function fieldContext(key: Uint8Array, identity: MessageFieldIdentity) {
  const aad = Buffer.from(JSON.stringify([
    "raft-msgfield", 1, identity.owner, "message", identity.id, identity.field, identity.revision,
  ]));
  return { aad, derived: Buffer.from(hkdfSync("sha256", key, aad, "raft/msgfield/1", 32)) };
}

export function sealMessageField(key: Uint8Array, identity: MessageFieldIdentity, text: string) {
  const { aad, derived } = fieldContext(key, identity);
  try {
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", derived, nonce);
    cipher.setAAD(aad);
    return Buffer.concat([nonce, cipher.update(text, "utf8"), cipher.final(), cipher.getAuthTag()]).toString("base64");
  } finally {
    derived.fill(0);
  }
}

export function openMessageField(key: Uint8Array, identity: MessageFieldIdentity, encoded: string) {
  const packed = Buffer.from(encoded, "base64");
  if (packed.length < 28) throw new Error("Invalid message field envelope");
  const { aad, derived } = fieldContext(key, identity);
  try {
    const cipher = createDecipheriv("aes-256-gcm", derived, packed.subarray(0, 12));
    cipher.setAAD(aad);
    cipher.setAuthTag(packed.subarray(-16));
    return Buffer.concat([cipher.update(packed.subarray(12, -16)), cipher.final()]).toString("utf8");
  } finally {
    derived.fill(0);
  }
}
