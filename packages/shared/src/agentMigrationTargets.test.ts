import assert from "node:assert/strict";

import {
  AGENT_MIGRATION_TARGET_NOT_READY_DETAILS,
  AGENT_MIGRATION_TARGET_REASON_CODES,
  agentMigrationTargetsResponseSchema,
  type AgentMigrationTargetsResponse,
} from "./agentMigrationTargets";
import { AGENT_MIGRATION_USER_ERROR_CODES } from "./agentMigrationErrors";

test("a sample response parses: blocking reasons first, then the soft sign-in one", () => {
  const sample: AgentMigrationTargetsResponse = {
    targets: [
      { machineId: "m-ok", eligibility: { ok: true, reasons: [] } },
      {
        machineId: "m-disk-and-login",
        eligibility: {
          ok: false,
          reasons: [
            { code: "MIGRATION_TARGET_DISK_FULL", blocking: true, owner: { kind: "machineOwner", userId: "u1", name: "alice" } },
            { code: "TARGET_RUNTIME_NOT_READY", detail: "usage_limit", resetAt: "2026-12-01T00:00:00.000Z", blocking: false, owner: { kind: "self" } },
          ],
        },
      },
      {
        machineId: "m-login-only",
        eligibility: { ok: true, reasons: [{ code: "TARGET_RUNTIME_NOT_READY", detail: "signed_out", blocking: false, owner: { kind: "self" } }] },
      },
      {
        machineId: "m-old-and-hidden-login",
        eligibility: {
          ok: false,
          reasons: [
            { code: "COMPUTER_CAPABILITY_INSUFFICIENT", detail: "computer_too_old", blocking: true, owner: { kind: "machineOwner", userId: "u1", name: "alice" } },
            { code: "TARGET_NEEDS_OWNER_ACTION", blocking: false, owner: { kind: "admin", userId: "u2", name: "root" } },
          ],
        },
      },
      {
        machineId: "m-rejected",
        eligibility: {
          ok: true,
          reasons: [
            { code: "TARGET_RUNTIME_NOT_READY", detail: "rejected", blocking: false, owner: { kind: "self" } },
          ],
        },
      },
    ],
  };
  assert.deepEqual(agentMigrationTargetsResponseSchema.parse(sample), sample);
});

test("unknown codes and owner kinds are refused", () => {
  const reason = (code: string, owner: unknown) => ({
    targets: [{ machineId: "m", eligibility: { ok: false, reasons: [{ code, blocking: true, owner }] } }],
  });
  assert.equal(agentMigrationTargetsResponseSchema.safeParse(reason("SOMETHING_ELSE", { kind: "self" })).success, false);
  assert.equal(agentMigrationTargetsResponseSchema.safeParse(reason("TARGET_COMPUTER_OFFLINE", { kind: "agent", agentId: "a" })).success, false);
  assert.equal(agentMigrationTargetsResponseSchema.safeParse(reason("TARGET_COMPUTER_OFFLINE", { kind: "machineOwner" })).success, false);
  // The two codes with cases need their `detail`.
  assert.equal(agentMigrationTargetsResponseSchema.safeParse(reason("COMPUTER_CAPABILITY_INSUFFICIENT", { kind: "self" })).success, false);
  assert.equal(agentMigrationTargetsResponseSchema.safeParse(reason("TARGET_RUNTIME_NOT_READY", { kind: "self" })).success, false);
});

test("the sign-in reason is never blocking, for every detail and when trimmed; the others always are", () => {
  const parses = (reason: unknown) => agentMigrationTargetsResponseSchema.safeParse({
    targets: [{ machineId: "m", eligibility: { ok: true, reasons: [reason] } }],
  }).success;
  for (const detail of AGENT_MIGRATION_TARGET_NOT_READY_DETAILS) {
    assert.equal(parses({ code: "TARGET_RUNTIME_NOT_READY", detail, blocking: false, owner: { kind: "self" } }), true, detail);
    assert.equal(parses({ code: "TARGET_RUNTIME_NOT_READY", detail, blocking: true, owner: { kind: "self" } }), false, detail);
  }
  assert.equal(parses({ code: "TARGET_NEEDS_OWNER_ACTION", blocking: false, owner: { kind: "self" } }), true);
  assert.equal(parses({ code: "TARGET_NEEDS_OWNER_ACTION", blocking: true, owner: { kind: "self" } }), false);
  assert.equal(parses({ code: "TARGET_COMPUTER_OFFLINE", blocking: false, owner: { kind: "self" } }), false);
  assert.equal(parses({ code: "COMPUTER_CAPABILITY_INSUFFICIENT", detail: "runtime_missing", blocking: false, owner: { kind: "self" } }), false);
});

test("every reason code but the generic one is a start/preflight refusal code", () => {
  for (const code of AGENT_MIGRATION_TARGET_REASON_CODES) {
    if (code === "TARGET_NEEDS_OWNER_ACTION") continue;
    assert.ok((AGENT_MIGRATION_USER_ERROR_CODES as readonly string[]).includes(code), code);
  }
});
