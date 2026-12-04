import assert from "node:assert/strict";
import { describe, expect, it } from "vitest";
import {
  DESKTOP_UPDATE_APPLIED_RECEIPT_MAX_AGE_MS,
  DESKTOP_UPDATE_ERROR_CODES,
  DESKTOP_UPDATE_FALLBACK_REASONS,
  DESKTOP_UPDATE_INSTALL_ERROR_CLASSES,
  DESKTOP_UPDATE_INTERRUPT_REASONS,
  DESKTOP_UPDATE_REJECT_CAUSES,
  DESKTOP_UPDATE_TRACE_FAMILIES,
  buildDesktopUpdateCheckAttrs,
  buildDesktopUpdateDownloadAttrs,
  buildDesktopUpdateInstallAttrs,
  buildDesktopUpdateSwapAttrs,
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

  it("download interrupt_reason and total_bytes_all_attempts, install error_class: closed, only where they apply", () => {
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
