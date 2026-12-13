/**
 * Synchronous boot-route decision for the single `index.html` entry (`main.tsx`).
 *
 * Anonymous visits to a canonical Artifact URL (`/artifacts/<id>` or
 * `/artifacts/<id>/v/<n>`) take the lightweight `publicArtifactEntry` bundle
 * instead of loading the full Raft workspace SPA. Any transition into sign-in
 * or an unavailable/non-public Artifact performs a full-page handoff to
 * `fullAppEntry` via `FORCE_FULL_APP_BOOT_KEY` in `sessionStorage` (with a
 * one-shot `FORCE_FULL_APP_QUERY_PARAM` URL fallback when storage is disabled
 * or throws) — never an in-place hot-swap.
 */

export const FORCE_FULL_APP_BOOT_KEY = "raft.boot.forceFullApp";
export const FORCE_FULL_APP_QUERY_PARAM = "raft_full_boot";
export const CANONICAL_ARTIFACT_BOOT_PATH = /^\/artifacts\/([^/]+)(?:\/v\/([^/]+))?\/?$/;

export interface CanonicalArtifactBootPath {
  id: string;
  version: string | undefined;
}

export interface FullAppHandoffState {
  wasHandoff: boolean;
  dismissArtifactId: string | null;
}

export function parseCanonicalArtifactBootPath(pathname: string): CanonicalArtifactBootPath | null {
  const match = CANONICAL_ARTIFACT_BOOT_PATH.exec(pathname);
  if (!match) return null;
  try {
    return {
      id: decodeURIComponent(match[1]!),
      version: match[2] ? decodeURIComponent(match[2]) : undefined,
    };
  } catch {
    return null;
  }
}

export function hasStoredAccessToken(storage: Pick<Storage, "getItem"> | null): boolean {
  if (!storage) return false;
  try {
    const token = storage.getItem("slock_access_token");
    return typeof token === "string" && token.trim().length > 0;
  } catch {
    return false;
  }
}

export function peekForceFullAppBoot(session: Pick<Storage, "getItem"> | null): string | null {
  if (!session) return null;
  try {
    const value = session.getItem(FORCE_FULL_APP_BOOT_KEY);
    return typeof value === "string" && value.length > 0 ? value : null;
  } catch {
    return null;
  }
}

export function readForceFullAppQueryParam(search: string): string | null {
  if (!search) return null;
  try {
    const value = new URLSearchParams(search).get(FORCE_FULL_APP_QUERY_PARAM);
    return value !== null && value.length > 0 ? value : null;
  } catch {
    return null;
  }
}

export function hasForceFullAppQueryParam(search: string): boolean {
  return /[?&]raft_full_boot(=|&|$)/.test(search);
}

/** Build the URL with the one-shot full-app fallback query param preserved alongside existing search & hash. */
export function withForceFullAppQueryParam(
  loc: Pick<Location, "pathname" | "search" | "hash">,
  token: string,
): string {
  const params = new URLSearchParams(loc.search);
  params.set(FORCE_FULL_APP_QUERY_PARAM, token);
  const query = params.toString();
  return `${loc.pathname}${query ? `?${query}` : ""}${loc.hash}`;
}

/** Build the URL with the one-shot full-app fallback query param stripped. */
export function withoutForceFullAppQueryParam(
  loc: Pick<Location, "pathname" | "search" | "hash">,
): string {
  const params = new URLSearchParams(loc.search);
  params.delete(FORCE_FULL_APP_QUERY_PARAM);
  const query = params.toString();
  return `${loc.pathname}${query ? `?${query}` : ""}${loc.hash}`;
}

let consumedHandoff: FullAppHandoffState | null = null;

/**
 * Consumes the one-shot full-app handoff marker once per page load (from
 * `sessionStorage` and/or the `raft_full_boot` query param fallback, stripping
 * the query param via `history.replaceState`). Subsequent calls return the
 * cached result so React StrictMode double-invocation is side-effect-free.
 */
