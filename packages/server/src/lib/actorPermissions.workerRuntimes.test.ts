// Worker v1 step 2 (Warden): who may change which runtimes Workers may use on a Computer, at every boundary.
import assert from "node:assert/strict";
import { test } from "vitest";
import type { ServerRole } from "@botiverse/raft-shared";

import { decideWorkerRuntimesChange } from "./actorPermissions";

const OWNER = "owner-user";
const ME = "me";

test("an owned Computer: its Owner and the server's owners and admins; any other member is forbidden; a Guest or non-member cannot see it", () => {
  const cases: Array<[ServerRole | null, string, string]> = [
    ["owner", ME, "allowed"],
    ["admin", ME, "allowed"],
    ["member", ME, "forbidden"],
    ["member", OWNER, "allowed"],
    ["admin", OWNER, "allowed"],
    ["guest", ME, "not_visible"],
    ["guest", OWNER, "not_visible"],
    [null, ME, "not_visible"],
  ];
  for (const [role, actor, expected] of cases) {
    assert.equal(decideWorkerRuntimesChange({ actorType: "user", actorUserId: actor, actorRole: role, ownerUserId: OWNER }), expected, `${role} ${actor}`);
  }
});

test("a Public Computer: any member who is not a Guest; a Guest or non-member cannot see it", () => {
  for (const [role, expected] of [["owner", "allowed"], ["admin", "allowed"], ["member", "allowed"], ["guest", "not_visible"], [null, "not_visible"]] as const) {
    assert.equal(decideWorkerRuntimesChange({ actorType: "user", actorUserId: ME, actorRole: role, ownerUserId: null }), expected, String(role));
  }
});

test("an agent credential is always refused, whatever its role", () => {
  for (const role of ["owner", "admin", "member", "guest", null] as const) {
    for (const ownerUserId of [null, OWNER, ME]) {
      assert.equal(decideWorkerRuntimesChange({ actorType: "agent", actorUserId: ME, actorRole: role, ownerUserId }), "forbidden");
    }
  }
});
