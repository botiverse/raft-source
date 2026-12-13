import assert from "node:assert/strict";
import { afterEach, test } from "vitest";
import "./helpers/domSetup";

import {
  forgetPasskeyRpGroup,
  otherRp,
  PASSKEY_RP_GROUP_KEY,
  rememberedPasskeyRpGroup,
  rememberPasskeyRpGroup,
  rpOf,
} from "../src/components/auth/passkeyRpGroups";

// Which passkey RP group answered last on this device (#proj-auth:#2): one
// key, only the group, nothing about the account.

afterEach(() => {
  localStorage.clear();
});

test("nothing remembered: no group", () => {
  assert.equal(rememberedPasskeyRpGroup(), null);
});

test("remembers the group that answered, under one key, and nothing else", () => {
  rememberPasskeyRpGroup("legacy");
  assert.equal(rememberedPasskeyRpGroup(), "legacy");
  assert.deepEqual(Object.keys(localStorage), [PASSKEY_RP_GROUP_KEY]);
  assert.equal(localStorage.getItem(PASSKEY_RP_GROUP_KEY), "legacy");

  rememberPasskeyRpGroup("current");
  assert.equal(rememberedPasskeyRpGroup(), "current");
  assert.equal(localStorage.length, 1);
});

test("forgetting drops the group", () => {
  rememberPasskeyRpGroup("legacy");
  forgetPasskeyRpGroup();
  assert.equal(rememberedPasskeyRpGroup(), null);
  assert.equal(localStorage.getItem(PASSKEY_RP_GROUP_KEY), null);
});

test("a stored value that isn't a group reads as none", () => {
  localStorage.setItem(PASSKEY_RP_GROUP_KEY, "owner@example.com");
  assert.equal(rememberedPasskeyRpGroup(), null);
});

test("storage that throws: nothing remembered, nothing thrown", () => {
  const original = Object.getOwnPropertyDescriptor(Storage.prototype, "getItem")!;
  const originalSet = Object.getOwnPropertyDescriptor(Storage.prototype, "setItem")!;
  Object.defineProperty(Storage.prototype, "getItem", { configurable: true, value: () => { throw new Error("denied"); } });
  Object.defineProperty(Storage.prototype, "setItem", { configurable: true, value: () => { throw new Error("denied"); } });
  try {
    rememberPasskeyRpGroup("legacy");
    assert.equal(rememberedPasskeyRpGroup(), null);
  } finally {
    Object.defineProperty(Storage.prototype, "getItem", original);
    Object.defineProperty(Storage.prototype, "setItem", originalSet);
  }
});

test("rpOf and otherRp", () => {
  assert.equal(rpOf("legacy"), "legacy");
  assert.equal(rpOf("current"), "current");
  assert.equal(rpOf("other"), undefined);
  assert.equal(rpOf(undefined), undefined);
  assert.equal(otherRp("current"), "legacy");
  assert.equal(otherRp("legacy"), "current");
});