export function consumeFullAppHandoff(options?: {
  session?: Pick<Storage, "getItem" | "removeItem"> | null;
  loc?: Pick<Location, "pathname" | "search" | "hash">;
  hist?: Pick<History, "state" | "replaceState">;
}): FullAppHandoffState {
  if (consumedHandoff !== null && !options) return consumedHandoff;
  const session = options && "session" in options ? options.session : (typeof window !== "undefined" ? safeSessionStorage() : null);
  const loc = options?.loc ?? (typeof window !== "undefined" ? window.location : null);
  const hist = options?.hist ?? (typeof window !== "undefined" ? window.history : null);

  let raw: string | null = null;
  let wasHandoff = false;

  if (session) {
    try {
      const value = session.getItem(FORCE_FULL_APP_BOOT_KEY);
      if (value !== null) {
        session.removeItem(FORCE_FULL_APP_BOOT_KEY);
        wasHandoff = true;
        raw = value;
      }
    } catch {
      // Storage unavailable or blocked; fall through to URL fallback.
    }
  }

  if (loc && hasForceFullAppQueryParam(loc.search)) {
    const fromQuery = readForceFullAppQueryParam(loc.search);
    wasHandoff = true;
    if (!raw && fromQuery) raw = fromQuery;
    if (hist) {
      try {
        hist.replaceState(hist.state, "", withoutForceFullAppQueryParam(loc));
      } catch {
        // Ignore history restriction errors.
      }
    }
  }

  const dismissArtifactId = raw && raw !== "*" && raw !== "1" ? raw : null;
  const result: FullAppHandoffState = { wasHandoff, dismissArtifactId };
  if (!options) consumedHandoff = result;
  return result;
}

/**
 * Pure read of the already-consumed handoff dismiss id (falls back to consuming
 * once if `App` mounted without going through `startFullAppBoot`, e.g. in tests).
 */
export function getConsumedFullAppArtifactDismissId(): string | null {
  return (consumedHandoff ?? consumeFullAppHandoff()).dismissArtifactId;
}

/** Test seam to reset module-level handoff state. */
export function __resetFullAppHandoffForTest(): void {
  consumedHandoff = null;
}

export function isAnonymousCanonicalArtifactBoot(
  loc: Pick<Location, "pathname" | "search">,
  storage: Pick<Storage, "getItem"> | null,
  session: Pick<Storage, "getItem"> | null,
  options: { isDesktopHost?: boolean; useFakeArtifacts?: boolean } = {},
): boolean {
  if (options.isDesktopHost || options.useFakeArtifacts) return false;
  if (/[?&]auth_callback(=|&|$)/.test(loc.search)) return false;
  if (hasForceFullAppQueryParam(loc.search)) return false;
  if (peekForceFullAppBoot(session) !== null) return false;
  if (hasStoredAccessToken(storage)) return false;
  return parseCanonicalArtifactBootPath(loc.pathname) !== null;
}

/**
 * Full-page switch from the lightweight public Artifact entry into the full
 * Raft app (e.g. Sign Up / Log In, Fork in Raft, or non-public 404).
 *
 * Uses `sessionStorage` when readable/writable so the URL stays clean; when
 * storage is disabled or throws (strict privacy browsers / embedded WebViews),
 * falls back to a one-shot `?raft_full_boot=...` query param via
 * `location.replace` so the reload happens at most once and never loops.
 */
export function handoffToFullApp(
  dismissArtifactId: string | null = null,
  deps?: {
    session?: Pick<Storage, "getItem" | "setItem"> | null;
    loc?: Pick<Location, "pathname" | "search" | "hash" | "reload" | "replace">;
  },
): void {
  const token = dismissArtifactId || "*";
  const session = deps && "session" in deps ? deps.session : safeSessionStorage();
  const loc = deps?.loc ?? window.location;

  let persistedInStorage = false;
  if (session) {
    try {
      session.setItem(FORCE_FULL_APP_BOOT_KEY, token);
      persistedInStorage = session.getItem(FORCE_FULL_APP_BOOT_KEY) === token;
    } catch {
      persistedInStorage = false;
    }
  }

  if (persistedInStorage) {
    loc.reload();
    return;
  }

  loc.replace(withForceFullAppQueryParam(loc, dismissArtifactId || "1"));
}

export function safeLocalStorage(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export function safeSessionStorage(): Storage | null {
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
}
