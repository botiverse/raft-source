import type { MessageId } from "../../i18n/messages";
import { refusalSentenceOf } from "../../utils/apiErrorResponse";

const EMAIL_FORMAT = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Shared auth validation copy, as MESSAGE IDS.
 *
 * This was `AUTH_COPY`, a struct of five English sentences imported by four auth
 * pages. Every one of those pages could be migrated to react-intl, report zero
 * hardcoded-English findings, and still show English the moment a field failed
 * validation — the sentences lived one module away, so nothing at the call site
 * looked like copy.
 *
 * Typed as MessageId (not string) so an entry cannot quietly go back to being a
 * sentence: putting raw English here stops compiling.
 */
export const AUTH_MESSAGE_IDS = {
  invalidEmail: "auth.error.invalidEmail",
  passwordRequired: "auth.error.passwordRequired",
  passwordTooShort: "auth.error.passwordTooShort",
  passwordsDoNotMatch: "auth.error.passwordsDoNotMatch",
} as const satisfies Record<string, MessageId>;

export function isValidEmailFormat(email: string) {
  return EMAIL_FORMAT.test(email.trim());
}

/**
 * A failed auth request as display text: the refusal's own sentence (refusal
 * P3, #wg-ax:#13; AUTH_INVALID_CREDENTIALS only picked wording, and matching
 * its English sentence is gone), else `fallback` (a 5xx, no answer, a code
 * sent as `error`).
 */
export function authServerErrorMessage(error: unknown, fallback: string): string {
  return refusalSentenceOf(error) ?? fallback;
}
