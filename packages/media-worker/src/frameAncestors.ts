/**
 * Frame-ancestor origin validation for inline PDF previews served by `raft-media`.
 * Matches `packages/content-worker/src/appOrigins.ts` rules so `APP_ORIGIN`,
 * `EXTRA_APP_ORIGINS`, and `FRAMED_BY_ORIGINS` fail closed on malformed values.
 */

export const DESKTOP_APP_ORIGIN = "app://raft";
const HTTPS_ORIGIN_RE = /^https:\/\/[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*(:[1-9]\d{0,4})?$/;

export function isValidHttpsOrigin(origin: string): boolean {
  if (!HTTPS_ORIGIN_RE.test(origin)) return false;
  try {
    return new URL(origin).origin === origin;
  } catch {
    return false;
  }
}

export function extraAppOriginsOf(value: string | undefined): string[] {
  const origins: string[] = [];
  for (const entry of (value ?? "").split(",").map((part) => part.trim())) {
    if (!entry) continue;
    if (entry !== DESKTOP_APP_ORIGIN && !isValidHttpsOrigin(entry)) {
      throw new Error(`EXTRA_APP_ORIGINS: invalid origin ${JSON.stringify(entry)}`);
    }
    if (!origins.includes(entry)) origins.push(entry);
  }
  return origins;
}

export function framedByOriginsOf(value: string | undefined, appOrigins: readonly string[] = []): string[] {
  const origins: string[] = [];
  for (const entry of (value ?? "").split(/[\s,]+/)) {
    if (!entry) continue;
    if (!isValidHttpsOrigin(entry)) {
      throw new Error(`FRAMED_BY_ORIGINS: invalid https origin ${JSON.stringify(entry)}`);
    }
    if (appOrigins.includes(entry)) {
      throw new Error(`FRAMED_BY_ORIGINS: ${entry} duplicates APP_ORIGIN / EXTRA_APP_ORIGINS`);
    }
    if (!origins.includes(entry)) origins.push(entry);
  }
  return origins;
}

export interface ParsedOriginConfig {
  /** Exact configured Raft app origins (`APP_ORIGIN` + `EXTRA_APP_ORIGINS`). Used for CORS allowlist and PDF `frame-ancestors`. */
  readonly hostOrigins: readonly string[];
  /** Ancestor origins above the app (`FRAMED_BY_ORIGINS`). Used for PDF `frame-ancestors` ONLY, never CORS. */
  readonly framedBy: readonly string[];
  /** Combined `hostOrigins` + `framedBy` for inline PDF `frame-ancestors`. */
  readonly frameAncestors: readonly string[];
}

export function parseOriginConfig(env: {
  readonly APP_ORIGIN?: string;
  readonly EXTRA_APP_ORIGINS?: string;
  readonly FRAMED_BY_ORIGINS?: string;
}): ParsedOriginConfig {
  const primary = env.APP_ORIGIN?.trim() ?? "";
  if (!isValidHttpsOrigin(primary)) {
    throw new Error("APP_ORIGIN must be a valid https origin");
  }
  const hostOrigins = [primary, ...extraAppOriginsOf(env.EXTRA_APP_ORIGINS).filter((origin) => origin !== primary)];
  const framedBy = framedByOriginsOf(env.FRAMED_BY_ORIGINS, hostOrigins);
  return {
    hostOrigins,
    framedBy,
    frameAncestors: [...hostOrigins, ...framedBy],
  };
}

export function parseFrameAncestorOrigins(env: {
  readonly APP_ORIGIN?: string;
  readonly EXTRA_APP_ORIGINS?: string;
  readonly FRAMED_BY_ORIGINS?: string;
}): string[] {
  return [...parseOriginConfig(env).frameAncestors];
}
