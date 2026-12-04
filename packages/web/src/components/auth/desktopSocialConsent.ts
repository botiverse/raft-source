/**
 * A Raft Desktop social sign-in waiting for the person to accept the terms
 * (#proj-analytics:#53). The profile has no account yet, so the server refused
 * to create one (422 LEGAL_ACCEPTANCE_REQUIRED) without spending the one-time
 * code: the same code, with the acceptance, finishes the sign-up. Memory only:
 * a reload starts the sign-in again. Beside the store, not in the step's
 * component, so App.tsx asks it without taking the page into the first
 * download (as secondFactorSignIn.ts).
 */
import { create } from "zustand";

export interface PendingDesktopSocialConsent {
  providerLabel: string;
  /** 409 TERMS_CHANGED: the terms this app knows are not the current ones. */
  termsChanged: boolean;
  /**
   * Finish with the acceptance: signed in, or back to sign-in with a toast
   * saying why. Resolves while the step stays (the network failed, or the
   * server asks again).
   */
  accept: () => Promise<void>;
}

export const useDesktopSocialConsent = create<{ pending: PendingDesktopSocialConsent | null }>(() => ({ pending: null }));

export function useDesktopSocialConsentPending(): boolean {
  return useDesktopSocialConsent((state) => state.pending !== null);
}

export function startDesktopSocialConsent(pending: PendingDesktopSocialConsent): void {
  useDesktopSocialConsent.setState({ pending });
}

/** Back to sign-in: the code is dropped here and expires on the server. */
export function clearDesktopSocialConsent(): void {
  useDesktopSocialConsent.setState({ pending: null });
}
