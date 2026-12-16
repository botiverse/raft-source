import assert from "node:assert/strict";
import { describe, it } from "vitest";

import { runtimeUpdateCheckSchema, runtimeUpgradeResultSchema } from "./runtimeUpgrade";

const checkedAt = "2026-12-12T08:00:00.000Z";

describe("runtimeUpdateCheckSchema", () => {
  it("reads an unavailable check with or without OAR 0.149's installed and latest versions", () => {
    assert.deepEqual(
      runtimeUpdateCheckSchema.parse({ kind: "unavailable", reason: "package_manager", checkedAt }),
      { kind: "unavailable", reason: "package_manager", checkedAt },
    );
    assert.deepEqual(
      runtimeUpdateCheckSchema.parse({ kind: "unavailable", reason: "package_manager", installed: "2.1.3", latest: "2.1.5", checkedAt }),
      { kind: "unavailable", reason: "package_manager", installed: "2.1.3", latest: "2.1.5", checkedAt },
    );
    // Never a path: the entry does not parse (a report drops it on its own).
    assert.equal(runtimeUpdateCheckSchema.safeParse({ kind: "unavailable", reason: "package_manager", installed: "/usr/local/bin/claude", latest: "2.1.5", checkedAt }).success, false);
    // OAR's source and detail are stripped, as on `ok`.
    assert.deepEqual(
      runtimeUpdateCheckSchema.parse({ kind: "unavailable", reason: "updates_disabled", installed: "1.0.0", latest: "1.0.1", source: "https://example.com/latest", detail: "/home/someone", checkedAt }),
      { kind: "unavailable", reason: "updates_disabled", installed: "1.0.0", latest: "1.0.1", checkedAt },
    );
  });
});

describe("runtimeUpgradeResultSchema failed reason", () => {
  it("reads a known reason, maps a word it does not know to unknown, and leaves an absent one absent", () => {
    assert.deepEqual(runtimeUpgradeResultSchema.parse({ kind: "failed", exitCode: null, reason: "timed_out" }), { kind: "failed", exitCode: null, reason: "timed_out" });
    assert.deepEqual(runtimeUpgradeResultSchema.parse({ kind: "failed", exitCode: 1, reason: "permission_denied" }), { kind: "failed", exitCode: 1, reason: "permission_denied" });
    assert.deepEqual(runtimeUpgradeResultSchema.parse({ kind: "failed", exitCode: 1, reason: "unknown" }), { kind: "failed", exitCode: 1, reason: "unknown" });
    assert.deepEqual(runtimeUpgradeResultSchema.parse({ kind: "failed", exitCode: 1, reason: "disk_full" }), { kind: "failed", exitCode: 1, reason: "unknown" });
    assert.deepEqual(runtimeUpgradeResultSchema.parse({ kind: "failed", exitCode: 1 }), { kind: "failed", exitCode: 1 });
    // Still strict: any other key refuses the answer.
    assert.equal(runtimeUpgradeResultSchema.safeParse({ kind: "failed", exitCode: 1, output: "secret" }).success, false);
    // Only `failed` carries a reason.
    assert.equal(runtimeUpgradeResultSchema.safeParse({ kind: "broken", exitCode: 1, reason: "timed_out" }).success, false);
  });
});
