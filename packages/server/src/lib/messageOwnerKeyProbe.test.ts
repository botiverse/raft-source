import assert from "node:assert/strict";
import { DecryptCommand, EncryptCommand, InvalidCiphertextException, KMSClient } from "@aws-sdk/client-kms";
import { test, vi } from "vitest";

test("staging probe wraps, verifies the original owner, then rejects a different owner", async () => {
  const fixtureArn = "arn:aws:kms:ap-southeast-1:000000000000:key/01234567-89ab-cdef-0123-456789abcdef";
  vi.stubEnv("STAGING_MESSAGE_OWNER_PROBE_KEY_ARN", fixtureArn);
  const wrapped = Uint8Array.of(42);
  let plaintext: Uint8Array | undefined;
  let context: Record<string, string> | undefined;
  let key: string | undefined;
  const commands: string[] = [];
  const send = vi.spyOn(KMSClient.prototype, "send").mockImplementation(async (command) => {
    if (command instanceof EncryptCommand) {
      commands.push("wrap");
      const input = command.input;
      context = input.EncryptionContext;
      key = input.KeyId;
      assert.equal(key, fixtureArn);
      assert.deepEqual(Object.keys(context ?? {}).sort(), ["key_version", "owner_server_id", "purpose"]);
      assert.equal(context?.purpose, "raft-message-owner-key");
      assert.equal(context?.key_version, "1");
      plaintext = Buffer.from(input.Plaintext!);
      assert.equal(plaintext.length, 32);
      return { CiphertextBlob: wrapped, $metadata: { requestId: "wrap-id" } };
    }
    assert.ok(command instanceof DecryptCommand);
    assert.equal(command.input.KeyId, key);
    assert.deepEqual(command.input.CiphertextBlob, wrapped);
    assert.ok(context && plaintext);
    if (commands.length === 1) {
      commands.push("unwrap");
      assert.deepEqual(command.input.EncryptionContext, context);
      return { Plaintext: Buffer.from(plaintext), $metadata: { requestId: "unwrap-id" } };
    }
    commands.push("changedOwner");
    const changed = command.input.EncryptionContext;
    assert.ok(changed?.owner_server_id);
    assert.notEqual(changed.owner_server_id, context.owner_server_id);
    assert.deepEqual({ ...changed, owner_server_id: context.owner_server_id }, context);
    throw new InvalidCiphertextException({ message: "fixture", $metadata: { requestId: "changed-id" } });
  });
  const output = vi.spyOn(console, "log").mockImplementation(() => {});
  const exitCode = process.exitCode;
  try {
    await import("../../scripts/check-staging-message-owner-key");
    assert.deepEqual(commands, ["wrap", "unwrap", "changedOwner"]);
    assert.equal(output.mock.calls.length, 1);
    assert.deepEqual(JSON.parse(output.mock.calls[0][0]), {
      ok: true, changedOwner: "InvalidCiphertextException",
      requests: { wrap: "wrap-id", unwrap: "unwrap-id", changedOwner: "changed-id" },
    });
  } finally {
    process.exitCode = exitCode;
    plaintext?.fill(0);
    output.mockRestore();
    send.mockRestore();
    vi.unstubAllEnvs();
  }
});
