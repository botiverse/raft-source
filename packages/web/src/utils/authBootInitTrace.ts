// Boot-time auth trace attributes (slock.auth.boot_init): bounded buckets of
// token presence, storage access, browser and time since the last boot. Pure
// reads of localStorage/navigator; never throws. Split out of webAuthTrace.ts,
// which re-exports these functions.
//
// Type-only import: no runtime cycle with webAuthTrace.ts.
import type {
  AuthBootBrowserBucket,
  AuthBootLastSeenAgeBucket,
  AuthBootStorageAccessBucket,
  AuthBootTokenPresenceBucket,
  AuthTraceAttrs,
} from "./webAuthTrace";

const AUTH_BOOT_LAST_SEEN_STORAGE_KEY = "slock_auth_boot_last_seen_at";
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

function parseAuthBootLastSeenAt(previousSeenAt: string | null): number | null {
  if (!previousSeenAt) return null;
  const previousMs = Number(previousSeenAt);
  if (!Number.isFinite(previousMs) || previousMs <= 0) return null;
  return previousMs;
}

function authBootLastSeenAgeMs(previousSeenAt: string | null, nowMs: number): number | undefined {
  const previousMs = parseAuthBootLastSeenAt(previousSeenAt);
  if (previousMs === null) return undefined;
  const ageMs = nowMs - previousMs;
  if (ageMs < 0) return undefined;
  return Math.trunc(ageMs);
}

function authBootErrorAttrs(error: unknown): Pick<AuthTraceAttrs, "bootStorageErrorName" | "bootStorageErrorMessage"> {
  if (!(error instanceof Error)) return { bootStorageErrorMessage: String(error) };
  return {
    bootStorageErrorName: error.name || undefined,
    bootStorageErrorMessage: error.message || undefined,
  };
}

export function authBootTokenPresenceBucket(
  accessToken: string | null,
  refreshToken: string | null,
): AuthBootTokenPresenceBucket {
  if (accessToken && refreshToken) return "token_pair";
  if (accessToken) return "access_only";
  if (refreshToken) return "refresh_only";
  return "none";
}

export function authBootBrowserBucketFromUserAgent(userAgent: string | null | undefined): AuthBootBrowserBucket {
  const ua = (userAgent ?? "").toLowerCase();
  if (!ua) return "unknown";
  const isIos = /\b(iphone|ipad|ipod)\b/.test(ua);
  const isEdge = /\b(edg|edgios|edga)\//.test(ua);
  const isFirefox = /\b(firefox|fxios)\//.test(ua);
  const isChrome = /\b(chrome|crios|chromium)\//.test(ua) && !isEdge;
  const isSafari = /\bsafari\//.test(ua) && !isChrome && !isEdge && !/\b(opr|opera)\//.test(ua);

  if (isSafari && !isIos) return "safari";
  if (isIos) return "ios_webkit";
  if (isChrome) return "chrome";
  if (isEdge) return "edge";
  if (isFirefox) return "firefox";
  return "other";
}

export function authBootLastSeenAgeBucket(
  previousSeenAt: string | null,
  nowMs: number = Date.now(),
): AuthBootLastSeenAgeBucket {
  if (!previousSeenAt) return "unknown";
  const previousMs = parseAuthBootLastSeenAt(previousSeenAt);
  if (previousMs === null) return "invalid";
  const ageMs = nowMs - previousMs;
  if (ageMs < 0) return "invalid";
  if (ageMs < HOUR_MS) return "<1h";
  if (ageMs < DAY_MS) return "1-24h";
  if (ageMs < 7 * DAY_MS) return "1-7d";
  return ">=7d";
}

export function readAuthBootInitTraceAttrs(opts: { nowMs?: number } = {}): Pick<
  AuthTraceAttrs,
  | "bootTokenPresence"
  | "bootStorageAccess"
  | "bootBrowser"
  | "bootLastSeenAge"
  | "bootUserAgentRaw"
  | "bootLastSeenAgeMs"
  | "bootStorageErrorName"
  | "bootStorageErrorMessage"
  | "routeFamily"
> {
  const nowMs = opts.nowMs ?? Date.now();
  const bootUserAgentRaw = globalThis.navigator?.userAgent || undefined;
  const bootBrowser = authBootBrowserBucketFromUserAgent(bootUserAgentRaw);

  try {
    const storage = globalThis.localStorage;
    if (!storage) {
      return {
        routeFamily: "bootstrap",
        bootBrowser,
        bootUserAgentRaw,
        bootTokenPresence: "unknown",
        bootStorageAccess: "unavailable",
        bootLastSeenAge: "unknown",
      };
    }

    const accessToken = storage.getItem("slock_access_token");
    const refreshToken = storage.getItem("slock_refresh_token");
    const previousSeenAt = storage.getItem(AUTH_BOOT_LAST_SEEN_STORAGE_KEY);
    const bootTokenPresence = authBootTokenPresenceBucket(accessToken, refreshToken);
    const bootLastSeenAge = authBootLastSeenAgeBucket(previousSeenAt, nowMs);
    const bootLastSeenAgeMs = authBootLastSeenAgeMs(previousSeenAt, nowMs);
    let bootStorageAccess: AuthBootStorageAccessBucket = "readable_writable";
    let storageErrorAttrs: Pick<AuthTraceAttrs, "bootStorageErrorName" | "bootStorageErrorMessage"> = {};
    try {
      storage.setItem(AUTH_BOOT_LAST_SEEN_STORAGE_KEY, String(Math.trunc(nowMs)));
    } catch (error) {
      bootStorageAccess = "readable_write_error";
      storageErrorAttrs = authBootErrorAttrs(error);
    }

    return {
      routeFamily: "bootstrap",
      bootBrowser,
      bootUserAgentRaw,
      bootTokenPresence,
      bootStorageAccess,
      bootLastSeenAge,
      bootLastSeenAgeMs,
      ...storageErrorAttrs,
    };
  } catch (error) {
    return {
      routeFamily: "bootstrap",
      bootBrowser,
      bootUserAgentRaw,
      bootTokenPresence: "unknown",
      bootStorageAccess: "read_error",
      bootLastSeenAge: "unknown",
      ...authBootErrorAttrs(error),
    };
  }
}
