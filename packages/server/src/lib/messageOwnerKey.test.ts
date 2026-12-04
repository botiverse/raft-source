import assert from "node:assert/strict";
import { KMSClient } from "@aws-sdk/client-kms";
import { test } from "vitest";
import { createWrappedOwnerKey, unwrapOwnerKey } from "./messageOwnerKey";

const ownerServerId = "abcdabcd-abcd-abcd-abcd-abcdabcdabcd";
const client = new KMSClient({ region: "ap-southeast-1", credentials: async () => {
  throw new Error("Invalid identity reached the SDK");
} });

test("wrap rejects uppercase owner UUIDs before contacting KMS", async () => {
  await assert.rejects(createWrappedOwnerKey(client, "unused", {
    ownerServerId: ownerServerId.toUpperCase(), keyVersion: "1",
  }), /Invalid owner key identity/);
});

test("unwrap rejects noncanonical versions before contacting KMS", async () => {
  for (const keyVersion of ["01", "0", "-1", " 1", "1.0"]) {
    await assert.rejects(unwrapOwnerKey(client, "unused", { ownerServerId, keyVersion }, new Uint8Array()), /Invalid owner key identity/);
  }
});
