import assert from "node:assert/strict";
import { describe, expect, it } from "vitest";
import {
  DESKTOP_UPDATE_APPLIED_RECEIPT_MAX_AGE_MS,
  DESKTOP_UPDATE_BLOCKMAP_FALLBACK_REASONS,
  DESKTOP_UPDATE_ERROR_CODES,
  DESKTOP_UPDATE_FALLBACK_REASONS,
  DESKTOP_UPDATE_INSTALL_ERROR_CLASSES,
  DESKTOP_UPDATE_INTERRUPT_REASONS,
  DESKTOP_UPDATE_REJECT_CAUSES,
  DESKTOP_UPDATE_SWAP_EXIT_WAIT_ENDS,
  DESKTOP_UPDATE_SWAP_LINGER_KINDS,
  DESKTOP_UPDATE_TRACE_FAMILIES,
  buildDesktopUpdateCheckAttrs,
  buildDesktopUpdateDownloadAttrs,
  buildDesktopUpdateInstallAttrs,
  buildDesktopUpdateSwapAttrs,
  buildDesktopUpdateSwapStageAttrs,
  redactDesktopUpdateDetail,
  sanitizeDesktopUpdateErrno,
  classifyDesktopUpdateScenario,
  consumeDesktopUpdateAppliedReceipt,
  desktopUpdateAppliedAttrsFromReceipt,
  parseDesktopUpdateAppliedReceipt,
  sanitizeDesktopUpdateErrorCode,
  sanitizeDesktopUpdateFallbackReason,
  sanitizeDesktopUpdateVersion,
  serializeDesktopUpdateAppliedReceipt,
} from "./desktopUpdateTrace";
import { TRACE_FAMILY_REGISTRY } from "./traceFamilyRegistry";

