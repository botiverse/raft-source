import { z } from "zod";
import { lazySchema } from "./lazySchema";
import { runtimeVersionSchema } from "./runtimeUpgrade";

/**
 * Installing a runtime that is not on a Computer from the web
 * (docs/contracts/runtime-auth.md, "Install"). Raft never installs a runtime
 * on its own: a person who may sign the Computer's runtimes in presses
 * Install, sees the exact commands first (the plan), confirms, and the
 * Computer runs the runtime's own official installer through OAR
 * (`Runtime.installPlan` / `Runtime.install`), then re-detects its runtimes.
 * The web names only the runtime: what runs comes from OAR on the Computer,
 * never from the web. Only the outcome's kind and version are answered after
 * a run; of the installer's output, only a failed one's redacted last lines
 * (`outputTail`, to the person who pressed Install, when their page asks for
 * it; the daemon's trace keeps the same redacted tail,
 * daemon/src/runtimeInstall.ts). A version is kept by the upgrade's rule
 * (`runtimeUpgradeVersion`).
 */

/** The `timeoutMs` the Computer passes to OAR's `install`: the bound for the installer run (installers download). */
export const RUNTIME_INSTALL_TIMEOUT_MS = 10 * 60_000;
/**
 * The server's relay budget for an install round trip. Worst case on the
 * Computer: the installer (RUNTIME_INSTALL_TIMEOUT_MS = 10 min), OAR's
 * installation probe before and after it and its own planning (bounded local
 * read-only queries): inside a 12 min wait. The rescan after it runs once
 * the answer is sent.
 */
export const RUNTIME_INSTALL_RELAY_BUDGET_MS = 12 * 60_000;
/** The server's relay budget for reading the plan: OAR runs no installer for it, only bounded local read-only queries. */
export const RUNTIME_INSTALL_PLAN_RELAY_BUDGET_MS = 60_000;

/**
 * Why the Computer could not try: `in_progress`, an install of this runtime
 * is already running there; `internal`, loading the runtime or running OAR threw.
 */
export const RUNTIME_INSTALL_ERROR_CODES = ["in_progress", "internal"] as const;
export type RuntimeInstallErrorCode = (typeof RUNTIME_INSTALL_ERROR_CODES)[number];

/**
 * OAR's `InstallUnsupportedReason`: why it will not run the installer on this
 * Computer. `bundled` also stands for a runtime with nothing to install here
 * (Kimi Code, Pi, an OAR runtime without `install`); `line_required` for a
 * runtime whose vendor ships parallel release lines none of which Raft
 * installs (OpenCode is installed on its 2.x line, the daemon's INSTALL_LINES).
 */
export const RUNTIME_INSTALL_UNSUPPORTED_REASONS = [
  "platform",
  "requires_privileges",
  "requires_gui",
  "missing_tool",
  "location_unknown",
  "configuration",
  "bundled",
  "line_required",
  "unknown_line",
] as const;
export type RuntimeInstallUnsupportedReason = (typeof RUNTIME_INSTALL_UNSUPPORTED_REASONS)[number];

/**
 * The reasons whose plan still carries the vendor's steps for the person to
 * run themselves (OAR: `requires_privileges`, `missing_tool`,
 * `location_unknown`); the web shows them with no Install action.
 */
export const RUNTIME_INSTALL_MANUAL_REASONS = ["requires_privileges", "missing_tool", "location_unknown"] as const satisfies readonly RuntimeInstallUnsupportedReason[];

/**
 * One step as the person reads it before confirming (OAR's `InstallStep.display`:
 * the vendor's documented command). It can name a path in the person's home,
 * so it goes only to the person who asked, and is never logged or traced.
 */
const installStepSchema = lazySchema("installStepSchema", () => z.string().min(1).max(2_000));
/** The vendor's page that documents the steps: an https URL only (the web draws it as a link). */
const installSourceSchema = lazySchema("installSourceSchema", () => z.string().max(500).url().refine((value) => value.startsWith("https://")));
/** OAR's plain words for a person about why it will not run the installer. */
const installDetailSchema = lazySchema("installDetailSchema", () => z.string().min(1).max(1_000));

/**
 * What Install would run on the Computer, read there without running
 * anything (OAR's `InstallPlan`, its steps as display strings). `unsupported`
 * may carry the steps for the person to run themselves (the manual reasons).
 */
export const runtimeInstallPlanSchema = lazySchema("runtimeInstallPlanSchema", () => z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("plan"), steps: z.array(installStepSchema).min(1).max(10), source: installSourceSchema }),
  z.strictObject({
    kind: z.literal("unsupported"),
    reason: z.enum(RUNTIME_INSTALL_UNSUPPORTED_REASONS),
    detail: installDetailSchema.optional(),
    steps: z.array(installStepSchema).min(1).max(10).optional(),
    source: installSourceSchema.optional(),
  }),
  z.strictObject({ kind: z.literal("error"), code: z.literal("internal") }),
]));
export type RuntimeInstallPlan = z.infer<typeof runtimeInstallPlanSchema>;

