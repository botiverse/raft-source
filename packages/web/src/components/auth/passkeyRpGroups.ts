/**
 * Passkeys under two RP IDs while they move from raft.build to app.raft.build
 * (#proj-landing:3bfc5b9c; server services/secondFactor/webauthn.ts). Every
 * assertion options request takes `rp: "current" | "legacy"` (default: the
 * person's passkeys under the current RP ID if any, else the legacy ones);
 * 404 `passkey_rp_unavailable` when the group asked for has none.
 *
 * The second step's and step-up's options also say `otherRps`: the other
 * group, present only while a legacy RP ID is set and the person has a
 * passkey there. The prompt that found nothing offers it
 * (useEarlierPasskey.ts). Not on the sign-in page's anonymous options, whose
 * `rp` alone says a legacy RP ID is set (usePasskeySignIn.ts).
 *
 * This device remembers which group last answered a passkey-only sign-in
 * (PASSKEY_RP_GROUP_KEY; not the second step or step-up, whose key may be a
 * non-discoverable security key), only while the server names groups:
 * the sign-in page's link asks that group first (#proj-auth:#2). Only the
 * group, never the account, and kept after signing out.
 */
import type { PasskeyRequestOptionsJSON } from "./webauthn";

/** Which RP ID's passkeys a prompt offers. */
export type PasskeyRpGroup = "current" | "legacy";

/** Assertion options and the other groups the person also has passkeys in (may be empty). */
export interface StartedPasskeyAssertion {
  options: PasskeyRequestOptionsJSON;
  otherRps: PasskeyRpGroup[];
}

/** An options body's `rp`; anything else is absent. */
export function rpOf(value: unknown): PasskeyRpGroup | undefined {
  return value === "current" || value === "legacy" ? value : undefined;
}

/** An options body's `otherRps`; unknown entries dropped, absent is empty. */
export function otherRpsOf(value: unknown): PasskeyRpGroup[] {
  return Array.isArray(value)
    ? value.filter((rp): rp is PasskeyRpGroup => rp === "current" || rp === "legacy")
    : [];
}

/** The request body's `rp`: only when a group is asked for (the server's default otherwise). */
export function rpBody(rp: PasskeyRpGroup | undefined): { rp?: PasskeyRpGroup } {
  return rp ? { rp } : {};
}

/** The other group: what a prompt that found nothing in `rp` offers next. */
export function otherRp(rp: PasskeyRpGroup): PasskeyRpGroup {
  return rp === "current" ? "legacy" : "current";
}

// ── The group that answered last on this device ──

export const PASSKEY_RP_GROUP_KEY = "raft.passkey.rp-group";

/** Remembers that a passkey in `rp` answered here (no account, only the group). */
export function rememberPasskeyRpGroup(rp: PasskeyRpGroup): void {
  try {
    localStorage.setItem(PASSKEY_RP_GROUP_KEY, rp);
  } catch {
    // Storage off: the next sign-in asks the current group first.
  }
}

/** The group that answered last here; null when none is remembered (or the value isn't a group). */
export function rememberedPasskeyRpGroup(): PasskeyRpGroup | null {
  try {
    return rpOf(localStorage.getItem(PASSKEY_RP_GROUP_KEY)) ?? null;
  } catch {
    return null;
  }
}

/** Forgets the remembered group (its RP ID is gone from the server). */
export function forgetPasskeyRpGroup(): void {
  try {
    localStorage.removeItem(PASSKEY_RP_GROUP_KEY);
  } catch {
    // Storage off: nothing was remembered.
  }
}
