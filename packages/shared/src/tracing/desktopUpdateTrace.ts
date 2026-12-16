/**
 * Shared closed-enum contract and persisted-receipt schema for Raft Desktop
 * auto-update telemetry (`desktop.update.check`, `desktop.update.download`,
 * `desktop.update.install`, `desktop.update.applied`).
 *
 * Emitted from the Desktop renderer via `emitWebEvent` / `BasicTracer(webTraceSink)`
 * (`service = 'slock-web'`, `client_platform = 'desktop_app'`) after main-process
 * `autoUpdater.ts` forwards events over IPC (#proj-deskop:b40e216b / #proj-deskop:#20).
 *
 * Privacy & cardinality invariants:
 *   - No user IDs, machine IDs, local filesystem paths, download URLs, or raw
 *     Electron/OS error strings anywhere in attributes or the persisted receipt.
 *   - The one id is `attempt_id`: random per install attempt (never derived from
 *     the user, the machine or the install), so it links that attempt's
 *     `install` and `applied` records and nothing else.
 *   - `applied` also carries `launch_id`: the new process's in-memory random
 *     launch id (apps/desktop/src/main/launchId.ts), the same one its pages put
 *     on `slock.web.boot_timing`, so a click joins to the content it led to.
 *     Never written to the receipt or anywhere else on disk.
 *   - Every enum field is closed; unknown `scenario` values fail fast instead of
 *     silently polluting the `routine` baseline.
 *   - Version fields accept only compact semver-like tokens (never paths/URLs).
 *   - `update_channel` (not `channel`) names the desktop release channel so it
 *     never collides with Raft's chat `channel` dimension in `slock-web`.
 *
 * Multi-window deduplication invariant (for `apps/desktop` main-process wiring):
 *   - The cross-restart `desktop.update.applied` receipt MUST be read once by the
 *     main process during startup and deleted as its record is forwarded (at once
 *     when it is rejected, so a run that never forwards it leaves it), validated via
 *     `consumeDesktopUpdateAppliedReceipt(raw, app.getVersion())`, and forwarded
 *     to at most one renderer window so multi-window sessions never double-emit.
 */

export const DESKTOP_UPDATE_TRACE_FAMILIES = [
  "desktop.update.check",
  "desktop.update.download",
  "desktop.update.install",
  "desktop.update.applied",
  "desktop.update.swap",
  "desktop.update.swap_stage",
] as const;

export type DesktopUpdateTraceFamily = (typeof DESKTOP_UPDATE_TRACE_FAMILIES)[number];

export const DESKTOP_UPDATE_CHANNELS = ["stable", "experimental", "alpha", "canary", "other"] as const;
export type DesktopUpdateChannel = (typeof DESKTOP_UPDATE_CHANNELS)[number];

export const DESKTOP_UPDATE_MODES = ["patch", "blockmap", "full"] as const;
export type DesktopUpdateMode = (typeof DESKTOP_UPDATE_MODES)[number];

/**
 * `desktop.update.install` mode: how the update was downloaded, or `swap` when
 * Windows installs it by swapping a pre-staged install folder instead of
 * running the installer. An attempt with mode=swap that is followed by neither
 * a swap result nor `applied` is the failure the swap rollout counts first.
 */
export const DESKTOP_UPDATE_INSTALL_MODES = [...DESKTOP_UPDATE_MODES, "swap"] as const;
export type DesktopUpdateInstallMode = (typeof DESKTOP_UPDATE_INSTALL_MODES)[number];

/**
 * A random install-attempt id: 16 lowercase hex characters (64 bits), minted
 * per attempt by the desktop main process. The one raw id these families carry
 * (RFC 040 Q8 exception); the trace-upload worker drops any other shape.
 */
export type DesktopUpdateAttemptId = string & { readonly __brand: "DesktopUpdateAttemptId" };

const ATTEMPT_ID_RE = /^[0-9a-f]{16}$/;

/** The attempt id if it has the contract's shape (the brand's only mint); anything else is null, never passed through. */
export function sanitizeDesktopUpdateAttemptId(value: unknown): DesktopUpdateAttemptId | null {
  return typeof value === "string" && ATTEMPT_ID_RE.test(value) ? (value as DesktopUpdateAttemptId) : null;
}

function attemptIdAttr(value: unknown): { attempt_id?: DesktopUpdateAttemptId } {
  const attemptId = sanitizeDesktopUpdateAttemptId(value);
  return attemptId ? { attempt_id: attemptId } : {};
}

/** A Desktop launch id's shape (launchId.ts: crypto.randomUUID, lowercase v4); the trace-upload worker checks the same. */
const LAUNCH_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** The launch id if it has that shape; anything else is null, never passed through. */
export function sanitizeDesktopUpdateLaunchId(value: unknown): string | null {
  return typeof value === "string" && LAUNCH_ID_RE.test(value) ? value : null;
}

/**
 * Deterministic scenario classification for why the legacy updater would have
 * downloaded either a routine blockmap (~9.5 MB) or a full package (~115-128 MB).
 *
 * Precedence when multiple conditions apply:
 *   electron_upgrade > first_install > cache_miss > cross_version > routine
 *
 * Boundary between `routine` and `cross_version`:
 *   - `routine`: upgrading from the immediately preceding release on the same
 *     channel (single release hop), same Electron runtime, with an intact local
 *     updater baseline/cache.
 *   - `cross_version`: skipping one or more intermediate releases on the same
 *     channel (multi-hop, e.g. 1.32.0 -> 1.34.0), same Electron runtime, with
 *     an intact local baseline/cache. Separated from `routine` so multi-hop
 *     patch sizes do not skew single-hop daily baselines.
 */
export const DESKTOP_UPDATE_SCENARIOS = [
  "routine",
  "cross_version",
  "first_install",
  "electron_upgrade",
  "cache_miss",
] as const;
export type DesktopUpdateScenario = (typeof DESKTOP_UPDATE_SCENARIOS)[number];

export const DESKTOP_UPDATE_OS = ["darwin", "win32", "linux", "other"] as const;
export type DesktopUpdateOs = (typeof DESKTOP_UPDATE_OS)[number];

export const DESKTOP_UPDATE_ARCH = ["arm64", "x64", "other"] as const;
export type DesktopUpdateArch = (typeof DESKTOP_UPDATE_ARCH)[number];

export const DESKTOP_UPDATE_CHECK_OUTCOMES = ["none", "available", "error"] as const;
export type DesktopUpdateCheckOutcome = (typeof DESKTOP_UPDATE_CHECK_OUTCOMES)[number];

/**
 * Closed fallback reason codes when a patch update falls back to blockmap/full.
 * Aligned with apps/desktop patcher & updater failure modes (never raw strings).
 */
export const DESKTOP_UPDATE_FALLBACK_REASONS = [
  "none",
  "no_patch",
  "base_version_mismatch",
  "base_missing",
  "base_modified",
  /** The installed Mac app is the universal build (website DMG): a patch from the one-chip build cannot apply. */
  "base_universal",
  "bad_signature",
  "patch_corrupt",
  "verify_failed",
  "unsupported_format",
  "download_failed",
  "install_rejected",
  "unsupported_platform",
  "other",
] as const;
export type DesktopUpdateFallbackReason = (typeof DESKTOP_UPDATE_FALLBACK_REASONS)[number];

/**
 * Why electron-updater's blockmap (differential) download did not deliver the update and the full file
 * was downloaded instead (`blockmap_fallback_reason`; Windows NSIS installer). `none`: the differential
 * download was planned and delivered it. The desktop app's own check, before any range is fetched:
 *   - `skipped_large`: the plan would fetch at least DESKTOP_UPDATE_BLOCKMAP_MAX_SHARE of the full file;
 *   - `base_mismatch`: the cached installer it would copy unchanged blocks from is not the file the old
 *     blockmap describes (its size differs), so the assembled file could never match the feed's sha512;
 *   - `base_missing`: there is no cached installer to copy from.
 * electron-updater's own fallback, read off its log line (a closed class, never the text):
 *   - `checksum_mismatch`: every range came, the assembled file's sha512 was not the feed's;
 *   - `blockmap_unavailable`: a blockmap could not be fetched or parsed (before any range);
 *   - `version_mismatch`: the two blockmaps are of different formats;
 *   - `range_unsupported`: the server did not answer the range request(s) as ranges;
 *   - `http_status` / `network`: a range request failed;
 *   - `other`: anything else.
 */
