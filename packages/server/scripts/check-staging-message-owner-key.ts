import { randomUUID, timingSafeEqual } from "node:crypto";
import { InvalidCiphertextException, KMSClient, KMSServiceException } from "@aws-sdk/client-kms";
import { errorClassOf } from "@botiverse/raft-shared";
import { createWrappedOwnerKey, unwrapOwnerKey } from "../src/lib/messageOwnerKey";

// The reviewed staging launcher pins this nonsecret ARN alongside its fixed argv.
const keyArn = process.env.STAGING_MESSAGE_OWNER_PROBE_KEY_ARN;
const client = new KMSClient({ region: "ap-southeast-1", maxAttempts: 1 });
const identity = { ownerServerId: randomUUID(), keyVersion: "1" };
const requests: Record<string, string | undefined> = {};
let step = "config";
try {
  if (!keyArn || !/^arn:aws:kms:ap-southeast-1:[0-9]{12}:key\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(keyArn)) {
    throw new Error("Invalid staging probe key ARN");
  }
  step = "wrap";
  const created = await createWrappedOwnerKey(client, keyArn, identity);
  try {
    requests.wrap = created.requestId;
    step = "unwrap";
    const restored = await unwrapOwnerKey(client, keyArn, identity, created.wrapped);
    try {
      requests.unwrap = restored.requestId;
      if (!timingSafeEqual(created.plaintext, restored.plaintext)) throw new Error("Mismatch");
    } finally {
      restored.plaintext.fill(0);
    }
    step = "changedOwner";
    try {
      const unexpected = await unwrapOwnerKey(client, keyArn, { ...identity, ownerServerId: randomUUID() }, created.wrapped);
      unexpected.plaintext.fill(0);
      throw new Error("Unexpected decryption");
    } catch (error) {
      if (!(error instanceof InvalidCiphertextException)) throw error;
      requests.changedOwner = error.$metadata.requestId;
    }
    console.log(JSON.stringify({ ok: true, changedOwner: "InvalidCiphertextException", requests }));
  } finally {
    created.plaintext.fill(0);
  }
} catch (error) {
  if (error instanceof KMSServiceException) requests[step] = error.$metadata.requestId;
  const name = errorClassOf(error);
  const errorClass = /^[A-Za-z][A-Za-z0-9]{0,63}$/.test(name) ? name : "UnknownError";
  console.log(JSON.stringify({ ok: false, step, error: errorClass, requests }));
  process.exitCode = 1;
} finally {
  client.destroy();
}
