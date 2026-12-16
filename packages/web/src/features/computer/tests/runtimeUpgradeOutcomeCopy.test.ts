import assert from "node:assert/strict";

import { runtimeInstallCopy, runtimeInstallRefusal } from "../runtimeInstallCopy";
import { runtimeUpdateCheckCopy, runtimeUpgradeButtonShown, runtimeUpgradeCopy, runtimeUpgradeRefusal } from "../runtimeUpgradeOutcomeCopy";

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

// OAR 0.149 says why an updater failed (#108): a timeout and a permission
// problem each get their own sentence; unknown or none (an older Computer,
// server or OAR) reads as before.
test("a failed upgrade reads OAR's reason when it arrives, and today's sentence otherwise", () => {
  const failed = (reason?: "timed_out" | "permission_denied" | "unknown") =>
    runtimeUpgradeCopy({ kind: "done", result: { kind: "failed", exitCode: null, ...(reason === undefined ? {} : { reason }) } });
  assert.deepEqual(failed("timed_out"), { id: "machine.runtimeUpgrade.failed.timedOut", tone: "warning" });
  assert.deepEqual(failed("permission_denied"), { id: "machine.runtimeUpgrade.failed.permissionDenied", tone: "warning" });
  assert.deepEqual(failed("unknown"), { id: "machine.runtimeUpgrade.failed", tone: "warning" });
  assert.deepEqual(failed(), { id: "machine.runtimeUpgrade.failed", tone: "warning" });
});

// OAR 0.149 reads the release source of a copy Raft cannot update (a package
// manager's, updates turned off): the card says a newer one exists and how to
// get it, still without Upgrade. Never for a latest that is not newer.
test("a copy managed elsewhere says installed → latest only when latest is newer; otherwise the managed-elsewhere line as before", () => {
  const checkedAt = "2026-12-12T08:00:00.000Z";
  const managed = (installed?: string, latest?: string, reason: "package_manager" | "updates_disabled" | "unmanaged_installation" = "package_manager") =>
    ({ kind: "unavailable" as const, reason, checkedAt, ...(installed ? { installed } : {}), ...(latest ? { latest } : {}) });
  for (const reason of ["package_manager", "updates_disabled", "unmanaged_installation"] as const) {
    const update = managed("2.1.3", "2.1.5", reason);
    assert.deepEqual(runtimeUpdateCheckCopy(update, "2.1.3"), { id: "machine.runtimeUpgrade.managedElsewhereUpdateAvailable", values: { installed: "2.1.3", latest: "2.1.5" } }, reason);
    // Upgrade stays hidden: the person updates it the way they installed it.
    assert.equal(runtimeUpgradeButtonShown(update, { kind: "idle" }, false), false, reason);
  }
  assert.deepEqual(runtimeUpdateCheckCopy(managed("1.0.0-beta.3", "1.0.0"), null), { id: "machine.runtimeUpgrade.managedElsewhereUpdateAvailable", values: { installed: "1.0.0-beta.3", latest: "1.0.0" } });

  const asBefore = { id: "machine.runtimeUpgrade.managedElsewhereVersion", values: { version: "2.1.5" } };
  // Equal, or the installed one newer (a channel behind a manual install): no update.
  assert.deepEqual(runtimeUpdateCheckCopy(managed("2.1.5", "2.1.5"), "2.1.5"), asBefore);
  assert.deepEqual(runtimeUpdateCheckCopy(managed("2.1.5", "2.1.3"), "2.1.5"), asBefore);
  assert.deepEqual(runtimeUpdateCheckCopy(managed("2.1.5", "2.1.3"), null), { id: "machine.runtimeUpgrade.managedElsewhere" });
  // A version missing, or one that cannot be compared: as before.
  assert.deepEqual(runtimeUpdateCheckCopy(managed(undefined, "2.1.6"), "2.1.5"), asBefore);
  assert.deepEqual(runtimeUpdateCheckCopy(managed("2.1.5"), "2.1.5"), asBefore);
  assert.deepEqual(runtimeUpdateCheckCopy(managed("2.1", "2.2"), "2.1.5"), asBefore);
  assert.deepEqual(runtimeUpdateCheckCopy(managed("2025.01.07", "2025.02.01"), "2.1.5"), asBefore);
  // A failed lookup stays "couldn't check" whatever it carries.
  assert.deepEqual(
    runtimeUpdateCheckCopy({ kind: "unavailable", reason: "lookup_failed", installed: "2.1.3", latest: "2.1.5", checkedAt }, "2.1.3"),
    { id: "machine.runtimeUpgrade.checkUnavailableVersion", values: { version: "2.1.3" } },
  );
});