export const DESKTOP_UPDATE_BLOCKMAP_FALLBACK_REASONS = [
  "none",
  "skipped_large",
  "base_mismatch",
  "base_missing",
  "checksum_mismatch",
  "blockmap_unavailable",
  "version_mismatch",
  "range_unsupported",
  "http_status",
  "network",
  "other",
] as const;
export type DesktopUpdateBlockmapFallbackReason = (typeof DESKTOP_UPDATE_BLOCKMAP_FALLBACK_REASONS)[number];
/** At or above this share of the full file a differential download is not tried (`skipped_large`). */
export const DESKTOP_UPDATE_BLOCKMAP_MAX_SHARE = 0.7;

/**
 * Why a download attempt (`desktop.update.download`, ok=false) did not finish:
 * a closed class derived in the desktop main process, never the error text.
 *   - `stalled`: no new bytes for the no-progress bound (a request idle for 60 s,
 *     or the download-level watchdog), so the updater gave the attempt up;
 *   - `timeout`: a connect / socket timeout reported by the network stack;
 *   - `network`: connection refused / DNS / offline (a reset, a TLS or a proxy
 *     failure has its own class from the version that added them; older
 *     versions count those here, or as `unknown`);
 *   - `connection_reset`: the connection was reset or closed under the request
 *     (ECONNRESET, net::ERR_CONNECTION_RESET / _CLOSED, socket hang up), what a
 *     TLS-inspecting middlebox (proxy, antivirus) that drops the stream looks like;
 *   - `tls`: the TLS handshake or certificate check failed (net::ERR_CERT_*,
 *     net::ERR_SSL_*, an untrusted / self-signed / expired certificate);
 *   - `proxy`: the proxy refused or could not carry the request
 *     (net::ERR_PROXY_*, ERR_TUNNEL_CONNECTION_FAILED, a PAC that failed);
 *   - `http_status`: the server answered 4xx / 5xx (`http_status_code` says which);
 *   - `disk` / `permission`: the file could not be written;
 *   - `integrity`: what arrived was not the feed's sha512;
 *   - `aborted_by_quit`: the app quit with the download in flight (best effort:
 *     sent as the app quits);
 *   - `suspended`: the machine slept (60 s or more) with the download in flight
 *     and the updater gave the attempt up on wake (its connection is most likely
 *     dead) to start again shortly; `suspended_ms` says how long it slept;
 *   - `unknown`: anything else.
 * Absent on a successful download and on a patch that failed for a reason
 * other than its download (base_modified, verify_failed, ...): fallback_reason
 * already says why.
 */
export const DESKTOP_UPDATE_INTERRUPT_REASONS = [
  "stalled",
  "timeout",
  "network",
  "http_status",
  "disk",
  "permission",
  "integrity",
  "aborted_by_quit",
  "suspended",
  "unknown",
  "tls",
  "proxy",
  "connection_reset",
] as const;
export type DesktopUpdateInterruptReason = (typeof DESKTOP_UPDATE_INTERRUPT_REASONS)[number];

/**
 * What gave a download attempt up as `stalled` (interrupt_reason stalled only):
 *   - `watchdog`: the updater's attempt-level watchdog (no new byte for its bound);
 *   - `request_idle`: one request with no response data for its idle timeout.
 */
export const DESKTOP_UPDATE_STALL_SOURCES = ["watchdog", "request_idle"] as const;
export type DesktopUpdateStallSource = (typeof DESKTOP_UPDATE_STALL_SOURCES)[number];

/**
 * Why macOS (Squirrel) refused an update built from a patch (fallback_reason
 * install_rejected): a closed class of the native error, derived in the desktop
 * main process; the error text itself stays in the local log.
 *   - `signature_invalid`: the new app's code signature did not validate
 *     (modified or missing sealed resource, not signed, invalid signature);
 *   - `requirement_mismatch`: valid, but not the running app's designated
 *     requirement (another team or identifier);
 *   - `bundle_not_found`: no app bundle matching this one in the unpacked update;
 *   - `extract_failed`: the zip could not be unpacked (ditto);
 *   - `disk_space` / `permission`: the update could not be written;
 *   - `fetch_failed`: Squirrel could not fetch the zip from the updater's
 *     loopback proxy (timeout, connection, HTTP status);
 *   - `other`: anything else.
 */
export const DESKTOP_UPDATE_REJECT_CAUSES = [
  "signature_invalid",
  "requirement_mismatch",
  "bundle_not_found",
  "extract_failed",
  "disk_space",
  "permission",
  "fetch_failed",
  "other",
] as const;
export type DesktopUpdateRejectCause = (typeof DESKTOP_UPDATE_REJECT_CAUSES)[number];

/**
 * `desktop.update.install` outcome aborted / error: what class of failure ended
 * the install attempt (closed; the error text is never recorded). `stalled`:
 * the native install did not start within its bound.
 */
export const DESKTOP_UPDATE_INSTALL_ERROR_CLASSES = [
  "stalled",
  "signature",
  "permission",
  "disk",
  "network",
  "http_status",
  "missing_file",
  "unknown",
] as const;
export type DesktopUpdateInstallErrorClass = (typeof DESKTOP_UPDATE_INSTALL_ERROR_CLASSES)[number];

export const DESKTOP_UPDATE_VERIFY_OUTCOMES = ["ok", "mismatch", "skipped", "error"] as const;
export type DesktopUpdateVerifyOutcome = (typeof DESKTOP_UPDATE_VERIFY_OUTCOMES)[number];

export const DESKTOP_UPDATE_INSTALL_OUTCOMES = ["staged", "launched", "aborted", "error"] as const;
export type DesktopUpdateInstallOutcome = (typeof DESKTOP_UPDATE_INSTALL_OUTCOMES)[number];

export const DESKTOP_UPDATE_INSTALL_TRIGGERS = ["user_click", "quit_install"] as const;
export type DesktopUpdateInstallTrigger = (typeof DESKTOP_UPDATE_INSTALL_TRIGGERS)[number];

/**
 * Closed error codes for `desktop.update.check` and `desktop.update.install`.
 * Raw Electron / OS error messages often embed local paths or download URLs and
 * must never be passed through.
 */
export const DESKTOP_UPDATE_ERROR_CODES = [
  "network_error",
  "timeout",
  "http_error",
  "invalid_manifest",
  "signature_error",
  "disk_space",
  "permission_denied",
  "install_rejected",
  "install_aborted",
  "service_stop_failed",
  "unsupported_platform",
  "other",
] as const;
export type DesktopUpdateErrorCode = (typeof DESKTOP_UPDATE_ERROR_CODES)[number];

/**
 * `desktop.update.swap`: one per Windows folder-swap attempt (#proj-desktop:#42) or macOS bundle-swap attempt
 * (`os = darwin`, apps/desktop/src/main/macSwap; ShipIt instead of NSIS when skipped),
 * sent by the version that starts after it (the new one, or the old one after a
 * rollback), or by the old one at the click when it could not swap (`skipped`,
 * then the click installs with NSIS).
 */
export const DESKTOP_UPDATE_SWAP_OUTCOMES = ["swapped", "rolled_back", "failed", "skipped"] as const;
export type DesktopUpdateSwapOutcome = (typeof DESKTOP_UPDATE_SWAP_OUTCOMES)[number];

