import assert from "node:assert/strict";
import { test } from "vitest";
import { withRaftRuntimeFloor } from "./raftRuntimeFloor";

const exe = (version?: string) => ({ kind: "available", via: "executable", command: "/usr/bin/bottega", ...(version === undefined ? {} : { version }) }) as const;

test("Raft's Bottega floor (0.3.9) turns an older executable into OAR's own version_unsupported and leaves everything else as OAR answered", () => {
  assert.deepEqual(withRaftRuntimeFloor("bottega", exe("0.3.7")), {
    kind: "unsupported",
    code: "version_unsupported",
    via: "executable",
    command: "/usr/bin/bottega",
    reason: "Raft needs bottega 0.3.9 or later (its wake and inbox format); the selected bottega reports 0.3.7",
    installedVersion: "0.3.7",
    requiredVersion: "0.3.9",
  });
  assert.equal(withRaftRuntimeFloor("bottega", exe("0.3.9-rc.1")).kind, "unsupported", "a prerelease of the floor is older than it");
  for (const version of ["0.3.9", "0.3.10", "0.4.0", "1.0.0"]) assert.deepEqual(withRaftRuntimeFloor("bottega", exe(version)), exe(version), version);
  // Unreadable or absent version, a bundled copy (versionless, lockfile-pinned), another runtime, OAR's other answers: unchanged.
  for (const installation of [exe("dev build"), exe(), { kind: "available", via: "bundled" } as const, { kind: "not_found" } as const]) {
    assert.deepEqual(withRaftRuntimeFloor("bottega", installation), installation);
  }
  assert.deepEqual(withRaftRuntimeFloor("dsh", exe("0.3.7")), exe("0.3.7"));
});
