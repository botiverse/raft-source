/**
 * The answer that ends a session: 401, whatever its code (an unknown 401
 * too, so a revoked sign-in can't linger). A 403 never does: it refuses
 * one thing to a session that is still good (account_deletion_pending,
 * SSO_REQUIRED, or a sentence to show; authStore restoreRefusal).
 */
export function isSessionEndedStatus(status: number | undefined): boolean {
  return status === 401;
}

export class MissingRefreshTokenError extends Error {
  constructor() {
    super("Missing refresh token");
    this.name = "MissingRefreshTokenError";
  }
}

export function setAuthRefreshAttemptIdOnError(error: unknown, authRefreshAttemptId: string): void {
  if (!error || typeof error !== "object") return;
  Object.defineProperty(error, "authRefreshAttemptId", {
    configurable: true,
    enumerable: false,
    value: authRefreshAttemptId,
  });
}

export function authRefreshAttemptIdFromError(err: unknown): string | undefined {
  const value = (err as { authRefreshAttemptId?: unknown } | null)?.authRefreshAttemptId;
  return typeof value === "string" && /^arf_[0-9a-f]{16}$/.test(value) ? value : undefined;
}

export function isMissingRefreshTokenError(err: unknown): boolean {
  return err instanceof MissingRefreshTokenError || (err as any)?.name === "MissingRefreshTokenError";
}