export const DESKTOP_UPDATE_SWAP_REASONS = [
  "none",
  /** The install folder stayed locked and the old app had exited. */
  "access_denied",
  /** The install folder stayed locked while the old app still ran. */
  "processes_running",
  "new_failed_to_start",
  "stage_missing",
  "no_space",
  "not_writable",
  "custom_install_dir",
  "admin_install",
  /** Windows refused to start the helper (Smart App Control, antivirus). */
  "helper_blocked",
  /**
   * Staging: the helper ran but failed before it could read the registry (an NTSTATUS exit such as 0xC0000135,
   * STATUS_DLL_NOT_FOUND; a timeout; it could not be spawned). `detail` has the exit code.
   */
  "helper_failed",
  /** The helper or 7-Zip is missing or differs from the sha256 this build recorded. */
  "helper_hash_mismatch",
  "installer_mismatch",
  "payload_not_found",
  "extract_failed",
  "verify_failed",
  /** A `<dir>.old` that could not be removed, or a `.old` / `.next` that is not ours (no app exe, manifest or staging mark, and not empty: never deleted). */
  "old_left_over",
  "recover_unavailable",
  "rollback_failed",
  /** Finished by the logon recovery after the helper was stopped mid-swap. */
  "interrupted",
  /** A swap to this version failed before: it installs with NSIS. */
  "previous_failed",
  /** This install is outside the feed's winFolderSwapShare (its per-install draw): NSIS, the comparison group. */
  "not_in_share",
  // macOS bundle swap (os = darwin); each one installs with ShipIt instead, when the app is still up.
  /** The build carries no helper (Contents/Helpers/raft-update-swap). */
  "helper_missing",
  /** The app (or its stage folder) is another user's, or its path has a symlink. */
  "owner_mismatch",
  /** com.apple.quarantine stayed on the staged bundle. */
  "quarantine_left",
  /** The staged bundle failed `codesign --verify --deep --strict` against the pinned requirement (Apple anchor, Raft's Team ID, the bundle id). */
  "bad_signature",
  /** The helper's check before the quit took longer than its bound (20 s). */
  "verify_timeout",
  /** The ShipIt job prestaging armed could not be removed: two installers must never run. */
  "shipit_not_disarmed",
  /** The swap was refused by policy (EPERM: App Management / SIP), not by the folder's permissions. */
  "tcc_denied",
  /** The volume cannot RENAME_SWAP (not APFS). */
  "swap_unsupported",
  /** A process of this user's stayed in the bundle past the bound after the quit: no swap, the old app again. */
  "bundle_in_use",
  /** Another macOS user runs this app: no swap this time, the next click tries again (not ShipIt). */
  "bundle_in_use_other_user",
  /** The new version did not start, but the swapped-out bundle no longer had its recorded tree hash: not swapped back. */
  "rollback_refused",
  /** The bundle just swapped in failed its signature check in place: swapped back before it opened (rolled_back). */
  "installed_verify_failed",
  /** The old app never finished quitting (1 h): nothing swapped, nothing opened. */
  "app_did_not_quit",
  /** Squirrel's own staging check was still running (a prestage timed out): ShipIt, never two installers. */
  "native_check_in_flight",
  "other",
] as const;
export type DesktopUpdateSwapReason = (typeof DESKTOP_UPDATE_SWAP_REASONS)[number];

export const DESKTOP_UPDATE_SWAP_START_FAILURES = ["exited", "timeout", "launch_failed"] as const;
export type DesktopUpdateSwapStartFailure = (typeof DESKTOP_UPDATE_SWAP_START_FAILURES)[number];

/**
 * macOS: how the helper's wait for the bundle's other processes ended (step 3b, native/update-swap/src/mac.rs
 * EXIT_WAIT_ENDS holds the same): every process gone by itself; gone once its crashpad handlers were stopped; the
 * bound (15 s, the exited app's leftovers then killed); `ps` failed (the main pid was enough); another user runs it;
 * `other`: a value this contract does not know (a newer helper).
 */
export const DESKTOP_UPDATE_SWAP_EXIT_WAIT_ENDS = ["exited", "crashpad_stopped", "bound", "list_failed", "other_user", "other"] as const;
export type DesktopUpdateSwapExitWaitEnd = (typeof DESKTOP_UPDATE_SWAP_EXIT_WAIT_ENDS)[number];

/** macOS: what a process still running from the bundle at the bound is (mac.rs PROCESS_KINDS holds the same). */
export const DESKTOP_UPDATE_SWAP_LINGER_KINDS = [
  "crashpad", "main", "helper", "helper_renderer", "helper_gpu", "helper_plugin", "shipit", "other_frameworks",
  "computer_installer", "update_swap", "other_resources", "other",
] as const;
export type DesktopUpdateSwapLingerKind = (typeof DESKTOP_UPDATE_SWAP_LINGER_KINDS)[number];

/** The kinds still running at the bound: closed, deduplicated, sorted, comma-joined (attributes are scalars); never cut, the closed set bounds it. */
function lingeringAttr(value: unknown): { lingering?: string } {
  if (!Array.isArray(value)) return {};
  const kinds = [...new Set(value.map((v) => pickClosed(v, DESKTOP_UPDATE_SWAP_LINGER_KINDS, "other")))].sort();
  return kinds.length > 0 ? { lingering: kinds.join(",") } : {};
}

export const DESKTOP_UPDATE_STAGE_ROUTES = ["extract", "installer"] as const;
export type DesktopUpdateStageRoute = (typeof DESKTOP_UPDATE_STAGE_ROUTES)[number];

export interface DesktopUpdateSwapAttrs extends DesktopUpdateCommonAttrs {
  /** The version swapped from and to (not the sender's: the new version sends most of these). */
  to_version: string;
  attempt_id?: DesktopUpdateAttemptId;
  outcome: DesktopUpdateSwapOutcome;
  reason: DesktopUpdateSwapReason;
  /** Old app's quit → the new version's process started; only when it was started. */
  quit_to_new_ms?: number;
  /** Staging time (in the background, before the click). */
  stage_ms?: number;
  stage_route?: DesktopUpdateStageRoute;
  /** Epoch ms the attempt began (the old app's quit): the record itself is sent at the next start. */
  attempt_at_ms?: number;
  /** Step 1: waiting for the install folder to be free, and the renames that failed first. */
  rename_wait_ms?: number;
  rename_retries?: number;
  /** The new version's start → its started marker. */
  new_ready_ms?: number;
  /** reason new_failed_to_start: how (exited with exit_code, or no marker in time). */
  start_failure?: DesktopUpdateSwapStartFailure;
  exit_code?: number;
  /** Finished by the logon recovery after the helper was stopped mid-swap (reason interrupted). */
  recovered?: boolean;
  /** macOS: the helper's signature check before the quit (the window still up). */
  verify_ms?: number;
  /** macOS: the quit → every process from the bundle gone. */
  exit_wait_ms?: number;
  /** macOS: how the wait for the bundle's processes (exit_wait_ms) ended. */
  exit_wait_end?: DesktopUpdateSwapExitWaitEnd;
  /** macOS, exit_wait_end bound: the kinds still running from the bundle then, sorted, comma-joined (never a path). */
  lingering?: string;
  /** macOS: the most crashpad handlers listed for the bundle at once during the wait. */
  crashpad_count?: number;
  /** macOS: handlers stopped that started before the exited app (an earlier launch's); only when the stop ran. */
  crashpad_stale?: number;
  /** macOS: the RENAME_SWAP itself. */
  swap_ms?: number;
  /** macOS: the signature check of the bundle just swapped in (before it opens). */
  post_verify_ms?: number;
}

