import assert from "node:assert/strict";

import { runtimeInstallCopy, runtimeInstallRefusal } from "../runtimeInstallCopy";
import { runtimeUpgradeCopy, runtimeUpgradeRefusal } from "../runtimeUpgradeOutcomeCopy";

// The upgrade and install routes limit presses per person and Computer and
// answer 429 rate_limited past it; the web read that as "Couldn't upgrade.
// Try again.", which pressing again can't fix for minutes (#triage
// msg=83dd24b2). Each refusal the server names gets its own sentence;
// anything else stays the generic one.
test("the server's refusal codes each read as their own sentence; an unknown one is the generic error", () => {
  const cases: Array<[string | null, string]> = [
    ["rate_limited", "machine.runtimeAuth.provider.error.rateLimited"],
    ["computer_timeout", "machine.runtimeUpgrade.timeout"],
    ["computer_offline", "machine.runtimeUpgrade.computerOffline"],
    ["computer_upgrade_required", "machine.runtimeUpgrade.computerTooOld"],
    ["runtime_not_upgradable", "machine.runtimeUpgrade.error"],
    [null, "machine.runtimeUpgrade.error"],
  ];
  for (const [code, id] of cases) {
    const copy = runtimeUpgradeCopy({ kind: "refused", reason: runtimeUpgradeRefusal(code) });
    assert.deepEqual(copy, { id, tone: "warning" }, String(code));
  }
});

test("Install reads a rate-limited press the same way; its other refusals keep their sentences", () => {
  const cases: Array<[string | null, string]> = [
    ["rate_limited", "machine.runtimeAuth.provider.error.rateLimited"],
    ["computer_timeout", "machine.runtimeInstall.timeout"],
    ["runtime_not_installable", "machine.runtimeInstall.error"],
  ];
  for (const [code, id] of cases) {
    const copy = runtimeInstallCopy({ kind: "refused", runtime: "claude", reason: runtimeInstallRefusal(code) });
    assert.deepEqual(copy, { id, tone: "warning" }, String(code));
  }
});

// OAR 0.138 says why an install failed (#proj-raft-computer:#165): a null
// exit code is no longer only the 10-minute limit (a download that was not a
// script has none either). The page says only what the reason says; no
// reason (an older Computer) or one it does not know reads the exit code, as before.
test("a failed install reads OAR's reason when the Computer sends one, and the exit code otherwise", () => {
  const failed = (exitCode: number | null, reason?: string) =>
    runtimeInstallCopy({ kind: "done", runtime: "claude", result: { kind: "failed", exitCode, ...(reason === undefined ? {} : { reason }) } });
  assert.deepEqual(failed(6, "download_failed"), { id: "machine.runtimeInstall.failed.downloadFailed", tone: "warning" });
  assert.deepEqual(failed(null, "download_failed"), { id: "machine.runtimeInstall.failed.downloadFailed", tone: "warning" });
  assert.deepEqual(failed(null, "non_script_response"), { id: "machine.runtimeInstall.failed.notAScript", tone: "warning" });
  assert.deepEqual(failed(null, "timed_out"), { id: "machine.runtimeInstall.failed.timedOut", values: { minutes: "10" }, tone: "warning" });
  assert.deepEqual(failed(2, "installer_failed"), { id: "machine.runtimeInstall.failed.exitCode", values: { code: "2" }, tone: "warning" });
  assert.deepEqual(failed(null, "installer_failed"), { id: "machine.runtimeInstall.failed.noExitCode", tone: "warning" });
  assert.deepEqual(failed(0, "not_found_after_install"), { id: "machine.runtimeInstall.failed.notFound", tone: "warning" });
  assert.deepEqual(failed(0, "unusable_after_install"), { id: "machine.runtimeInstall.failed.unusable", tone: "warning" });

  // No reason, or one this page does not know: today's exit-code sentences.
  for (const reason of [undefined, "checksum_mismatch", "other"]) {
    assert.deepEqual(failed(null, reason), { id: "machine.runtimeInstall.failed.timeout", values: { minutes: "10" }, tone: "warning" }, String(reason));
    assert.deepEqual(failed(0, reason), { id: "machine.runtimeInstall.failed.notFound", tone: "warning" }, String(reason));
    assert.deepEqual(failed(1, reason), { id: "machine.runtimeInstall.failed.exitCode", values: { code: "1" }, tone: "warning" }, String(reason));
  }
});
