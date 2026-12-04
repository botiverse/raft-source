import assert from "node:assert/strict";
import { test } from "vitest";
import type { ServerRole } from "@botiverse/raft-shared";

import { handoverLiveRefusal } from "./computerHandoverService";

// handoverLiveRefusal is THE "is this handover still live" check that designating uses now and accepting
// will reuse (#599 PR B, Tenny and Warden): open and unexpired; the Computer exists, is not revoked and is
// still attached by fromUserId; the designee is a non-Guest member who passes the fresh-attach rule; the
// designator, unless they are the Attached by, still holds the designate right.

const NOW = new Date("2026-11-23T12:00:00Z");
const FROM = "00000000-0000-4000-8000-000000000001";
const TO = "00000000-0000-4000-8000-000000000002";
const ADMIN = "00000000-0000-4000-8000-000000000003";

const handover = (overrides: Partial<Parameters<typeof handoverLiveRefusal>[0]["handover"]> = {}) => ({
  fromUserId: FROM,
  toUserId: TO,
  createdBy: ADMIN,
  expiresAt: new Date(NOW.getTime() + 3600_000),
  consumedAt: null,
  canceledAt: null,
  ...overrides,
});
const computer = (overrides: Partial<{ attachedByUserId: string | null; revokedAt: Date | null }> = {}) => ({
  id: "c", name: "studio-mac", attachedByUserId: FROM, revokedAt: null, ...overrides,
});
const roles = (entries: Record<string, ServerRole>) => new Map(Object.entries(entries));
const LIVE_ROLES = { [FROM]: "member", [TO]: "admin", [ADMIN]: "admin" } as const;

test("live: an admin's designation of another admin, the Computer still attached by its Attached by", () => {
  assert.equal(handoverLiveRefusal({ handover: handover(), computer: computer(), roles: roles(LIVE_ROLES), now: NOW }), null);
  // The Attached by designated it: they need no role right.
  assert.equal(handoverLiveRefusal({ handover: handover({ createdBy: FROM }), computer: computer(), roles: roles({ [FROM]: "member", [TO]: "owner" }), now: NOW }), null);
  // An admin designated themselves.
  assert.equal(handoverLiveRefusal({ handover: handover({ toUserId: ADMIN }), computer: computer(), roles: roles(LIVE_ROLES), now: NOW }), null);
});

test("each condition, broken alone, refuses with its reason", () => {
  const cases: Array<[string, Parameters<typeof handoverLiveRefusal>[0], string]> = [
    ["consumed", { handover: handover({ consumedAt: NOW }), computer: computer(), roles: roles(LIVE_ROLES), now: NOW }, "handover_closed"],
    ["canceled", { handover: handover({ canceledAt: NOW }), computer: computer(), roles: roles(LIVE_ROLES), now: NOW }, "handover_closed"],
    ["expired", { handover: handover({ expiresAt: NOW }), computer: computer(), roles: roles(LIVE_ROLES), now: NOW }, "handover_expired"],
    ["deleted", { handover: handover(), computer: null, roles: roles(LIVE_ROLES), now: NOW }, "computer_gone"],
    ["revoked", { handover: handover(), computer: computer({ revokedAt: NOW }), roles: roles(LIVE_ROLES), now: NOW }, "computer_gone"],
    ["attacher changed (stale)", { handover: handover(), computer: computer({ attachedByUserId: ADMIN }), roles: roles(LIVE_ROLES), now: NOW }, "attacher_changed"],
    ["attacher cleared", { handover: handover(), computer: computer({ attachedByUserId: null }), roles: roles(LIVE_ROLES), now: NOW }, "attacher_changed"],
    ["designee left", { handover: handover(), computer: computer(), roles: roles({ [FROM]: "member", [ADMIN]: "admin" }), now: NOW }, "designee_ineligible"],
    ["designee a Guest", { handover: handover(), computer: computer(), roles: roles({ ...LIVE_ROLES, [TO]: "guest" }), now: NOW }, "designee_ineligible"],
    ["designee fails fresh attach", { handover: handover(), computer: computer(), roles: roles({ ...LIVE_ROLES, [TO]: "member" }), now: NOW }, "designee_ineligible"],
    ["designee is the Attached by", { handover: handover({ toUserId: FROM }), computer: computer(), roles: roles(LIVE_ROLES), now: NOW }, "designee_ineligible"],
    ["designator demoted", { handover: handover(), computer: computer(), roles: roles({ ...LIVE_ROLES, [ADMIN]: "member" }), now: NOW }, "designator_lost_right"],
    ["designator left", { handover: handover(), computer: computer(), roles: roles({ [FROM]: "member", [TO]: "admin" }), now: NOW }, "designator_lost_right"],
  ];
  for (const [label, input, expected] of cases) assert.equal(handoverLiveRefusal(input), expected, label);
});
