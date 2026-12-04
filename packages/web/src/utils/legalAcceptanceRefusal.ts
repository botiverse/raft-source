import { refusalCodeOf } from "./apiErrorResponse";

export type LegalAcceptanceRefusalCode = "LEGAL_ACCEPTANCE_REQUIRED" | "TERMS_CHANGED";

/**
 * A sign-in whose profile has no account yet, refused until the person
 * accepts the terms (422 `LEGAL_ACCEPTANCE_REQUIRED`) or their current
 * version (409 `TERMS_CHANGED`). Read from `code`, or from `error` where
 * today's Server sends the code (legalAcceptanceService.ts
 * legalAcceptanceErrorResponse). Null for any other failure.
 */
export function legalAcceptanceRefusalOf(data: unknown): LegalAcceptanceRefusalCode | null {
  const code = refusalCodeOf(data);
  return code === "LEGAL_ACCEPTANCE_REQUIRED" || code === "TERMS_CHANGED" ? code : null;
}
