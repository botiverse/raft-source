/**
 * Reads Raft Desktop's per-launch grouping keys (`launch_id`, `window_seq`)
 * from `window.raftDesktop.launch` (apps/desktop/src/main/launchId.ts) for
 * boot-phase telemetry only.
 *
 * Privacy contract (#proj-desktop:0c7daba2, Tenny):
 * - Memory only: generated per Desktop process launch, never persisted.
 * - Pure random v4 UUID: never derived from user, machine, install, or time.
 * - Boot-phase telemetry only: attached solely to `slock.web.boot_timing` and
 *   boot-phase `web.http.client` requests; never attached after boot settles,
 *   never treated as a long-term identifier, never sent to third parties.
 *
 * The branded `DesktopLaunchId` is treated strictly read-only here (never cast
 * or minted in web code). Absent on browsers, PWA, mobile, and older Desktop
 * shells — both attributes are omitted when absent or malformed.
 */
import { getDesktopBridge } from "../utils/desktopBridge";

const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const MAX_WINDOW_SEQ = 1_000_000;

export interface DesktopLaunchTelemetryAttrs {
  readonly launch_id: string;
  readonly window_seq: number;
}

/** Boot-phase HTTP routes that may carry Desktop's launch grouping keys. */
const BOOT_HTTP_LAUNCH_ROUTES = new Set<string>([
  "/api/auth/refresh",
  "/api/auth/me",
  "/api/servers",
  "/api/channels/:id",
  "/api/messages/channel/:id",
  "/api/messages/dm/:id",
]);

/**
 * Validated `{ launch_id, window_seq }` from Raft Desktop's preload bridge, or
 * null when absent (browser, PWA, older desktop shell) or malformed.
 */
export function desktopLaunchTelemetryAttrs(): DesktopLaunchTelemetryAttrs | null {
  try {
    const launch = getDesktopBridge()?.launch;
    if (!launch || typeof launch.launchId !== "string" || typeof launch.windowSeq !== "number") {
      return null;
    }
    if (!UUID_V4_RE.test(launch.launchId)) return null;
    if (!Number.isInteger(launch.windowSeq) || launch.windowSeq < 0 || launch.windowSeq > MAX_WINDOW_SEQ) {
      return null;
    }
    return {
      launch_id: launch.launchId,
      window_seq: launch.windowSeq,
    };
  } catch {
    return null;
  }
}

/**
 * Desktop launch grouping attrs for a `web.http.client` span: returned ONLY
 * for boot-phase requests (either sent before the bundle ran or started while
 * boot timing is still open) on the reviewed boot route set. Post-boot
 * requests always receive `{}`.
 */
export function bootHttpLaunchAttrs(
  route: string,
  bootPhaseActive: boolean,
): Record<string, string | number> {
  if (!bootPhaseActive || !BOOT_HTTP_LAUNCH_ROUTES.has(route)) return {};
  const attrs = desktopLaunchTelemetryAttrs();
  return attrs ? { launch_id: attrs.launch_id, window_seq: attrs.window_seq } : {};
}

const LAUNCH_AFTER = new Set(["install", "update", "same_version"]);
const SINCE_LAST_LAUNCH = new Set(["lt_1m", "lt_1h", "lt_1d", "ge_1d", "none"]);

export interface DesktopLaunchKindAttrs {
  readonly launch_after: string;
  readonly since_last_launch: string;
}

/**
 * What kind of launch this page booted in (apps/desktop/src/main/launchHistory.ts):
 * `launch_after` install / update / same_version and `since_last_launch`
 * lt_1m / lt_1h / lt_1d / ge_1d / none. For slock.web.boot_timing only. Null
 * on browsers and older shells, or when either value is not one of these.
 */
export function desktopLaunchKindAttrs(): DesktopLaunchKindAttrs | null {
  try {
    const launch = getDesktopBridge()?.launch;
    const after = launch?.launchAfter;
    const since = launch?.sinceLastLaunch;
    if (typeof after !== "string" || typeof since !== "string" || !LAUNCH_AFTER.has(after) || !SINCE_LAST_LAUNCH.has(since)) return null;
    return { launch_after: after, since_last_launch: since };
  } catch {
    return null;
  }
}
