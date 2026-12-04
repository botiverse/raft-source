// `social_signup_refused` (Nova, 2026-11-22): POST /auth/mobile/oauth/complete
// refused to create a new account for a social profile because the request
// did not accept the current terms. Raft Desktop sends no acceptance and has no
// terms step, so a new person who picks "Continue with Google / GitHub /
// Apple" there ends at a "sign up with email and password first" toast. A
// server fact: best effort, never throws, never changes or delays the answer.
// No person (no account exists), no server, no device on the row.

import type { Request } from "express";
import type { SocialSignupRefusedReason } from "@botiverse/raft-shared";
import { LegalAcceptanceRequiredError, TermsChangedError } from "./legalAcceptanceService";
import { requestClientPlatform } from "./productEventContext";
import { getProductEventSink } from "./productEventIngest";
import { recordServerProductEvent } from "./serverProductEvents";
import type { SocialAuthProvider } from "./socialAuthService";

/** The reason for the two legal refusals; null for any other error (not this event's). */
export function socialSignupRefusalReason(err: unknown): SocialSignupRefusedReason | null {
  if (err instanceof LegalAcceptanceRequiredError) return "legal_acceptance_required";
  if (err instanceof TermsChangedError) return "terms_changed";
  return null;
}

/**
 * One row per refused request: a count of attempts, not of people. The same
 * person trying three times is three rows; no dedupe, no identifier. The
 * client is read as `account_created` reads it; the provider's profile, the
 * email, the handoff code and the IP are never on the row or in a log.
 *
 * Call it with the error the account creation threw: anything but the two
 * legal refusals records nothing.
 */
export function recordSocialSignupRefused(req: Request, method: SocialAuthProvider, err: unknown): void {
  try {
    const reason = socialSignupRefusalReason(err);
    if (reason === null) return;
    void recordServerProductEvent(getProductEventSink(req.app), {
      event: "social_signup_refused",
      userId: null,
      serverId: null,
      properties: {
        platform: requestClientPlatform(req.get("x-raft-client-platform"), req.get("user-agent")),
        method,
        reason,
      },
    }).catch((caught: unknown) => {
      console.warn("[product-events] social_signup_refused not recorded:", caught instanceof Error ? caught.name : "unknown");
    });
  } catch (caught) {
    console.warn("[product-events] social_signup_refused not recorded:", caught instanceof Error ? caught.name : "unknown");
  }
}