describe("desktopUpdateTrace", () => {
  it("registers every desktop.update.* family in TRACE_FAMILY_REGISTRY", () => {
    const registered = new Set(TRACE_FAMILY_REGISTRY.map((entry) => entry.family));
    for (const family of DESKTOP_UPDATE_TRACE_FAMILIES) {
      expect(registered.has(family)).toBe(true);
    }
  });

  it("collapses raw Electron error messages, local paths, and URLs into closed enums", () => {
    expect(sanitizeDesktopUpdateErrorCode("EACCES: permission denied, open '/Applications/Raft Desktop.app'")).toBe("other");
    expect(sanitizeDesktopUpdateErrorCode("https://hands.build/releases/1.34.0/latest-mac.yml 502")).toBe("other");
    expect(sanitizeDesktopUpdateFallbackReason("sha256 mismatch at /Users/alice/Library/Caches/raft")).toBe("other");
    expect(sanitizeDesktopUpdateFallbackReason("base_modified")).toBe("base_modified");
    expect(sanitizeDesktopUpdateFallbackReason("base_universal")).toBe("base_universal");
    expect(sanitizeDesktopUpdateFallbackReason("install_rejected")).toBe("install_rejected");
    expect(DESKTOP_UPDATE_FALLBACK_REASONS).toContain("no_patch");
    expect(DESKTOP_UPDATE_FALLBACK_REASONS).toContain("base_version_mismatch");
    expect(DESKTOP_UPDATE_ERROR_CODES).toContain("network_error");
  });

  it("rejects path-like or URL-like strings in version fields", () => {
    expect(sanitizeDesktopUpdateVersion("1.34.0")).toBe("1.34.0");
    expect(sanitizeDesktopUpdateVersion("1.35.0-exp.1")).toBe("1.35.0-exp.1");
    expect(sanitizeDesktopUpdateVersion("/Applications/Raft.app")).toBeNull();
    expect(sanitizeDesktopUpdateVersion("https://hands.build/1.34.0")).toBeNull();
    expect(sanitizeDesktopUpdateVersion("../1.34.0")).toBeNull();
    expect(sanitizeDesktopUpdateVersion("a".repeat(40))).toBeNull();
  });

  it("classifies scenarios with deterministic precedence and rejects unknown scenario values", () => {
    expect(
      classifyDesktopUpdateScenario({
        electronChanged: true,
        isFirstInstall: true,
        cacheMissing: true,
        skippedIntermediateVersions: true,
      }),
    ).toBe("electron_upgrade");
    expect(
      classifyDesktopUpdateScenario({
        electronChanged: false,
        isFirstInstall: true,
        cacheMissing: true,
        skippedIntermediateVersions: true,
      }),
    ).toBe("first_install");
    expect(
      classifyDesktopUpdateScenario({
        electronChanged: false,
        isFirstInstall: false,
        cacheMissing: true,
        skippedIntermediateVersions: true,
      }),
    ).toBe("cache_miss");
    expect(
      classifyDesktopUpdateScenario({
        electronChanged: false,
        isFirstInstall: false,
        cacheMissing: false,
        skippedIntermediateVersions: true,
      }),
    ).toBe("cross_version");
    expect(
      classifyDesktopUpdateScenario({
        electronChanged: false,
        isFirstInstall: false,
        cacheMissing: false,
        skippedIntermediateVersions: false,
      }),
    ).toBe("routine");

    expect(() =>
      buildDesktopUpdateDownloadAttrs({
        updateChannel: "stable",
        fromVersion: "1.33.1",
        toVersion: "1.34.0",
        os: "darwin",
        arch: "arm64",
        mode: "patch",
        scenario: "bogus" as never,
        bytesDownloaded: 100,
        fullBytes: 200,
        downloadMs: 10,
        assembleMs: 10,
        verifyMs: 10,
        verifyOutcome: "ok",
        attempt: 1,
      }),
    ).toThrow(/Invalid desktop\.update scenario/);
  });

  it("builds bounded check, download, and install attributes using update_channel", () => {
    const check = buildDesktopUpdateCheckAttrs({
      updateChannel: "experimental",
      fromVersion: "1.33.1",
      toVersion: "1.34.0",
      os: "darwin",
      arch: "arm64",
      outcome: "available",
    });
    expect(check).toEqual({
      update_channel: "experimental",
      from_version: "1.33.1",
      to_version: "1.34.0",
      os: "darwin",
      arch: "arm64",
      outcome: "available",
    });

    const download = buildDesktopUpdateDownloadAttrs({
      updateChannel: "stable",
      fromVersion: "1.33.1",
      toVersion: "1.34.0",
      os: "darwin",
      arch: "arm64",
      mode: "patch",
      scenario: "routine",
      bytesDownloaded: 590_123.4,
      fullBytes: 128_000_000,
      downloadMs: 412.6,
      assembleMs: 920.2,
      verifyMs: 280.9,
      verifyOutcome: "ok",
      attempt: 0,
    });
    expect(download).toEqual({
      update_channel: "stable",
      from_version: "1.33.1",
      to_version: "1.34.0",
      os: "darwin",
      arch: "arm64",
      mode: "patch",
      scenario: "routine",
      fallback_reason: "none",
      bytes_downloaded: 590_123,
      full_bytes: 128_000_000,
      download_ms: 413,
      assemble_ms: 920,
      verify_ms: 281,
      verify_outcome: "ok",
      attempt: 1,
    });

    const install = buildDesktopUpdateInstallAttrs({
      updateChannel: "experimental",
      fromVersion: "1.33.1",
      toVersion: "1.34.0",
      os: "darwin",
      arch: "arm64",
      mode: "patch",
      trigger: "quit_install",
      outcome: "error",
      applyMs: 1450,
      errorCode: "ShipIt failed at /Applications/Raft Desktop.app",
    });
    expect(install.error_code).toBe("other");
    expect(install.trigger).toBe("quit_install");
    expect(install.update_channel).toBe("experimental");
  });

  it("download interrupt_reason and total_bytes_all_attempts: closed, only where they apply", () => {
    const base = { updateChannel: "stable", fromVersion: "1.38.3", toVersion: "1.39.0", os: "darwin", arch: "arm64" } as const;
    const download = { ...base, mode: "patch", scenario: "routine", bytesDownloaded: 0, fullBytes: 128, downloadMs: 1, assembleMs: 0, verifyMs: 0, verifyOutcome: "skipped", attempt: 1 } as const;
    expect(buildDesktopUpdateDownloadAttrs({ ...download, interruptReason: "stalled", totalBytesAllAttempts: 2048.4 })).toMatchObject({
      interrupt_reason: "stalled", total_bytes_all_attempts: 2048,
    });
    // Anything outside the enum (an error text, a path) is "unknown", never passed through.
    expect(buildDesktopUpdateDownloadAttrs({ ...download, interruptReason: "ENOENT /Users/alice/x" }).interrupt_reason).toBe("unknown");
    const plain = buildDesktopUpdateDownloadAttrs(download);
    expect("interrupt_reason" in plain || "total_bytes_all_attempts" in plain).toBe(false);
    expect(DESKTOP_UPDATE_INTERRUPT_REASONS).toContain("aborted_by_quit");

  });

  it("download http_status_code and via_proxy: an integer 4xx / 5xx on a failure only, a boolean only; the new interrupt classes pass", () => {
    const base = { updateChannel: "stable", fromVersion: "1.46.0", toVersion: "1.47.0", os: "win32", arch: "x64" } as const;
    const download = { ...base, mode: "full", scenario: "routine", bytesDownloaded: 0, fullBytes: 128, downloadMs: 1, assembleMs: 0, verifyMs: 0, verifyOutcome: "skipped", attempt: 1 } as const;
    for (const reason of ["tls", "proxy", "connection_reset"] as const) {
      expect(DESKTOP_UPDATE_INTERRUPT_REASONS).toContain(reason);
      expect(buildDesktopUpdateDownloadAttrs({ ...download, interruptReason: reason }).interrupt_reason).toBe(reason);
    }
    expect(buildDesktopUpdateDownloadAttrs({ ...download, interruptReason: "http_status", httpStatusCode: 403, viaProxy: true })).toMatchObject({
      interrupt_reason: "http_status", http_status_code: 403, via_proxy: true,
    });
    expect(buildDesktopUpdateDownloadAttrs({ ...download, viaProxy: false }).via_proxy).toBe(false);
    for (const httpStatusCode of [200, 304, 600, 403.5, "403", Number.NaN]) {
      expect("http_status_code" in buildDesktopUpdateDownloadAttrs({ ...download, interruptReason: "http_status", httpStatusCode })).toBe(false);
    }
    // On a success (no interrupt_reason) there is no status to record.
    expect("http_status_code" in buildDesktopUpdateDownloadAttrs({ ...download, httpStatusCode: 503 })).toBe(false);
    // Only a boolean: never a proxy string.
    expect("via_proxy" in buildDesktopUpdateDownloadAttrs({ ...download, viaProxy: "PROXY corp.example:8080" })).toBe(false);
    const plain = buildDesktopUpdateDownloadAttrs(download);
    expect("http_status_code" in plain || "via_proxy" in plain).toBe(false);
  });

  it("download suspended_ms / suspend_count and stall_source: numbers clamped, the source closed and only on a stall", () => {
    const base = { updateChannel: "stable", fromVersion: "1.42.0", toVersion: "1.43.0", os: "darwin", arch: "arm64" } as const;
    const download = { ...base, mode: "full", scenario: "routine", bytesDownloaded: 0, fullBytes: 128, downloadMs: 1, assembleMs: 0, verifyMs: 0, verifyOutcome: "skipped", attempt: 1 } as const;
    expect(buildDesktopUpdateDownloadAttrs({ ...download, interruptReason: "suspended", suspendedMs: 600_000.6, suspendCount: 1 })).toMatchObject({
      interrupt_reason: "suspended", suspended_ms: 600_001, suspend_count: 1,
    });
    expect(buildDesktopUpdateDownloadAttrs({ ...download, suspendedMs: -5, suspendCount: 0 })).toMatchObject({ suspended_ms: 0, suspend_count: 0 });
    expect(buildDesktopUpdateDownloadAttrs({ ...download, interruptReason: "stalled", stallSource: "request_idle" }).stall_source).toBe("request_idle");
    expect(buildDesktopUpdateDownloadAttrs({ ...download, interruptReason: "stalled", stallSource: "/Users/alice" }).stall_source).toBe("watchdog");
    expect("stall_source" in buildDesktopUpdateDownloadAttrs({ ...download, interruptReason: "network", stallSource: "watchdog" })).toBe(false);
    const plain = buildDesktopUpdateDownloadAttrs(download);
    expect("suspended_ms" in plain || "suspend_count" in plain || "stall_source" in plain).toBe(false);
  });

  it("install error_class: closed, only where it applies", () => {
    const base = { updateChannel: "stable", fromVersion: "1.38.3", toVersion: "1.39.0", os: "darwin", arch: "arm64" } as const;
    const install = { ...base, mode: "patch", trigger: "user_click", applyMs: 0 } as const;
    expect(buildDesktopUpdateInstallAttrs({ ...install, outcome: "aborted", errorCode: "install_aborted", errorClass: "signature" }).error_class).toBe("signature");
    expect(buildDesktopUpdateInstallAttrs({ ...install, outcome: "error", errorClass: "Squirrel /Users/alice" }).error_class).toBe("unknown");
    expect("error_class" in buildDesktopUpdateInstallAttrs({ ...install, outcome: "launched", errorClass: "signature" })).toBe(false);
    expect(DESKTOP_UPDATE_INSTALL_ERROR_CLASSES).toContain("missing_file");
  });

  it("download reject_cause and patch_zip_bytes: closed, only on a refused patch (and the size on a built one)", () => {
    const base = { updateChannel: "stable", fromVersion: "1.40.0", toVersion: "1.42.0", os: "darwin", arch: "arm64" } as const;
    const full = { ...base, mode: "full", scenario: "cross_version", bytesDownloaded: 128, fullBytes: 128, downloadMs: 1, assembleMs: 0, verifyMs: 0, verifyOutcome: "ok", attempt: 2 } as const;
    expect(buildDesktopUpdateDownloadAttrs({ ...full, fallbackReason: "install_rejected", rejectCause: "requirement_mismatch", patchZipBytes: 310_000_000.4 })).toMatchObject({
      reject_cause: "requirement_mismatch", patch_zip_bytes: 310_000_000,
    });
    // The native error text (paths, a team id) is never passed through.
    expect(buildDesktopUpdateDownloadAttrs({ ...full, fallbackReason: "install_rejected", rejectCause: "Code signature at URL file:///Users/alice/x did not pass validation" }).reject_cause).toBe("other");
    // Only where the fallback is a refusal.
    const other = buildDesktopUpdateDownloadAttrs({ ...full, fallbackReason: "base_modified", rejectCause: "signature_invalid", patchZipBytes: 5 });
    expect("reject_cause" in other || "patch_zip_bytes" in other).toBe(false);
    // A built patch carries its zip's size, not a cause.
    const patch = { ...full, mode: "patch", attempt: 1 } as const;
    const built = buildDesktopUpdateDownloadAttrs({ ...patch, patchZipBytes: 310_000_000, rejectCause: "other" });
    expect(built.patch_zip_bytes).toBe(310_000_000);
    expect("reject_cause" in built).toBe(false);
    for (const bad of [0, -1, Number.NaN, "310000000"]) expect("patch_zip_bytes" in buildDesktopUpdateDownloadAttrs({ ...patch, patchZipBytes: bad })).toBe(false);
    expect(DESKTOP_UPDATE_REJECT_CAUSES).toContain("other");
  });

  it("download blockmap_fallback_reason and blockmap_estimate_bytes: closed, only when a differential was considered", () => {
    const base = { updateChannel: "stable", fromVersion: "1.63.1", toVersion: "1.64.0", os: "win32", arch: "x64" } as const;
    const full = { ...base, mode: "full", scenario: "routine", bytesDownloaded: 122_794_393, fullBytes: 122_794_393, downloadMs: 1, assembleMs: 0, verifyMs: 0, verifyOutcome: "ok", attempt: 1 } as const;
    expect(buildDesktopUpdateDownloadAttrs({ ...full, blockmapFallbackReason: "skipped_large", blockmapEstimateBytes: 115_673_161.4 })).toMatchObject({
      blockmap_fallback_reason: "skipped_large", blockmap_estimate_bytes: 115_673_161,
    });
    // Raw text from electron-updater never passes through.
    expect(buildDesktopUpdateDownloadAttrs({ ...full, blockmapFallbackReason: "sha512 checksum mismatch, expected abc" }).blockmap_fallback_reason).toBe("other");
    const none = buildDesktopUpdateDownloadAttrs({ ...full, blockmapEstimateBytes: 5 });
    expect("blockmap_fallback_reason" in none || "blockmap_estimate_bytes" in none).toBe(false);
    for (const bad of [-1, Number.NaN, "5"]) {
      expect("blockmap_estimate_bytes" in buildDesktopUpdateDownloadAttrs({ ...full, blockmapFallbackReason: "none", blockmapEstimateBytes: bad })).toBe(false);
    }
    expect(DESKTOP_UPDATE_BLOCKMAP_FALLBACK_REASONS).toContain("checksum_mismatch");
  });

  it("download reject_detail: the system's message, redacted, only on a refused patch", () => {
    const base = { updateChannel: "stable", fromVersion: "1.45.0", toVersion: "1.47.0", os: "darwin", arch: "arm64" } as const;
    const full = { ...base, mode: "full", scenario: "routine", bytesDownloaded: 128, fullBytes: 128, downloadMs: 1, assembleMs: 0, verifyMs: 0, verifyOutcome: "ok", attempt: 2 } as const;
    const known = { installDir: "/Applications/Raft.app", home: "/Users/alice", userName: "alice" };
    const rejected = (rejectDetail: unknown) => buildDesktopUpdateDownloadAttrs({
      ...full, fallbackReason: "install_rejected", rejectCause: "other", rejectDetail, knownDirs: known,
    }).reject_detail;
    expect(rejected("Code signature at URL file:///Users/alice/Library/Caches/com.raft.desktop.ShipIt/update.abc/Raft.app/ did not pass validation"))
      .toBe("Code signature at URL file:<home>/Library/Caches/com.raft.desktop.ShipIt/update.abc/Raft.app/ did not pass validation");
    expect(rejected("Failed to move /Applications/Raft.app for alice (owner ALICE)")).toBe("Failed to move <install> for <user> (owner <user>)");
    expect(rejected("installer for 5f0c6c1e-8f3c-4c55-9c1a-8a3b2f4d9e10 failed at /private/var/folders/x1/abc/T/u")).toBe("installer for <id> failed at <path>");
    expect(rejected("x".repeat(300))).toHaveLength(200);
    for (const none of [undefined, "", "   ", 42]) expect(rejected(none)).toBeUndefined();
    // Only where the fallback is a refusal.
    const other = buildDesktopUpdateDownloadAttrs({ ...full, fallbackReason: "base_modified", rejectDetail: "Code signature invalid", knownDirs: known });
    expect("reject_detail" in other).toBe(false);
  });

  it("carries a well-formed attempt_id from install through the receipt to applied, and accepts install mode swap", () => {
    const base = { updateChannel: "canary", fromVersion: "1.33.1", toVersion: "1.34.0", os: "win32", arch: "x64" } as const;
    const install = buildDesktopUpdateInstallAttrs({
      ...base, mode: "swap", trigger: "user_click", outcome: "launched", applyMs: 10, attemptId: "0123456789abcdef",
    });
    expect(install.mode).toBe("swap");
    expect(install.attempt_id).toBe("0123456789abcdef");
    // Anything but 16 lowercase hex is dropped, never passed through.
    for (const attemptId of ["C:\\Users\\alice", "0123456789ABCDEF", "0123", undefined, 42]) {
      const attrs = buildDesktopUpdateInstallAttrs({ ...base, mode: "full", trigger: "user_click", outcome: "launched", applyMs: 10, attemptId });
      expect("attempt_id" in attrs).toBe(false);
    }
    // swap is an install mode only: downloads and receipts keep the download's mode.
    expect(buildDesktopUpdateDownloadAttrs({
      ...base, mode: "swap" as never, scenario: "routine", bytesDownloaded: 1, fullBytes: 1, downloadMs: 1, assembleMs: 0, verifyMs: 0, verifyOutcome: "ok", attempt: 1,
    }).mode).toBe("full");

    const now = 1_763_731_200_000;
    const raw = serializeDesktopUpdateAppliedReceipt({
      ...base, mode: "blockmap", scenario: "routine", bytesDownloaded: 1, fullBytes: 1, attempts: 1, applyMs: 1, trigger: "user_click", attemptId: "0123456789abcdef", writtenAtMs: now,
    });
    expect(consumeDesktopUpdateAppliedReceipt(raw, "1.34.0", now)?.attempt_id).toBe("0123456789abcdef");
    const tampered = JSON.stringify({ ...JSON.parse(raw), attempt_id: "/Users/alice" });
    expect(parseDesktopUpdateAppliedReceipt(tampered)).not.toBeNull();
    expect(parseDesktopUpdateAppliedReceipt(tampered)?.attempt_id).toBeUndefined();
  });

  it("builds desktop.update.swap with closed outcome/reason, bounded timings and only a well-formed attempt_id", () => {
    const base = { updateChannel: "stable", fromVersion: "1.33.1", toVersion: "1.34.0", os: "win32", arch: "x64" } as const;
    expect(buildDesktopUpdateSwapAttrs({ ...base, outcome: "rolled_back", reason: "new_failed_to_start", attemptId: "0123456789abcdef", quitToNewMs: 312.4, stageMs: 9000, stageRoute: "extract" })).toEqual({
      update_channel: "stable", from_version: "1.33.1", to_version: "1.34.0", os: "win32", arch: "x64", attempt_id: "0123456789abcdef",
      outcome: "rolled_back", reason: "new_failed_to_start", quit_to_new_ms: 312, stage_ms: 9000, stage_route: "extract",
    });
    const odd = buildDesktopUpdateSwapAttrs({ ...base, outcome: "exploded", reason: "EACCES C:/Users/alice", attemptId: "nope", quitToNewMs: -1, stageMs: Number.NaN });
    expect(odd).toEqual({ update_channel: "stable", from_version: "1.33.1", to_version: "1.34.0", os: "win32", arch: "x64", outcome: "failed", reason: "other" });
    // Where a slow or failed swap spent its time; recovered marks the logon recovery.
    expect(buildDesktopUpdateSwapAttrs({
      ...base, outcome: "rolled_back", reason: "new_failed_to_start", attemptAtMs: 1_763_731_200_000, renameWaitMs: 1200, renameRetries: 11, newReadyMs: 40, startFailure: "exited", exitCode: -1073741819,
    })).toMatchObject({ attempt_at_ms: 1_763_731_200_000, rename_wait_ms: 1200, rename_retries: 11, new_ready_ms: 40, start_failure: "exited", exit_code: -1073741819 });
    expect(buildDesktopUpdateSwapAttrs({ ...base, outcome: "swapped", reason: "none", startFailure: "exited" })).not.toHaveProperty("start_failure");
    expect(buildDesktopUpdateSwapAttrs({ ...base, outcome: "rolled_back", reason: "interrupted" }).recovered).toBe(true);
    // The share's comparison group (winFolderSwapShare): kept, never folded into "other".
    expect(buildDesktopUpdateSwapAttrs({ ...base, outcome: "skipped", reason: "not_in_share" })).toMatchObject({ outcome: "skipped", reason: "not_in_share" });
  });

  it("builds the macOS bundle swap's records: its reasons kept, its timings bounded, stage timings on staged only", () => {
    const base = { updateChannel: "canary", fromVersion: "1.34.0-canary.1039", toVersion: "1.34.0-canary.1041", os: "darwin", arch: "arm64" } as const;
    expect(buildDesktopUpdateSwapAttrs({
      ...base, outcome: "swapped", reason: "none", attemptId: "0123456789abcdef", quitToNewMs: 260.4, newReadyMs: 1240, verifyMs: 412.6, exitWaitMs: 230, swapMs: 0.2, postVerifyMs: 980,
    })).toMatchObject({ os: "darwin", quit_to_new_ms: 260, new_ready_ms: 1240, verify_ms: 413, exit_wait_ms: 230, swap_ms: 0, post_verify_ms: 980 });
    for (const reason of [
      "helper_missing", "owner_mismatch", "quarantine_left", "bad_signature", "verify_timeout", "shipit_not_disarmed",
      "tcc_denied", "swap_unsupported", "bundle_in_use", "bundle_in_use_other_user", "rollback_refused",
      "installed_verify_failed", "app_did_not_quit", "native_check_in_flight",
    ]) {
      expect(buildDesktopUpdateSwapAttrs({ ...base, outcome: "skipped", reason }).reason).toBe(reason);
    }
    expect(buildDesktopUpdateSwapAttrs({ ...base, outcome: "swapped", reason: "none", verifyMs: -1, swapMs: Number.NaN })).not.toHaveProperty("verify_ms");
    const staged = buildDesktopUpdateSwapStageAttrs({ ...base, outcome: "staged", share: 1, stageMs: 4100, bytes: 120, extractMs: 600, verifyMs: 2400, prewarmMs: 1500 });
    expect(staged).toMatchObject({ outcome: "staged", extract_ms: 600, verify_ms: 2400, prewarm_ms: 1500 });
    const failed = buildDesktopUpdateSwapStageAttrs({ ...base, outcome: "failed", reason: "bad_signature", step: "signature", extractMs: 600, detail: "codesign: /Applications/Raft Desktop Canary.app/x" });
    expect(failed).toMatchObject({ reason: "bad_signature", step: "signature", detail: "codesign: <path>" });
    expect(failed).not.toHaveProperty("extract_ms");
    expect(failed).not.toHaveProperty("slept_ms");
    // macOS: a staging the Mac slept through (tried once more), and a tool's message after the stage paths' labels.
    const slept = buildDesktopUpdateSwapStageAttrs({
      ...base, outcome: "failed", reason: "extract_failed", step: "extract", retry: 1, sleptMs: 1_020_000,
      detail: "ditto exited 1: ditto: <stage>/extract/Raft.app/Contents: Permission denied", knownDirs: { home: "/Users/jane", userName: "jane" },
    });
    expect(slept).toMatchObject({ retry: 1, slept_ms: 1_020_000, detail: "ditto exited 1: ditto: <stage>/extract/Raft.app/Contents: Permission denied" });
    expect(buildDesktopUpdateSwapStageAttrs({ ...base, outcome: "staged", sleptMs: 0 })).not.toHaveProperty("slept_ms");
    expect(buildDesktopUpdateSwapStageAttrs({ ...base, outcome: "failed", detail: "codesign exited 3: /Users/jane/x: invalid", knownDirs: { home: "/Users/jane" } }).detail)
      .toBe("codesign exited 3: <home>/x: invalid");
    for (const step of ["quarantine", "signature", "prewarm", "prepare"]) {
      expect(buildDesktopUpdateSwapStageAttrs({ ...base, outcome: "failed", reason: "other", step }).step).toBe(step);
    }
  });

  it("says how the macOS helper's exit wait ended and what lingered, as closed values and counts only", () => {
    const base = { updateChannel: "canary", fromVersion: "1.55.0", toVersion: "1.56.0", os: "darwin", arch: "arm64", outcome: "swapped", reason: "none" } as const;
    // An earlier launch's crashpad handler stopped after the grace: the 15 s bound no longer waited.
    expect(buildDesktopUpdateSwapAttrs({ ...base, exitWaitMs: 1020, exitWaitEnd: "crashpad_stopped", crashpadCount: 2, crashpadStale: 1 }))
      .toMatchObject({ exit_wait_ms: 1020, exit_wait_end: "crashpad_stopped", crashpad_count: 2, crashpad_stale: 1 });
    for (const end of DESKTOP_UPDATE_SWAP_EXIT_WAIT_ENDS) {
      expect(buildDesktopUpdateSwapAttrs({ ...base, exitWaitEnd: end }).exit_wait_end).toBe(end);
    }
    // The bound: what was still running, deduplicated and sorted, unknown kinds and paths folded into "other", never cut.
    const bound = buildDesktopUpdateSwapAttrs({
      ...base, exitWaitMs: 15_100, exitWaitEnd: "bound", crashpadCount: 1, crashpadStale: 0,
      lingering: ["crashpad", "computer_installer", "crashpad", "/Users/alice/Applications/Raft.app/Contents/MacOS/Raft"],
    });
    expect(bound).toMatchObject({ exit_wait_end: "bound", lingering: "computer_installer,crashpad,other", crashpad_stale: 0 });
    const many = buildDesktopUpdateSwapAttrs({ ...base, lingering: [...DESKTOP_UPDATE_SWAP_LINGER_KINDS] }).lingering ?? "";
    expect(many.split(",")).toEqual([...DESKTOP_UPDATE_SWAP_LINGER_KINDS].sort());
    // Older helpers send none of these; odd values never pass through.
    const old = buildDesktopUpdateSwapAttrs({ ...base, exitWaitMs: 230 });
    for (const key of ["exit_wait_end", "lingering", "crashpad_count", "crashpad_stale"]) expect(old).not.toHaveProperty(key);
    const odd = buildDesktopUpdateSwapAttrs({ ...base, exitWaitEnd: "/tmp/x", lingering: "crashpad", crashpadCount: -1, crashpadStale: Number.NaN });
    expect(odd.exit_wait_end).toBe("other");
    for (const key of ["lingering", "crashpad_count", "crashpad_stale"]) expect(odd).not.toHaveProperty(key);
    expect(buildDesktopUpdateSwapAttrs({ ...base, lingering: [] })).not.toHaveProperty("lingering");
  });

  it("serializes and parses the persisted applied receipt with strict allowlisting (no URLs, paths, or user IDs)", () => {
    const now = 1_763_731_200_000;
    const serialized = serializeDesktopUpdateAppliedReceipt({
      updateChannel: "experimental",
      fromVersion: "1.33.1",
      toVersion: "1.34.0",
      os: "darwin",
      arch: "arm64",
      mode: "patch",
      scenario: "routine",
      bytesDownloaded: 1_180_000, // cumulative across 2 attempts
      fullBytes: 128_000_000,
      attempts: 2,
      applyMs: 1200,
      writtenAtMs: now,
    });

    // Simulate extra unexpected fields injected into the JSON file on disk
    const polluted = JSON.stringify({
      ...JSON.parse(serialized),
      downloadUrl: "https://hands.build/secret-token/patch.zst",
      localPath: "/Users/alice/Applications/Raft Desktop.app",
      userId: "user-123",
    });

    const parsed = parseDesktopUpdateAppliedReceipt(polluted);
    assert.ok(parsed);
    expect(Object.keys(parsed).sort()).toEqual([
      "apply_ms",
      "arch",
      "attempts",
      "bytes_downloaded",
      "from_version",
      "full_bytes",
      "mode",
      "os",
      "scenario",
      "schemaVersion",
      "to_version",
      "update_channel",
      "written_at_ms",
    ]);
    expect("downloadUrl" in parsed).toBe(false);
    expect("localPath" in parsed).toBe(false);
    expect("userId" in parsed).toBe(false);

    const attrs = desktopUpdateAppliedAttrsFromReceipt(parsed);
    expect(attrs).toEqual({
      update_channel: "experimental",
      from_version: "1.33.1",
      to_version: "1.34.0",
      os: "darwin",
      arch: "arm64",
      mode: "patch",
      scenario: "routine",
      bytes_downloaded: 1_180_000,
      full_bytes: 128_000_000,
      attempts: 2,
      apply_ms: 1200,
    });
    // A receipt with no trigger (written by an older version) stays valid; a known one is kept, any other dropped.
    expect(parsed.trigger).toBeUndefined();
    const withTrigger = (trigger: string) => parseDesktopUpdateAppliedReceipt(JSON.stringify({ ...JSON.parse(serialized), trigger }));
    const quit = withTrigger("quit_install");
    assert.ok(quit);
    expect(desktopUpdateAppliedAttrsFromReceipt(quit).trigger).toBe("quit_install");
    const unknown = withTrigger("/Users/alice");
    assert.ok(unknown);
    expect("trigger" in unknown).toBe(false);
  });

  it("drops persisted applied receipts on version mismatch (failed/cancelled install) or 7-day expiry", () => {
    const writtenAtMs = 1_763_731_200_000;
    const raw = serializeDesktopUpdateAppliedReceipt({
      updateChannel: "experimental",
      fromVersion: "1.33.1",
      toVersion: "1.34.0",
      os: "darwin",
      arch: "arm64",
      mode: "patch",
      scenario: "routine",
      bytesDownloaded: 590_000,
      fullBytes: 128_000_000,
      attempts: 1,
      applyMs: 1200,
      writtenAtMs,
    });

    // Old version booted instead of 1.34.0 -> MUST NOT emit `applied`
    expect(consumeDesktopUpdateAppliedReceipt(raw, "1.33.1", writtenAtMs + 5_000)).toBeNull();
    // Unrelated version booted -> MUST NOT emit `applied`
    expect(consumeDesktopUpdateAppliedReceipt(raw, "1.35.0", writtenAtMs + 5_000)).toBeNull();
    // Receipt older than 7 days -> expired, MUST NOT emit `applied`
    expect(
      consumeDesktopUpdateAppliedReceipt(raw, "1.34.0", writtenAtMs + DESKTOP_UPDATE_APPLIED_RECEIPT_MAX_AGE_MS + 1),
    ).toBeNull();
    // Matching target version within 7 days -> emits clean attrs without written_at_ms
    const ok = consumeDesktopUpdateAppliedReceipt(raw, "1.34.0", writtenAtMs + 60_000);
    expect(ok).toEqual({
      update_channel: "experimental",
      from_version: "1.33.1",
      to_version: "1.34.0",
      os: "darwin",
      arch: "arm64",
      mode: "patch",
      scenario: "routine",
      bytes_downloaded: 590_000,
      full_bytes: 128_000_000,
      attempts: 1,
      apply_ms: 1200,
    });
  });

  it("adds the new launch's click_to_relaunch_ms only when it was a click, and its launch_id, never in the receipt", () => {
    const writtenAtMs = 1_763_731_200_000;
    const launchId = "3f2b8c1e-9a4d-4e6f-8b7a-1c2d3e4f5a6b";
    const raw = serializeDesktopUpdateAppliedReceipt({
      updateChannel: "stable", fromVersion: "1.33.1", toVersion: "1.34.0", os: "darwin", arch: "arm64", mode: "patch",
      scenario: "routine", bytesDownloaded: 590_000, fullBytes: 128_000_000, attempts: 1, applyMs: 1200, writtenAtMs,
    });
    expect(raw).not.toContain("launch_id");
    expect(raw).not.toContain("click_to_relaunch_ms");
    const now = writtenAtMs + 60_000;

    const clicked = consumeDesktopUpdateAppliedReceipt(raw, "1.34.0", now, 4500, { clickToRelaunchMs: 9000, launchId });
    expect(clicked).toMatchObject({ relaunch_ms: 4500, click_to_relaunch_ms: 9000, launch_id: launchId });

    // Installed on quit (no click): no click_to_relaunch_ms, the launch id still joins boot_timing.
    const onQuit = consumeDesktopUpdateAppliedReceipt(raw, "1.34.0", now, null, { clickToRelaunchMs: null, launchId });
    expect(onQuit).not.toHaveProperty("click_to_relaunch_ms");
    expect(onQuit).not.toHaveProperty("relaunch_ms");
    expect(onQuit?.launch_id).toBe(launchId);

    // A negative or non-finite time and an ill-shaped id are dropped, never passed through.
    for (const bad of [{ clickToRelaunchMs: -1, launchId: "user@example.com" }, { clickToRelaunchMs: Number.NaN, launchId: launchId.toUpperCase() }]) {
      const out = consumeDesktopUpdateAppliedReceipt(raw, "1.34.0", now, null, bad);
      expect(out).not.toHaveProperty("click_to_relaunch_ms");
      expect(out).not.toHaveProperty("launch_id");
    }
    // Clamped to the 24 h ceiling like the other durations.
    expect(consumeDesktopUpdateAppliedReceipt(raw, "1.34.0", now, null, { clickToRelaunchMs: 1e12 })?.click_to_relaunch_ms).toBe(24 * 60 * 60 * 1000);
  });

  it("rejects receipts with invalid version tokens, missing required fields, or unknown schema versions", () => {
    expect(() =>
      serializeDesktopUpdateAppliedReceipt({
        updateChannel: "stable",
        fromVersion: "https://hands.build/1.33.1",
        toVersion: "1.34.0",
        os: "darwin",
        arch: "arm64",
        mode: "patch",
        scenario: "routine",
        bytesDownloaded: 590_000,
        fullBytes: 128_000_000,
        attempts: 1,
        applyMs: 1200,
      }),
    ).toThrow(/valid compact/);

    expect(parseDesktopUpdateAppliedReceipt("{not-json")).toBeNull();
    expect(parseDesktopUpdateAppliedReceipt(JSON.stringify({ schemaVersion: 2 }))).toBeNull();
    expect(
      parseDesktopUpdateAppliedReceipt(
        JSON.stringify({
          schemaVersion: 1,
          written_at_ms: Date.now(),
          update_channel: "stable",
          from_version: "/Users/me/1.33.1",
          to_version: "1.34.0",
          os: "darwin",
          arch: "arm64",
          mode: "patch",
          scenario: "routine",
          bytes_downloaded: 100,
          full_bytes: 200,
          attempts: 1,
          apply_ms: 50,
        }),
      ),
    ).toBeNull();
  });
});

