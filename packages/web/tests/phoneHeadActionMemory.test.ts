import assert from "node:assert/strict";

import { phoneHeadActionStorageKey, phoneHeadVariant, readPhoneHeadAction, writePhoneHeadAction } from "../src/components/layout/phoneHeadActionMemory";

// A phone's conversation head draws, until mobile_phone_header_action_v0 is read, the variant last read on the server
// (Jasper, #proj-raft-ui:#306): the button never turns from Search into Tasks under the finger.

function memoryStorage() {
  const items = new Map<string, string>();
  return { getItem: (key: string) => items.get(key) ?? null, setItem: (key: string, value: string) => void items.set(key, value), items };
}

test("the flag once read decides; until then the remembered variant; nothing remembered while loading leaves the place empty", () => {
  assert.deepEqual(phoneHeadVariant("enabled", "tasks,details", null), { variant: "tasks,details", pending: false });
  assert.deepEqual(phoneHeadVariant("enabled", null, "tasks,details"), { variant: null, pending: false });
  assert.deepEqual(phoneHeadVariant("disabled", null, "tasks,details"), { variant: null, pending: false });
  assert.deepEqual(phoneHeadVariant("loading", null, "tasks,details"), { variant: "tasks,details", pending: false });
  // Remembered off: Search, as before, from the outset.
  assert.deepEqual(phoneHeadVariant("loading", null, ""), { variant: null, pending: false });
  assert.deepEqual(phoneHeadVariant("loading", null, null), { variant: null, pending: true });
});

test("a read that failed keeps what is remembered, and with nothing remembered reads off (Search)", () => {
  assert.deepEqual(phoneHeadVariant("undetermined", null, "tasks,details"), { variant: "tasks,details", pending: false });
  assert.deepEqual(phoneHeadVariant("undetermined", null, null), { variant: null, pending: false });
});

test("remembered per user and server; off is remembered as empty; no user or server, nothing", () => {
  const storage = memoryStorage();
  assert.equal(readPhoneHeadAction("user-1", "server-1", storage), null);
  writePhoneHeadAction("user-1", "server-1", "tasks,details", storage);
  writePhoneHeadAction("user-1", "server-2", "", storage);
  assert.equal(readPhoneHeadAction("user-1", "server-1", storage), "tasks,details");
  assert.equal(readPhoneHeadAction("user-1", "server-2", storage), "");
  assert.equal(readPhoneHeadAction("user-2", "server-1", storage), null);
  assert.equal(storage.items.get(phoneHeadActionStorageKey("user-1", "server-1")), "tasks,details");
  writePhoneHeadAction(null, "server-1", "none", storage);
  writePhoneHeadAction("user-1", undefined, "none", storage);
  assert.equal(storage.items.size, 2);
  assert.equal(readPhoneHeadAction(null, "server-1", storage), null);
});
