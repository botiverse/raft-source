import { randomBytes } from "node:crypto";
import { DecryptCommand, EncryptCommand, KMSClient } from "@aws-sdk/client-kms";

export interface OwnerKeyIdentity {
  ownerServerId: string;
  keyVersion: string;
}

function encryptionContext(identity: OwnerKeyIdentity) {
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(identity.ownerServerId)
      || !/^[1-9][0-9]*$/.test(identity.keyVersion)) {
    throw new Error("Invalid owner key identity");
  }
  return {
    purpose: "raft-message-owner-key",
    owner_server_id: identity.ownerServerId,
    key_version: identity.keyVersion,
  };
}

// The caller owns the returned plaintext and clears it after its last use.
export async function createWrappedOwnerKey(client: KMSClient, keyArn: string, identity: OwnerKeyIdentity) {
  const context = encryptionContext(identity);
  const plaintext = randomBytes(32);
  try {
    const result = await client.send(new EncryptCommand({
      KeyId: keyArn, EncryptionContext: context, Plaintext: plaintext,
    }));
    if (!result.CiphertextBlob?.length) throw new Error("KMS returned no wrapped key");
    return { plaintext, wrapped: result.CiphertextBlob, requestId: result.$metadata.requestId };
  } catch (error) {
    plaintext.fill(0);
    throw error;
  }
}

export async function unwrapOwnerKey(client: KMSClient, keyArn: string, identity: OwnerKeyIdentity, wrapped: Uint8Array) {
  const result = await client.send(new DecryptCommand({
    KeyId: keyArn, EncryptionContext: encryptionContext(identity), CiphertextBlob: wrapped,
  }));
  if (result.Plaintext?.length !== 32) {
    result.Plaintext?.fill(0);
    throw new Error("Invalid owner key length");
  }
  return { plaintext: result.Plaintext, requestId: result.$metadata.requestId };
}
