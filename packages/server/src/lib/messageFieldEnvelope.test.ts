import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { test } from "vitest";
import { openMessageField, sealMessageField, type MessageFieldIdentity } from "./messageFieldEnvelope";

test("shadow ciphertext binds owner, message, revision and field, including empty text", () => {
  const key = randomBytes(32);
  const identity: MessageFieldIdentity = { owner: randomUUID(), id: randomUUID(), revision: "12", field: "content" };
  for (const text of ["", "影子 🌊"]) {
    const sealed = sealMessageField(key, identity, text);
    assert.equal(openMessageField(key, identity, sealed), text);
    assert.notEqual(sealMessageField(key, identity, text), sealed);
    for (const other of [{ id: randomUUID() }, { revision: "11" }, { owner: randomUUID() }, { field: "search_text" as const }]) {
      assert.throws(() => openMessageField(key, { ...identity, ...other }, sealed));
    }
    assert.throws(() => openMessageField(randomBytes(32), identity, sealed));
  }
});