export function buildDesktopUpdateSwapAttrs(input: {
  updateChannel: unknown;
  fromVersion: unknown;
  toVersion: unknown;
  os: unknown;
  arch: unknown;
  outcome: unknown;
  reason: unknown;
  attemptId?: unknown;
  quitToNewMs?: unknown;
  stageMs?: unknown;
  stageRoute?: unknown;
  attemptAtMs?: unknown;
  renameWaitMs?: unknown;
  renameRetries?: unknown;
  newReadyMs?: unknown;
  startFailure?: unknown;
  exitCode?: unknown;
  verifyMs?: unknown;
  exitWaitMs?: unknown;
  exitWaitEnd?: unknown;
  lingering?: unknown;
  crashpadCount?: unknown;
  crashpadStale?: unknown;
  swapMs?: unknown;
  postVerifyMs?: unknown;
}): DesktopUpdateSwapAttrs {
  const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;
  const reason = pickClosed(input.reason, DESKTOP_UPDATE_SWAP_REASONS, "other");
  return {
    update_channel: sanitizeDesktopUpdateChannel(input.updateChannel),
    from_version: sanitizeDesktopUpdateVersion(input.fromVersion) ?? "unknown",
    to_version: sanitizeDesktopUpdateVersion(input.toVersion) ?? "unknown",
    os: sanitizeDesktopUpdateOs(input.os),
    arch: sanitizeDesktopUpdateArch(input.arch),
    ...attemptIdAttr(input.attemptId),
    outcome: pickClosed(input.outcome, DESKTOP_UPDATE_SWAP_OUTCOMES, "failed"),
    reason,
    ...(finite(input.quitToNewMs) ? { quit_to_new_ms: clampInt(input.quitToNewMs, 0, MAX_DURATION_MS) } : {}),
    ...(finite(input.stageMs) ? { stage_ms: clampInt(input.stageMs, 0, MAX_DURATION_MS) } : {}),
    ...(input.stageRoute === undefined ? {} : { stage_route: pickClosed(input.stageRoute, DESKTOP_UPDATE_STAGE_ROUTES, "extract") }),
    ...(finite(input.attemptAtMs) && input.attemptAtMs > 0 ? { attempt_at_ms: Math.round(input.attemptAtMs) } : {}),
    ...(finite(input.renameWaitMs) ? { rename_wait_ms: clampInt(input.renameWaitMs, 0, MAX_DURATION_MS) } : {}),
    ...(finite(input.renameRetries) ? { rename_retries: clampInt(input.renameRetries, 0, 100_000) } : {}),
    ...(finite(input.newReadyMs) ? { new_ready_ms: clampInt(input.newReadyMs, 0, MAX_DURATION_MS) } : {}),
    ...(reason === "new_failed_to_start" && input.startFailure !== undefined
      ? { start_failure: pickClosed(input.startFailure, DESKTOP_UPDATE_SWAP_START_FAILURES, "exited") }
      : {}),
    ...(typeof input.exitCode === "number" && Number.isInteger(input.exitCode) ? { exit_code: clampInt(input.exitCode, -2147483648, 4294967295) } : {}),
    ...(reason === "interrupted" ? { recovered: true } : {}),
    ...(finite(input.verifyMs) ? { verify_ms: clampInt(input.verifyMs, 0, MAX_DURATION_MS) } : {}),
    ...(finite(input.exitWaitMs) ? { exit_wait_ms: clampInt(input.exitWaitMs, 0, MAX_DURATION_MS) } : {}),
    ...(input.exitWaitEnd === undefined ? {} : { exit_wait_end: pickClosed(input.exitWaitEnd, DESKTOP_UPDATE_SWAP_EXIT_WAIT_ENDS, "other") }),
    ...lingeringAttr(input.lingering),
    ...(finite(input.crashpadCount) ? { crashpad_count: clampInt(input.crashpadCount, 0, 1_000) } : {}),
    ...(finite(input.crashpadStale) ? { crashpad_stale: clampInt(input.crashpadStale, 0, 1_000) } : {}),
    ...(finite(input.swapMs) ? { swap_ms: clampInt(input.swapMs, 0, MAX_DURATION_MS) } : {}),
    ...(finite(input.postVerifyMs) ? { post_verify_ms: clampInt(input.postVerifyMs, 0, MAX_DURATION_MS) } : {}),
  };
}

/**
 * `desktop.update.swap_stage`: one per background staging attempt of a Windows
 * folder swap (#proj-desktop:#42), sent by the version that stages, right when
 * staging ends. Unlike `desktop.update.swap` it does not wait for a click, so a
 * staging that keeps failing (e.g. `not_writable`) is seen even if nobody ever
 * clicks. `step` / `errno` / `detail` say where and how a failure happened.
 */
export const DESKTOP_UPDATE_SWAP_STAGE_OUTCOMES = ["staged", "failed"] as const;
export type DesktopUpdateSwapStageOutcome = (typeof DESKTOP_UPDATE_SWAP_STAGE_OUTCOMES)[number];

/**
 * Where a staging failed, in the order staging runs them:
 *  precheck (admin / custom install folder), remove_old / remove_next (our previous `<dir>.old` / `<dir>.next`),
 *  probe_dir (creating `<dir>.next` to see the parent is writable), space, hash (the bundled helper / 7-Zip,
 *  or the helper's copy), installer (re-hash, find and copy out the payload), extract (7-Zip), verify (manifest),
 *  finish (carry-over files, the ready record), other.
 * macOS adds quarantine (removing com.apple.quarantine), signature (codesign against the running app's
 * designated requirement, the version), prewarm (the staged ShipIt run once) and prepare (the helper's
 * RENAME_SWAP probe and tree hash); its precheck / probe_dir are the app's folder and the stage folder.
 */
export const DESKTOP_UPDATE_SWAP_STAGE_STEPS = [
  "precheck", "remove_old", "remove_next", "probe_dir", "space", "hash", "installer", "extract", "verify", "finish",
  "quarantine", "signature", "prewarm", "prepare", "other",
] as const;
export type DesktopUpdateSwapStageStep = (typeof DESKTOP_UPDATE_SWAP_STAGE_STEPS)[number];

export const DESKTOP_UPDATE_SWAP_STAGE_DETAIL_MAX = 200;

/**
 * Node's error `code` (EBUSY, EPERM, EACCES, ENOTEMPTY, ENOSPC, ...): never the number or the message.
 * UNKNOWN too: Node's code for a Windows error it cannot map (some sharing violations).
 */
export function sanitizeDesktopUpdateErrno(value: unknown): string | null {
  return typeof value === "string" && (value === "UNKNOWN" || /^E[A-Z0-9_]{1,31}$/.test(value)) ? value : null;
}

/** Folders and the account name this machine's text may contain, replaced by placeholders before anything else. */
export interface DesktopUpdateKnownDirs {
  installDir?: string | null;
  localAppData?: string | null;
  home?: string | null;
  userName?: string | null;
}

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** `C:\a\b` matching `C:\a\b`, `C:/a/b` and any case. */
function dirPattern(dir: string): RegExp {
  const parts = dir.replace(/[\\/]+$/, "").split(/[\\/]+/).map(escapeRe);
  return new RegExp(parts.join("[\\\\/]+"), "gi");
}

/**
 * Free text (an error message) made safe to upload, in this order:
 *  1. the install folder, %LOCALAPPDATA% and the home folder become `<install>`, `<localappdata>`, `<home>`
 *     (longest first, so the install folder inside %LOCALAPPDATA% stays `<install>`), the account name `<user>`;
 *  2. any other path (`\\?\...`, UNC `\\server\share...`, `C:\...` or `C:/...`, and `/abs/olute/...`) becomes
 *     `<path>`: usernames live in paths. A quoted path ends at its quote; an unquoted one runs to the end of the
 *     line (a folder name may hold spaces), so nothing after it can leak;
 *  3. GUIDs and hex runs of 16+ characters become `<id>`;
 *  4. whitespace collapsed, cut to 200 characters.
 * Null when nothing is left.
 */