describe("desktop.update.swap_stage detail redaction", () => {
  const known = {
    installDir: "C:\\Users\\Bob\\AppData\\Local\\Programs\\Raft Desktop",
    localAppData: "C:\\Users\\Bob\\AppData\\Local",
    home: "C:\\Users\\Bob",
    userName: "bob",
  };

  it("replaces the known folders first (longest first, any slash or case), then every other path", () => {
    expect(redactDesktopUpdateDetail("EPERM: operation not permitted, rmdir 'c:/users/bob/appdata/local/programs/raft desktop.next'", known))
      .toBe("EPERM: operation not permitted, rmdir '<install>.next'");
    expect(redactDesktopUpdateDetail("ENOENT, open 'C:\\Users\\Bob\\AppData\\Local\\raft-desktop-updater\\app-64.7z'", known))
      .toBe("ENOENT, open '<localappdata>\\raft-desktop-updater\\app-64.7z'");
    expect(redactDesktopUpdateDetail("EACCES 'C:\\Users\\Bob\\Desktop\\x.txt'", known)).toBe("EACCES '<home>\\Desktop\\x.txt'");
    // No known folders: every path goes, quoted ones up to their quote, unquoted ones to the end of the line.
    expect(redactDesktopUpdateDetail("rename 'C:\\Users\\Jane Doe\\a' -> 'D:/x/y'")).toBe("rename '<path>' -> '<path>'");
    expect(redactDesktopUpdateDetail("locked by \\\\?\\C:\\Users\\Jane Doe\\a b c")).toBe("locked by <path>");
    expect(redactDesktopUpdateDetail("on \\\\corp-fs\\homes\\jane\\Raft\nnext line")).toBe("on <path> next line");
    expect(redactDesktopUpdateDetail("at C:\\Users\\Jane Doe\\x and more")).toBe("at <path>");
    // NT device paths, as some Win32 errors print them.
    expect(redactDesktopUpdateDetail("locked by \\Device\\HarddiskVolume3\\Users\\Jane Doe\\AppData\\x.dll")).toBe("locked by <path>");
    expect(redactDesktopUpdateDetail("open '\\Device\\HarddiskVolume3\\Users\\jane\\a' failed")).toBe("open '<path>' failed");
    // A lone backslash word is not a path, and the placeholders already put in stay as they are.
    expect(redactDesktopUpdateDetail("got \\x then \\n")).toBe("got \\x then \\n");
    expect(redactDesktopUpdateDetail("rmdir 'c:/users/bob/appdata/local/programs/raft desktop.next\\sub\\x'", known))
      .toBe("rmdir '<install>.next\\sub\\x'");
    expect(redactDesktopUpdateDetail("open '/home/jane/.config/raft/x'")).toBe("open '<path>'");
  });

  it("removes the account name outside paths, GUIDs and long hex runs, then cuts to 200 characters", () => {
    expect(redactDesktopUpdateDetail("owner BOB denied", known)).toBe("owner <user> denied");
    expect(redactDesktopUpdateDetail("bobcat stays", known)).toBe("bobcat stays");
    expect(redactDesktopUpdateDetail("key c1eb0c48-4051-58db-9078-86effc1fa006 sha 0123456789abcdef0123 ok")).toBe("key <id> sha <id> ok");
    expect(redactDesktopUpdateDetail("7za exited 2")).toBe("7za exited 2");
    expect(redactDesktopUpdateDetail("missing resources/app.asar, extra stray.dll")).toBe("missing resources/app.asar, extra stray.dll");
    const long = redactDesktopUpdateDetail(`x${" y".repeat(300)}`);
    expect(long?.length).toBe(200);
    expect(redactDesktopUpdateDetail("   ")).toBeNull();
    expect(redactDesktopUpdateDetail(42)).toBeNull();
  });

  it("builds the record: step / errno / detail on failures only, errno a Node code or nothing", () => {
    const common = { updateChannel: "stable", fromVersion: "1.0.0", toVersion: "1.1.0", os: "win32", arch: "x64" };
    expect(buildDesktopUpdateSwapStageAttrs({ ...common, outcome: "staged", share: 0.1, stageMs: 900, bytes: 5, retry: 0, step: "extract", errno: "EBUSY", detail: "x" })).toEqual({
      update_channel: "stable", from_version: "1.0.0", to_version: "1.1.0", os: "win32", arch: "x64",
      outcome: "staged", reason: "none", route: "extract", share: 0.1, stage_ms: 900, bytes: 5, retry: 0,
    });
    const failed = buildDesktopUpdateSwapStageAttrs({
      ...common, outcome: "failed", reason: "not_writable", step: "probe_dir", errno: "EPERM", detail: "EPERM: mkdir 'C:\\Users\\Bob\\x.next'", retry: 0,
    });
    expect(failed).toMatchObject({ outcome: "failed", reason: "not_writable", step: "probe_dir", errno: "EPERM", detail: "EPERM: mkdir '<path>'" });
    expect(sanitizeDesktopUpdateErrno("ENOTEMPTY")).toBe("ENOTEMPTY");
    // Node's code for a Windows error it cannot map (some sharing violations).
    expect(sanitizeDesktopUpdateErrno("UNKNOWN")).toBe("UNKNOWN");
    for (const bad of ["-4082", "ebusy", "EBUSY: resource busy", "unknown", "UNKNOWN2", 4082, undefined]) expect(sanitizeDesktopUpdateErrno(bad)).toBeNull();
  });
});
