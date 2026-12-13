import assert from "node:assert/strict";
import { test } from "vitest";
import { decideAgentResourceAuthority } from "./actorPermissions";

const OWNER = "owner-user";
const OTHER = "other-user";
const ordinary = { creatorType: "user", creatorId: OWNER };

test("an agent keeps the capability-or-creator rule", () => {
  assert.equal(decideAgentResourceAuthority("admin", OTHER, ordinary, "editAgents"), "allowed");
  assert.equal(decideAgentResourceAuthority("member", OTHER, ordinary, "editAgents"), "forbidden");
  assert.equal(decideAgentResourceAuthority("member", OWNER, ordinary, "editAgents"), "allowed", "its creator");
});
