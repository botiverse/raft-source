// The cached first paint's encryption (#proj-desktop:#72): AES-GCM per record (one message row), under the
// (environment, person) key main keeps with safeStorage (apps/desktop src/main/cachedFirstPaintKeys.ts).
// - The key is imported non-extractable and its bytes are zeroed right after: the page holds a CryptoKey it can
//   use but never read back, and no variable keeps the raw key.
// - Each record has its own random 96-bit IV, and its key columns are the additional data: a record moved under
//   another person, server or id does not decrypt.

const IV_BYTES = 12;

/** Imports the key main handed over and zeroes the bytes it came in. */
export async function importCachedFirstPaintKey(bytes: Uint8Array<ArrayBuffer>): Promise<CryptoKey> {
  try {
    return await crypto.subtle.importKey("raw", bytes, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
  } finally {
    bytes.fill(0);
  }
}

export interface EncryptedPayload {
  iv: Uint8Array<ArrayBuffer>;
  data: ArrayBuffer;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** The additional data a record is bound to: its key columns. */
export function recordAdditionalData(parts: readonly string[]): Uint8Array<ArrayBuffer> {
  return encoder.encode(JSON.stringify(parts));
}

export async function encryptRecord(key: CryptoKey, additionalData: Uint8Array<ArrayBuffer>, value: unknown): Promise<EncryptedPayload> {
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const data = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData }, key, encoder.encode(JSON.stringify(value)));
  return { iv, data };
}

/** Throws when the record does not decrypt under this key and additional data. */
export async function decryptRecord(key: CryptoKey, additionalData: Uint8Array<ArrayBuffer>, payload: EncryptedPayload): Promise<unknown> {
  const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: payload.iv, additionalData }, key, payload.data);
  return JSON.parse(decoder.decode(plain));
}
