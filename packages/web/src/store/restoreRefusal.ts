import { getApiErrorResponse } from "../utils/apiErrorResponse";
import { isAccountDeletionPendingError } from "./accountDeletionPending";

/**
 * A restore's 403 that the app has no page for (account_deletion_pending has
 * its gate, store/accountDeletionPending.ts): the server's sentence, which
 * AuthBootstrapStatus shows with the session kept (authStore
 * `restoreRefusal`, refusal P3 slice B2). SSO_REQUIRED's too: shown while
 * api/client.ts leaves for that Server's sign-in, or when that redirect is
 * paused (ssoSignIn.ts). Null for any other failure, or a 403 with no sentence.
 */
export function restoreRefusalOf(err: unknown): string | null {
  const response = getApiErrorResponse(err);
  if (response?.status !== 403 || isAccountDeletionPendingError(err)) return null;
  return response.error?.trim() || null;
}