/**
 * OAR's `KnownInstallFailureReason` (0.138): why a `failed` install failed,
 * as OAR judged it (OAR docs/spec/install.md):
 * - `download_failed`: curl could not download the vendor's installer script
 *   (exit code: curl's, or null);
 * - `non_script_response`: what it downloaded does not start with `#!` (a web
 *   page, a network block's page, an empty body); nothing ran (null);
 * - `timed_out`: OAR stopped it at RUNTIME_INSTALL_TIMEOUT_MS (null);
 * - `installer_failed`: the installer exited non-zero (its code), or was
 *   stopped without one (null);
 * - `not_found_after_install`: it exited 0, but the probe after it finds no copy;
 * - `unusable_after_install`: it exited 0, and the copy the probe finds fails
 *   OAR's readiness, identity or version check.
 * OAR's enum is open: a reason this list does not name reaches the server as
 * the daemon received it when it matches RUNTIME_INSTALL_FAILURE_REASON_PATTERN,
 * otherwise as `other`; the web reads any reason it does not know as no reason.
 */
export const RUNTIME_INSTALL_FAILURE_REASONS = [
  "download_failed",
  "non_script_response",
  "timed_out",
  "installer_failed",
  "not_found_after_install",
  "unusable_after_install",
] as const;
export type RuntimeInstallKnownFailureReason = (typeof RUNTIME_INSTALL_FAILURE_REASONS)[number];
/** The most of a failed installer's output's end a Computer answers (`outputTail`): its last characters, redacted on the Computer. */
export const RUNTIME_INSTALL_OUTPUT_TAIL_MAX_CHARS = 2_048;
/** …and at most this many of its last lines. */
export const RUNTIME_INSTALL_OUTPUT_TAIL_MAX_LINES = 20;

/** The shape any failure reason on the wire has: OAR's snake_case words, bounded. */
export const RUNTIME_INSTALL_FAILURE_REASON_PATTERN = /^[a-z][a-z0-9_]{0,47}$/u;

/** OAR's failure reason as the server and web may read it: a known one, one of OAR's newer words that fits the pattern, else `other`. */
export function runtimeInstallFailureReasonOf(reason: string): string {
  return RUNTIME_INSTALL_FAILURE_REASON_PATTERN.test(reason) ? reason : "other";
}

/** Whether a failure reason is one this build names (`RUNTIME_INSTALL_FAILURE_REASONS`). */
export function isRuntimeInstallKnownFailureReason(reason: string | undefined): reason is RuntimeInstallKnownFailureReason {
  return reason !== undefined && (RUNTIME_INSTALL_FAILURE_REASONS as readonly string[]).includes(reason);
}

/**
 * What an install did, from OAR's `InstallResult` without its `output`, its
 * installation (a command path) or `unsupported`'s detail and steps. A
 * version OAR could not read is absent.
 */
export const runtimeInstallResultSchema = lazySchema("runtimeInstallResultSchema", () => z.discriminatedUnion("kind", [
  /** The installer ran and the runtime's installation probe now finds it. */
  z.strictObject({ kind: z.literal("installed"), version: runtimeVersionSchema.optional() }),
  /** The probe found it before any installer ran. */
  z.strictObject({ kind: z.literal("already_installed"), version: runtimeVersionSchema.optional() }),
  /**
   * No usable copy after the installer, or no installer ran: the exit code
   * (the installer's; curl's for `download_failed`; null when it was
   * stopped, could not start or nothing ran) and OAR's `reason`
   * (RUNTIME_INSTALL_FAILURE_REASONS, open). `reason` is sent only when the
   * request asked for it (`machine:runtime:install`'s `failureReason`, set by
   * the server only for a page that says it reads it): an older server's or
   * page's strict parse refuses a key it does not know. A Computer before
   * OAR 0.138, and a failure OAR gives no reason for, send none.
   * `outputTail`: the installer output's last lines (at most
   * RUNTIME_INSTALL_OUTPUT_TAIL_MAX_LINES and _MAX_CHARS), redacted on the
   * Computer (credentials, URL queries and user info, e-mail addresses and
   * home paths masked). Sent only when the request asked for it
   * (`machine:runtime:install`'s `outputTail`, set by the server only for the
   * page of the person who pressed Install that says it reads it), and only
   * ever answered to that person; never audited. An older Computer, and a
   * failure that printed nothing, send none.
   */
  z.strictObject({
    kind: z.literal("failed"),
    exitCode: z.number().int().nullable(),
    reason: z.string().regex(RUNTIME_INSTALL_FAILURE_REASON_PATTERN).optional(),
    outputTail: z.string().min(1).max(RUNTIME_INSTALL_OUTPUT_TAIL_MAX_CHARS).optional(),
  }),
  z.strictObject({ kind: z.literal("unsupported"), reason: z.enum(RUNTIME_INSTALL_UNSUPPORTED_REASONS) }),
  z.strictObject({ kind: z.literal("error"), code: z.enum(RUNTIME_INSTALL_ERROR_CODES) }),
]));
export type RuntimeInstallResult = z.infer<typeof runtimeInstallResultSchema>;