export function redactDesktopUpdateDetail(value: unknown, known: DesktopUpdateKnownDirs = {}): string | null {
  if (typeof value !== "string") return null;
  let text = value;
  const dirs: Array<[string, string]> = [];
  if (known.installDir) dirs.push([known.installDir, "<install>"]);
  if (known.localAppData) dirs.push([known.localAppData, "<localappdata>"]);
  if (known.home) dirs.push([known.home, "<home>"]);
  for (const [dir, label] of dirs.filter(([d]) => d.replace(/[\\/]+$/, "").length >= 3).sort((a, b) => b[0].length - a[0].length)) {
    text = text.replace(dirPattern(dir), label);
  }
  if (known.userName && known.userName.length >= 2) {
    text = text.replace(new RegExp(`(?<![A-Za-z0-9])${escapeRe(known.userName)}(?![A-Za-z0-9])`, "gi"), "<user>");
  }
  text = text
    // \\?\C:\..., \\?\UNC\..., \\server\share\...
    .replace(/\\\\[^'"`\r\n]*/g, "<path>")
    // C:\... or C:/...
    .replace(/(?<![A-Za-z0-9])[A-Za-z]:[\\/][^'"`\r\n]*/g, "<path>")
    // \Device\HarddiskVolume3\Users\... (an NT device path: one leading backslash, two segments at least)
    .replace(/(?<![A-Za-z0-9_.:<>-])\\(?:[^\s'"`\\]+\\)+[^'"`\r\n]*/g, "<path>")
    // /abs/olute/path (two segments at least)
    .replace(/(?<![A-Za-z0-9_.<>-])\/(?:[^\s'"`/]+\/)+[^'"`\r\n]*/g, "<path>")
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<id>")
    .replace(/\b[0-9a-f]{16,}\b/gi, "<id>")
    .replace(/\s+/g, " ")
    .trim();
  if (!text) return null;
  return text.length > DESKTOP_UPDATE_SWAP_STAGE_DETAIL_MAX ? text.slice(0, DESKTOP_UPDATE_SWAP_STAGE_DETAIL_MAX) : text;
}

export interface DesktopUpdateSwapStageAttrs extends DesktopUpdateCommonAttrs {
  to_version: string;
  outcome: DesktopUpdateSwapStageOutcome;
  /** `none` when staged; else the reason the click would report as skipped (DESKTOP_UPDATE_SWAP_REASONS). */
  reason: DesktopUpdateSwapReason;
  route: DesktopUpdateStageRoute;
  /** The feed's winFolderSwapShare this install was inside (0 to 1). */
  share?: number;
  /** Time from the start of the staging to its end (staged) or its failure. */
  stage_ms?: number;
  /** staged: the size of the app archive extracted. */
  bytes?: number;
  /**
   * Windows: how many times a locked leftover `<dir>.next` was tried again before staging went on or gave up.
   * macOS: 1 when a try the machine slept through failed and the staging ran once more, else 0.
   */
  retry: number;
  /** failed only. */
  step?: DesktopUpdateSwapStageStep;
  errno?: string;
  detail?: string;
  /** macOS, staged only: ditto, the signature check, the ShipIt pre-run (Gatekeeper's scan of the new bundle). */
  extract_ms?: number;
  verify_ms?: number;
  prewarm_ms?: number;
  /** macOS: how long the machine slept during the staging (powerMonitor suspend to resume), both tries; absent when it did not. */
  slept_ms?: number;
}

export function buildDesktopUpdateSwapStageAttrs(input: {
  updateChannel: unknown;
  fromVersion: unknown;
  toVersion: unknown;
  os: unknown;
  arch: unknown;
  outcome: unknown;
  reason?: unknown;
  share?: unknown;
  stageMs?: unknown;
  bytes?: unknown;
  retry?: unknown;
  step?: unknown;
  errno?: unknown;
  detail?: unknown;
  /** What step 1 of the detail's redaction replaces (redactDesktopUpdateDetail). */
  knownDirs?: DesktopUpdateKnownDirs;
  extractMs?: unknown;
  verifyMs?: unknown;
  prewarmMs?: unknown;
  sleptMs?: unknown;
}): DesktopUpdateSwapStageAttrs {
  const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;
  const outcome = pickClosed(input.outcome, DESKTOP_UPDATE_SWAP_STAGE_OUTCOMES, "failed");
  const failed = outcome === "failed";
  const errno = failed ? sanitizeDesktopUpdateErrno(input.errno) : null;
  const detail = failed ? redactDesktopUpdateDetail(input.detail, input.knownDirs) : null;
  return {
    update_channel: sanitizeDesktopUpdateChannel(input.updateChannel),
    from_version: sanitizeDesktopUpdateVersion(input.fromVersion) ?? "unknown",
    to_version: sanitizeDesktopUpdateVersion(input.toVersion) ?? "unknown",
    os: sanitizeDesktopUpdateOs(input.os),
    arch: sanitizeDesktopUpdateArch(input.arch),
    outcome,
    reason: failed ? pickClosed(input.reason, DESKTOP_UPDATE_SWAP_REASONS, "other") : "none",
    route: "extract",
    ...(finite(input.share) && input.share <= 1 ? { share: Math.round(input.share * 1000) / 1000 } : {}),
    ...(finite(input.stageMs) ? { stage_ms: clampInt(input.stageMs, 0, MAX_DURATION_MS) } : {}),
    ...(!failed && finite(input.bytes) ? { bytes: clampInt(input.bytes, 0, Number.MAX_SAFE_INTEGER) } : {}),
    retry: finite(input.retry) ? clampInt(input.retry, 0, 100) : 0,
    ...(failed ? { step: pickClosed(input.step, DESKTOP_UPDATE_SWAP_STAGE_STEPS, "other") } : {}),
    ...(errno ? { errno } : {}),
    ...(detail ? { detail } : {}),
    ...(!failed && finite(input.extractMs) ? { extract_ms: clampInt(input.extractMs, 0, MAX_DURATION_MS) } : {}),
    ...(!failed && finite(input.verifyMs) ? { verify_ms: clampInt(input.verifyMs, 0, MAX_DURATION_MS) } : {}),
    ...(!failed && finite(input.prewarmMs) ? { prewarm_ms: clampInt(input.prewarmMs, 0, MAX_DURATION_MS) } : {}),
    ...(finite(input.sleptMs) && input.sleptMs > 0 ? { slept_ms: clampInt(input.sleptMs, 0, MAX_DURATION_MS) } : {}),
  };
}

/** Receipts older than 7 days are discarded on startup and never emitted. */
export const DESKTOP_UPDATE_APPLIED_RECEIPT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

export interface DesktopUpdateCommonAttrs {
  update_channel: DesktopUpdateChannel;
  from_version: string;
  to_version?: string;
  os: DesktopUpdateOs;
  arch: DesktopUpdateArch;
}

export interface DesktopUpdateCheckAttrs extends DesktopUpdateCommonAttrs {
  outcome: DesktopUpdateCheckOutcome;
  error_code?: DesktopUpdateErrorCode;
}

export interface DesktopUpdateDownloadAttrs extends DesktopUpdateCommonAttrs {
  to_version: string;
  mode: DesktopUpdateMode;
  scenario: DesktopUpdateScenario;
  fallback_reason: DesktopUpdateFallbackReason;
  /** Bytes downloaded during this single attempt (never earlier attempts', never another download's). */
  bytes_downloaded: number;
  /** Bytes downloaded for this target version over every attempt so far, this one included (what the `applied` record will carry). */
  total_bytes_all_attempts?: number;
  full_bytes: number;
  download_ms: number;
  assemble_ms: number;
  verify_ms: number;
  verify_outcome: DesktopUpdateVerifyOutcome;
  /** 1-based attempt number for this target version. */
  attempt: number;
  /** ok=false only: why the attempt's download did not finish (DESKTOP_UPDATE_INTERRUPT_REASONS). */
  interrupt_reason?: DesktopUpdateInterruptReason;
  /** interrupt_reason stalled only: which timer gave the attempt up (DESKTOP_UPDATE_STALL_SOURCES). */
  stall_source?: DesktopUpdateStallSource;
  /**
   * ok=false only: the HTTP status the server answered (an integer 400-599), when the
   * error carried one. Absent otherwise (no answer, or a status outside that range).
   */
  http_status_code?: number;
  /**
   * Whether the system's proxy settings route this attempt's feed URL through a
   * proxy (Electron's session.resolveProxy answered other than DIRECT), resolved
   * once as the attempt starts. Never the proxy itself. Absent when it could not
   * be resolved (an error, or no answer before the attempt was recorded).
   */
  via_proxy?: boolean;
  /**
   * Wall-clock ms of this attempt the machine spent asleep (powerMonitor suspend
   * to resume), already inside download_ms; 0 when it did not sleep. Absent from
   * versions that did not measure it.
   */
  suspended_ms?: number;
  /** How many sleeps overlapped this attempt (alongside suspended_ms). */
  suspend_count?: number;
  /** fallback_reason install_rejected only: why the system refused the patched update (DESKTOP_UPDATE_REJECT_CAUSES). */
  reject_cause?: DesktopUpdateRejectCause;
  /**
   * fallback_reason install_rejected only: what the system said, redacted (redactDesktopUpdateDetail: no paths,
   * account name or ids; 200 characters). Says what reject_cause `other` was, and checks the classes.
   */
  reject_detail?: string;
  /**
   * The zip built from the patch, in bytes: on a patch that was built (mode patch,
   * ok) and on the download after the system refused one (install_rejected).
   * One release's built zip has the same size on every Mac.
   */
  patch_zip_bytes?: number;
  /**
   * Only when a blockmap (differential) download was considered for this attempt (Windows): `none` when it
   * delivered the update, else why the full file was downloaded (DESKTOP_UPDATE_BLOCKMAP_FALLBACK_REASONS).
   * Absent from versions before it, and when no differential was considered (a patch, a cached file).
   */
  blockmap_fallback_reason?: DesktopUpdateBlockmapFallbackReason;
  /** With blockmap_fallback_reason, when the plan was computed: the bytes the differential download would fetch. */
  blockmap_estimate_bytes?: number;
}

export interface DesktopUpdateInstallAttrs extends DesktopUpdateCommonAttrs {
  to_version: string;
  mode: DesktopUpdateInstallMode;
  /** This install attempt; the `applied` record it leads to carries the same. Absent when not well-formed. */
  attempt_id?: DesktopUpdateAttemptId;
  trigger: DesktopUpdateInstallTrigger;
  outcome: DesktopUpdateInstallOutcome;
  apply_ms: number;
  error_code?: DesktopUpdateErrorCode;
  /** outcome aborted / error only: the failure's class (DESKTOP_UPDATE_INSTALL_ERROR_CLASSES). */
  error_class?: DesktopUpdateInstallErrorClass;
}

export interface DesktopUpdateAppliedAttrs extends DesktopUpdateCommonAttrs {
  to_version: string;
  mode: DesktopUpdateMode;
  scenario: DesktopUpdateScenario;
  /**
   * Cumulative bytes downloaded across ALL attempts (including retries /
   * fallback downloads) that led to this completed upgrade, so actual
   * bandwidth savings are never overstated when an earlier attempt retried.
   */
  bytes_downloaded: number;
  full_bytes: number;
  /** Total download attempts (1-based) needed to complete this upgrade. */
  attempts: number;
  apply_ms: number;
  /** How the install started; absent when the version that wrote the receipt did not note it. */
  trigger?: DesktopUpdateInstallTrigger;
  /** The install attempt that led here (its `install` record's); absent when the receipt's writer predates it. */
  attempt_id?: DesktopUpdateAttemptId;
  /**
   * From the old version's quit to the new one running (install and relaunch):
   * measured by the new version, so never in the receipt. Absent for an update
   * that installed on quit (the user decides when it runs) or whose first run
   * could not send this. When the old version's attempt record has no quit time
   * (versions before it was added) it starts at the install's announcement
   * right after the click instead, so it also counts any wait for Squirrel.
   */
  relaunch_ms?: number;
  /**
   * From the user's "Restart to update" click to the new version running (the
   * whole wait the user saw): measured by the new version, so never in the
   * receipt. Absent when the install had no click (installed on quit) or its
   * first run could not send this.
   */
  click_to_relaunch_ms?: number;
  /**
   * The new process's launch id (launchId.ts): in memory only, random per
   * launch, the same one on this launch's `slock.web.boot_timing`, so
   * `click_to_relaunch_ms` joins its `content_ms`. Never in the receipt.
   */
  launch_id?: string;
}

/**
 * On-disk receipt persisted by main before restart, then read by the main
 * process on next launch and deleted as its record is forwarded ONCE (never by
 * multiple renderer windows).
 *
 * Strictly contains only schemaVersion, written_at_ms (for 7-day TTL), closed
 * enums, sanitized version tokens, non-negative numeric counts/timings and the
 * random attempt_id — never download URLs, paths, or user IDs.
 */
export interface DesktopUpdateAppliedReceipt extends Omit<DesktopUpdateAppliedAttrs, "relaunch_ms" | "click_to_relaunch_ms" | "launch_id"> {
  schemaVersion: 1;
  written_at_ms: number;
}

const COMPACT_VERSION_RE = /^[0-9A-Za-z][0-9A-Za-z.+-]{0,31}$/;

const MAX_BYTES = 10 * 1024 * 1024 * 1024; // 10 GiB sanity ceiling
const MAX_DURATION_MS = 24 * 60 * 60 * 1000; // 24 h sanity ceiling
const MAX_ATTEMPT = 100;
const MAX_FUTURE_CLOCK_SKEW_MS = 5 * 60 * 1000; // 5 min clock-skew grace

function pickClosed<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return typeof value === "string" && (allowed as readonly string[]).includes(value) ? (value as T) : fallback;
}

function assertScenario(value: unknown): DesktopUpdateScenario {
  if (typeof value === "string" && (DESKTOP_UPDATE_SCENARIOS as readonly string[]).includes(value)) {
    return value as DesktopUpdateScenario;
  }
  throw new Error(`Invalid desktop.update scenario: ${String(value)}`);
}

function clampInt(value: unknown, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, Math.round(value)));
}

/** Accept only compact semver-like version tokens; reject paths, URLs, or arbitrary strings. */
export function sanitizeDesktopUpdateVersion(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!COMPACT_VERSION_RE.test(trimmed)) return null;
  if (trimmed.includes("..") || trimmed.includes("/") || trimmed.includes("\\")) return null;
  return trimmed;
}

export function sanitizeDesktopUpdateChannel(value: unknown): DesktopUpdateChannel {
  return pickClosed(value, DESKTOP_UPDATE_CHANNELS, "other");
}

export function sanitizeDesktopUpdateOs(value: unknown): DesktopUpdateOs {
  return pickClosed(value, DESKTOP_UPDATE_OS, "other");
}

export function sanitizeDesktopUpdateArch(value: unknown): DesktopUpdateArch {
  return pickClosed(value, DESKTOP_UPDATE_ARCH, "other");
}

export function sanitizeDesktopUpdateFallbackReason(value: unknown): DesktopUpdateFallbackReason {
  return pickClosed(value, DESKTOP_UPDATE_FALLBACK_REASONS, "other");
}

export function sanitizeDesktopUpdateErrorCode(value: unknown): DesktopUpdateErrorCode {
  return pickClosed(value, DESKTOP_UPDATE_ERROR_CODES, "other");
}

export interface DesktopUpdateScenarioInput {
  electronChanged: boolean;
  isFirstInstall: boolean;
  cacheMissing: boolean;
  skippedIntermediateVersions: boolean;
}

/**
 * Deterministic scenario classifier enforcing the documented precedence order:
 * electron_upgrade > first_install > cache_miss > cross_version > routine.
 */
export function classifyDesktopUpdateScenario(input: DesktopUpdateScenarioInput): DesktopUpdateScenario {
  if (input.electronChanged) return "electron_upgrade";
  if (input.isFirstInstall) return "first_install";
  if (input.cacheMissing) return "cache_miss";
  if (input.skippedIntermediateVersions) return "cross_version";
  return "routine";
}

export function buildDesktopUpdateCheckAttrs(input: {
  updateChannel: unknown;
  fromVersion: unknown;
  toVersion?: unknown;
  os: unknown;
  arch: unknown;
  outcome: DesktopUpdateCheckOutcome;
  errorCode?: unknown;
}): DesktopUpdateCheckAttrs {
  const toVersion = sanitizeDesktopUpdateVersion(input.toVersion);
  return {
    update_channel: sanitizeDesktopUpdateChannel(input.updateChannel),
    from_version: sanitizeDesktopUpdateVersion(input.fromVersion) ?? "unknown",
    ...(toVersion ? { to_version: toVersion } : {}),
    os: sanitizeDesktopUpdateOs(input.os),
    arch: sanitizeDesktopUpdateArch(input.arch),
    outcome: pickClosed(input.outcome, DESKTOP_UPDATE_CHECK_OUTCOMES, "error"),
    ...(input.outcome === "error" || input.errorCode !== undefined
      ? { error_code: sanitizeDesktopUpdateErrorCode(input.errorCode) }
      : {}),
  };
}

export function buildDesktopUpdateDownloadAttrs(input: {
  updateChannel: unknown;
  fromVersion: unknown;
  toVersion: unknown;
  os: unknown;
  arch: unknown;
  mode: DesktopUpdateMode;
  scenario: DesktopUpdateScenario;
  fallbackReason?: unknown;
  bytesDownloaded: number;
  fullBytes: number;
  downloadMs: number;
  assembleMs: number;
  verifyMs: number;
  verifyOutcome: DesktopUpdateVerifyOutcome;
  attempt: number;
  totalBytesAllAttempts?: unknown;
  interruptReason?: unknown;
  stallSource?: unknown;
  httpStatusCode?: unknown;
  viaProxy?: unknown;
  suspendedMs?: unknown;
  suspendCount?: unknown;
  rejectCause?: unknown;
  rejectDetail?: unknown;
  /** What step 1 of reject_detail's redaction replaces (redactDesktopUpdateDetail). */
  knownDirs?: DesktopUpdateKnownDirs;
  patchZipBytes?: unknown;
  blockmapFallbackReason?: unknown;
  blockmapEstimateBytes?: unknown;
}): DesktopUpdateDownloadAttrs {
  const fallbackReason = input.fallbackReason === undefined ? "none" : sanitizeDesktopUpdateFallbackReason(input.fallbackReason);
  const rejected = fallbackReason === "install_rejected";
  const patchBuilt = input.mode === "patch" && fallbackReason === "none";
  const rejectDetail = rejected ? redactDesktopUpdateDetail(input.rejectDetail, input.knownDirs) : null;
  return {
    update_channel: sanitizeDesktopUpdateChannel(input.updateChannel),
    from_version: sanitizeDesktopUpdateVersion(input.fromVersion) ?? "unknown",
    to_version: sanitizeDesktopUpdateVersion(input.toVersion) ?? "unknown",
    os: sanitizeDesktopUpdateOs(input.os),
    arch: sanitizeDesktopUpdateArch(input.arch),
    mode: pickClosed(input.mode, DESKTOP_UPDATE_MODES, "full"),
    scenario: assertScenario(input.scenario),
    fallback_reason: fallbackReason,
    bytes_downloaded: clampInt(input.bytesDownloaded, 0, MAX_BYTES),
    ...(typeof input.totalBytesAllAttempts === "number" && Number.isFinite(input.totalBytesAllAttempts)
      ? { total_bytes_all_attempts: clampInt(input.totalBytesAllAttempts, 0, MAX_BYTES) }
      : {}),
    full_bytes: clampInt(input.fullBytes, 0, MAX_BYTES),
    download_ms: clampInt(input.downloadMs, 0, MAX_DURATION_MS),
    assemble_ms: clampInt(input.assembleMs, 0, MAX_DURATION_MS),
    verify_ms: clampInt(input.verifyMs, 0, MAX_DURATION_MS),
    verify_outcome: pickClosed(input.verifyOutcome, DESKTOP_UPDATE_VERIFY_OUTCOMES, "skipped"),
    attempt: clampInt(input.attempt, 1, MAX_ATTEMPT),
    ...(input.interruptReason === undefined ? {} : { interrupt_reason: pickClosed(input.interruptReason, DESKTOP_UPDATE_INTERRUPT_REASONS, "unknown") }),
    ...(input.interruptReason === "stalled" && input.stallSource !== undefined
      ? { stall_source: pickClosed(input.stallSource, DESKTOP_UPDATE_STALL_SOURCES, "watchdog") }
      : {}),
    ...(input.interruptReason !== undefined && typeof input.httpStatusCode === "number" && Number.isInteger(input.httpStatusCode)
      && input.httpStatusCode >= 400 && input.httpStatusCode <= 599
      ? { http_status_code: input.httpStatusCode }
      : {}),
    ...(typeof input.viaProxy === "boolean" ? { via_proxy: input.viaProxy } : {}),
    ...(typeof input.suspendedMs === "number" && Number.isFinite(input.suspendedMs) ? { suspended_ms: clampInt(input.suspendedMs, 0, MAX_DURATION_MS) } : {}),
    ...(typeof input.suspendCount === "number" && Number.isFinite(input.suspendCount) ? { suspend_count: clampInt(input.suspendCount, 0, MAX_ATTEMPT) } : {}),
    ...(rejected && input.rejectCause !== undefined ? { reject_cause: pickClosed(input.rejectCause, DESKTOP_UPDATE_REJECT_CAUSES, "other") } : {}),
    ...(rejectDetail ? { reject_detail: rejectDetail } : {}),
    ...((rejected || patchBuilt) && typeof input.patchZipBytes === "number" && Number.isFinite(input.patchZipBytes) && input.patchZipBytes > 0
      ? { patch_zip_bytes: clampInt(input.patchZipBytes, 0, MAX_BYTES) }
      : {}),
    ...(input.blockmapFallbackReason === undefined ? {} : {
      blockmap_fallback_reason: pickClosed(input.blockmapFallbackReason, DESKTOP_UPDATE_BLOCKMAP_FALLBACK_REASONS, "other"),
      ...(typeof input.blockmapEstimateBytes === "number" && Number.isFinite(input.blockmapEstimateBytes) && input.blockmapEstimateBytes >= 0
        ? { blockmap_estimate_bytes: clampInt(input.blockmapEstimateBytes, 0, MAX_BYTES) }
        : {}),
    }),
  };
}

export function buildDesktopUpdateInstallAttrs(input: {
  updateChannel: unknown;
  fromVersion: unknown;
  toVersion: unknown;
  os: unknown;
  arch: unknown;
  mode: DesktopUpdateInstallMode;
  trigger: DesktopUpdateInstallTrigger;
  outcome: DesktopUpdateInstallOutcome;
  applyMs: number;
  errorCode?: unknown;
  errorClass?: unknown;
  attemptId?: unknown;
}): DesktopUpdateInstallAttrs {
  const outcome = pickClosed(input.outcome, DESKTOP_UPDATE_INSTALL_OUTCOMES, "error");
  return {
    update_channel: sanitizeDesktopUpdateChannel(input.updateChannel),
    from_version: sanitizeDesktopUpdateVersion(input.fromVersion) ?? "unknown",
    to_version: sanitizeDesktopUpdateVersion(input.toVersion) ?? "unknown",
    os: sanitizeDesktopUpdateOs(input.os),
    arch: sanitizeDesktopUpdateArch(input.arch),
    mode: pickClosed(input.mode, DESKTOP_UPDATE_INSTALL_MODES, "full"),
    ...attemptIdAttr(input.attemptId),
    trigger: pickClosed(input.trigger, DESKTOP_UPDATE_INSTALL_TRIGGERS, "user_click"),
    outcome,
    apply_ms: clampInt(input.applyMs, 0, MAX_DURATION_MS),
    ...(outcome === "error" || outcome === "aborted" || input.errorCode !== undefined
      ? { error_code: sanitizeDesktopUpdateErrorCode(input.errorCode) }
      : {}),
    ...((outcome === "error" || outcome === "aborted") && input.errorClass !== undefined
      ? { error_class: pickClosed(input.errorClass, DESKTOP_UPDATE_INSTALL_ERROR_CLASSES, "unknown") }
      : {}),
  };
}

function appliedTrigger(value: unknown): { trigger?: DesktopUpdateInstallTrigger } {
  const trigger = DESKTOP_UPDATE_INSTALL_TRIGGERS.find((t) => t === value);
  return trigger ? { trigger } : {};
}

/**
 * Serialize the cross-restart `desktop.update.applied` receipt with a strict
 * field allowlist (versions + closed enums + cumulative counts/timings +
 * `written_at_ms` only; never URLs, paths, or user IDs).
 */
export function serializeDesktopUpdateAppliedReceipt(input: {
  updateChannel: unknown;
  fromVersion: unknown;
  toVersion: unknown;
  os: unknown;
  arch: unknown;
  mode: DesktopUpdateMode;
  scenario: DesktopUpdateScenario;
  /** Cumulative bytes downloaded across all attempts for this upgrade. */
  bytesDownloaded: number;
  fullBytes: number;
  /** Total download attempts (1-based) needed to complete this upgrade. */
  attempts: number;
  applyMs: number;
  trigger?: DesktopUpdateInstallTrigger;
  attemptId?: unknown;
  writtenAtMs?: number;
}): string {
  const fromVersion = sanitizeDesktopUpdateVersion(input.fromVersion);
  const toVersion = sanitizeDesktopUpdateVersion(input.toVersion);
  if (!fromVersion || !toVersion) {
    throw new Error("desktop.update.applied receipt requires valid compact from_version and to_version");
  }
  const writtenAtMs = input.writtenAtMs ?? Date.now();
  if (typeof writtenAtMs !== "number" || !Number.isFinite(writtenAtMs) || writtenAtMs <= 0) {
    throw new Error("desktop.update.applied receipt requires a positive finite writtenAtMs");
  }
  const receipt: DesktopUpdateAppliedReceipt = {
    schemaVersion: 1,
    written_at_ms: Math.round(writtenAtMs),
    update_channel: sanitizeDesktopUpdateChannel(input.updateChannel),
    from_version: fromVersion,
    to_version: toVersion,
    os: sanitizeDesktopUpdateOs(input.os),
    arch: sanitizeDesktopUpdateArch(input.arch),
    mode: pickClosed(input.mode, DESKTOP_UPDATE_MODES, "full"),
    scenario: assertScenario(input.scenario),
    bytes_downloaded: clampInt(input.bytesDownloaded, 0, MAX_BYTES),
    full_bytes: clampInt(input.fullBytes, 0, MAX_BYTES),
    attempts: clampInt(input.attempts, 1, MAX_ATTEMPT),
    apply_ms: clampInt(input.applyMs, 0, MAX_DURATION_MS),
    ...appliedTrigger(input.trigger),
    ...attemptIdAttr(input.attemptId),
  };
  return `${JSON.stringify(receipt)}\n`;
}

/**
 * Parse and validate a persisted receipt from disk, stripping any unexpected
 * keys. Returns `null` for malformed JSON, wrong schemaVersion, or invalid
 * required versions/modes/scenarios/timestamps.
 */
export function parseDesktopUpdateAppliedReceipt(raw: string): DesktopUpdateAppliedReceipt | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  if (obj.schemaVersion !== 1) return null;
  if (typeof obj.written_at_ms !== "number" || !Number.isFinite(obj.written_at_ms) || obj.written_at_ms <= 0) return null;
  const fromVersion = sanitizeDesktopUpdateVersion(obj.from_version);
  const toVersion = sanitizeDesktopUpdateVersion(obj.to_version);
  if (!fromVersion || !toVersion) return null;
  if (typeof obj.mode !== "string" || !(DESKTOP_UPDATE_MODES as readonly string[]).includes(obj.mode)) return null;
  if (typeof obj.scenario !== "string" || !(DESKTOP_UPDATE_SCENARIOS as readonly string[]).includes(obj.scenario)) return null;
  if (typeof obj.bytes_downloaded !== "number" || !Number.isFinite(obj.bytes_downloaded) || obj.bytes_downloaded < 0) return null;
  if (typeof obj.full_bytes !== "number" || !Number.isFinite(obj.full_bytes) || obj.full_bytes < 0) return null;
  if (typeof obj.attempts !== "number" || !Number.isFinite(obj.attempts) || obj.attempts < 1) return null;
  if (typeof obj.apply_ms !== "number" || !Number.isFinite(obj.apply_ms) || obj.apply_ms < 0) return null;

  return {
    schemaVersion: 1,
    written_at_ms: Math.round(obj.written_at_ms),
    update_channel: sanitizeDesktopUpdateChannel(obj.update_channel),
    from_version: fromVersion,
    to_version: toVersion,
    os: sanitizeDesktopUpdateOs(obj.os),
    arch: sanitizeDesktopUpdateArch(obj.arch),
    mode: obj.mode as DesktopUpdateMode,
    scenario: obj.scenario as DesktopUpdateScenario,
    bytes_downloaded: clampInt(obj.bytes_downloaded, 0, MAX_BYTES),
    full_bytes: clampInt(obj.full_bytes, 0, MAX_BYTES),
    attempts: clampInt(obj.attempts, 1, MAX_ATTEMPT),
    apply_ms: clampInt(obj.apply_ms, 0, MAX_DURATION_MS),
    ...appliedTrigger(obj.trigger),
    ...attemptIdAttr(obj.attempt_id),
  };
}

export function desktopUpdateAppliedAttrsFromReceipt(receipt: DesktopUpdateAppliedReceipt): DesktopUpdateAppliedAttrs {
  return {
    update_channel: receipt.update_channel,
    from_version: receipt.from_version,
    to_version: receipt.to_version,
    os: receipt.os,
    arch: receipt.arch,
    mode: receipt.mode,
    scenario: receipt.scenario,
    bytes_downloaded: receipt.bytes_downloaded,
    full_bytes: receipt.full_bytes,
    attempts: receipt.attempts,
    apply_ms: receipt.apply_ms,
    ...appliedTrigger(receipt.trigger),
    ...(receipt.attempt_id ? { attempt_id: receipt.attempt_id } : {}),
  };
}

/**
 * Validate a persisted `desktop.update.applied` receipt on startup against the
 * actually running app version and 7-day TTL.
 *
 * Main process MUST delete the on-disk receipt when this returns null, or as it
 * forwards the returned attrs, to at most one renderer window:
 *   - Returns `null` when `receipt.to_version !== currentVersion` (e.g. install
 *     failed or was cancelled and the old version booted instead), preventing
 *     false `applied` counts.
 *   - Returns `null` when the receipt is older than 7 days (or unreasonably far
 *     in the future).
 */
export function consumeDesktopUpdateAppliedReceipt(
  raw: string,
  currentVersion: string,
  nowMs = Date.now(),
  relaunchMs: number | null = null,
  /** What the new launch adds: its click-to-relaunch time (when it was a click) and its in-memory launch id. */
  launch: { clickToRelaunchMs?: number | null; launchId?: string | null } = {},
): DesktopUpdateAppliedAttrs | null {
  const receipt = parseDesktopUpdateAppliedReceipt(raw);
  if (!receipt) return null;
  const runningVersion = sanitizeDesktopUpdateVersion(currentVersion);
  if (!runningVersion || receipt.to_version !== runningVersion) return null;
  const ageMs = nowMs - receipt.written_at_ms;
  if (!Number.isFinite(ageMs) || ageMs > DESKTOP_UPDATE_APPLIED_RECEIPT_MAX_AGE_MS || ageMs < -MAX_FUTURE_CLOCK_SKEW_MS) {
    return null;
  }
  const duration = (ms: number | null | undefined): number | undefined =>
    typeof ms === "number" && Number.isFinite(ms) && ms >= 0 ? clampInt(ms, 0, MAX_DURATION_MS) : undefined;
  const relaunch = duration(relaunchMs);
  const clickToRelaunch = duration(launch.clickToRelaunchMs);
  const launchId = sanitizeDesktopUpdateLaunchId(launch.launchId);
  return {
    ...desktopUpdateAppliedAttrsFromReceipt(receipt),
    ...(relaunch !== undefined ? { relaunch_ms: relaunch } : {}),
    ...(clickToRelaunch !== undefined ? { click_to_relaunch_ms: clickToRelaunch } : {}),
    ...(launchId ? { launch_id: launchId } : {}),
  };
}
