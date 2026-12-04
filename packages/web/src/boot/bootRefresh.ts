/**
 * Shared contract between Raft Desktop's pre-bundle boot refresh
 * (`apps/desktop/frontend/src/desktop/bootPrefetchScript.ts`) and the main
 * bundle's auth refresh layer (`utils/refreshCoordinator.ts`, `store/authStore.ts`).
 *
 * Kept dependency-free so `packages/web` never pulls the boot script's text into
 * the app bundle while both sides agree on the exact global key and shape.
 */

export const BOOT_REFRESH_GLOBAL = "__raftBootRefresh";

export interface BootRefreshTokens {
  readonly accessToken: string;
  readonly refreshToken: string;
}

export interface BootRefreshResult {
  readonly ok: boolean;
  readonly tokens?: BootRefreshTokens;
}

export interface BootRefreshHandle {
  /** The refresh token the boot script started rotating. */
  readonly rt: string;
  /** Settles once the boot refresh completes (never rejects; `{ ok: false }` on any error). */
  readonly p: Promise<BootRefreshResult>;
  done: boolean;
  ok: boolean;
  tokens: BootRefreshTokens | null;
  /** Trace metadata recorded when this page actually sent `POST /auth/refresh` (omitted when a sibling window rotated under the lock). */
  tp?: string;
  t?: number;
  d?: number;
  st?: number;
  h?: Headers;
  err?: unknown;
}

export function readBootRefreshHandle(): BootRefreshHandle | null {
  const value = (globalThis as Record<string, unknown>)[BOOT_REFRESH_GLOBAL];
  if (!value || typeof value !== "object") return null;
  const candidate = value as Partial<BootRefreshHandle>;
  if (typeof candidate.rt !== "string" || !candidate.p || typeof candidate.p.then !== "function") {
    return null;
  }
  return candidate as BootRefreshHandle;
}

export function clearBootRefreshHandle(expected?: BootRefreshHandle): void {
  const scope = globalThis as Record<string, unknown>;
  if (!expected || scope[BOOT_REFRESH_GLOBAL] === expected) {
    delete scope[BOOT_REFRESH_GLOBAL];
  }
}

/**
 * Clears and returns true when a pre-bundle boot refresh already completed and
 * rotated into the `currentRefreshToken` that `useAuthStore` just hydrated.
 */
export function consumeCompletedBootRefresh(currentRefreshToken: string): boolean {
  const handle = readBootRefreshHandle();
  if (!handle?.done || !handle.ok || handle.tokens?.refreshToken !== currentRefreshToken) {
    return false;
  }
  clearBootRefreshHandle(handle);
  return true;
}

/**
 * Adopts fresh tokens already written to localStorage by a pre-bundle boot
 * refresh (or another tab) when the store still holds an older `staleRefreshToken`.
 * Only intended for `"boot_expired"` refreshes — never for 401 recovery on an
 * already-active token.
 */
export function readAlreadyRotatedBootTokens(
  staleRefreshToken: string | null,
  isExpired: (accessToken: string) => boolean,
): BootRefreshTokens | null {
  if (!staleRefreshToken) return null;
  const accessToken = localStorage.getItem("slock_access_token");
  const refreshToken = localStorage.getItem("slock_refresh_token");
  if (!accessToken || !refreshToken || refreshToken === staleRefreshToken || isExpired(accessToken)) {
    return null;
  }
  clearBootRefreshHandle();
  return { accessToken, refreshToken };
}
