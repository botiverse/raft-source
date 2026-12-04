import assert from "node:assert/strict";
import { CONFUSABLES_ENTRY_COUNT, CONFUSABLES_TABLE, CONFUSABLES_UNICODE_VERSION } from "./generated/confusables";
import { confusableSkeleton, handleConfusableKeys, handlesAreConfusable } from "./handleSkeleton";
import { isReservedHandle, nameValidationSentence, RESERVED_HANDLES, validateAgentName, validateAgentNameReason } from "./index";

const CYRILLIC_O = "о"; // о
const CAPITAL_I = "I";

test("the vendored table is Unicode 16.0.0's, every entry parsed", () => {
  assert.equal(CONFUSABLES_UNICODE_VERSION, "16.0.0");
  assert.equal(CONFUSABLES_TABLE.split(";").filter(Boolean).length, CONFUSABLES_ENTRY_COUNT);
  assert.equal(CONFUSABLES_ENTRY_COUNT, 6355);
  // A few of UTS #39's own mappings.
  assert.equal(confusableSkeleton("m"), "rn");
  assert.equal(confusableSkeleton("0"), "O");
  assert.equal(confusableSkeleton("1"), "l");
  assert.equal(confusableSkeleton(CAPITAL_I), "l");
  assert.equal(confusableSkeleton(CYRILLIC_O), "o");
});

test("key A: case-only and digit-for-letter pairs collide", () => {
  const pairs: Array<[string, string]> = [
    ["Ian", "ian"],
    ["ADMIN", "admin"],
    ["Adrnin", "admin"], // rn for m
    ["ring0", "ringo"], // 0 for o
    ["a11ce", "allce"], // 1 for l
    [`${CYRILLIC_O}wner`, "owner"], // Cyrillic о
    ["ｏｗｎｅｒ", "owner"], // fullwidth (NFKC)
  ];
  for (const [x, y] of pairs) {
    assert.equal(handleConfusableKeys(x).a, handleConfusableKeys(y).a, `${x} / ${y}`);
    assert.ok(handlesAreConfusable(x, y), `${x} / ${y}`);
  }
});

test("key B: capital I passing for l collides; capital I and capital L do not", () => {
  // Key A lowercases first, so `Ian` is `ian` there and `lan` stays `lan`.
  assert.notEqual(handleConfusableKeys("Ian").a, handleConfusableKeys("lan").a);
  assert.equal(handleConfusableKeys("Ian").b, handleConfusableKeys("lan").b);
  assert.ok(handlesAreConfusable("Ian", "lan"));
  assert.ok(handlesAreConfusable("Iris", "lris"));

  assert.ok(!handlesAreConfusable("IAN", "LAN"));
  assert.ok(!handlesAreConfusable("Ivy", "Lvy"));
});

test("distinct handles stay apart; a leading @ and surrounding space are ignored", () => {
  for (const [x, y] of [["alice", "bob"], ["ian", "jan"], ["mark", "rnarc"], ["owner", "owners"]] as const) {
    assert.ok(!handlesAreConfusable(x, y), `${x} / ${y}`);
  }
  assert.deepEqual(handleConfusableKeys(" @Ian "), handleConfusableKeys("Ian"));
});

test("reserved handles: two tiers, compared by key A and key B", () => {
  for (const name of ["raft", "system", "official", "staff", "slack", "external", "all", "reminders"]) {
    assert.equal(RESERVED_HANDLES[name], "everyone", name);
    assert.ok(isReservedHandle(name, "person"), `${name} (person)`);
    assert.ok(isReservedHandle(name, "agent"), `${name} (agent)`);
  }
  for (const name of ["admin", "administrator", "owner", "root", "support", "security", "moderator"]) {
    assert.equal(RESERVED_HANDLES[name], "people", name);
    assert.ok(isReservedHandle(name, "person"), `${name} (person)`);
    assert.ok(!isReservedHandle(name, "agent"), `${name} (agent)`);
  }
  // Look-alikes are reserved as the name they imitate.
  assert.ok(isReservedHandle("Adrnin", "person"));
  assert.ok(isReservedHandle("r00t", "person"));
  assert.ok(isReservedHandle("RAFT", "agent"));
  // Key B: a capital I standing in for l.
  assert.ok(isReservedHandle("officiaI", "agent"));
  assert.ok(isReservedHandle("SIack", "person"));
  assert.ok(isReservedHandle("Sl4ck", "agent") === false, "4 is not a");
  assert.ok(isReservedHandle("s1ack", "agent"));
  assert.ok(isReservedHandle("@0fficial", "agent"));
  assert.ok(!isReservedHandle("raftbot", "person"));
  assert.ok(!isReservedHandle("admins", "person"));
});

test("an agent may be called security; reserved and confusable reasons have sentences", () => {
  assert.equal(validateAgentNameReason("security"), null);
  assert.equal(validateAgentNameReason("Adrnin"), null, "admin is reserved for people only");
  assert.deepEqual(validateAgentNameReason("s1ack"), { code: "reserved", handle: "s1ack" });
  assert.equal(validateAgentName("RAFT"), "Agent name @raft is reserved. Choose another name.");
  assert.equal(
    nameValidationSentence({ code: "confusable" }, "Username"),
    "Username is too similar to an existing name. Choose another name.",
  );
});
