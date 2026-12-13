/**
 * An account ops suspended for violating the Terms of Service (#triage:#814):
 * `users.retired_at` set and `users.retired_reason` starting with this prefix.
 * Anything after the prefix (a date, a ticket) is ops' own note. How ops
 * suspends one, and what its sign-ins answer: docs/operations/account-suspension.md.
 */
export const OPS_SUSPENDED_TOS_RETIRED_REASON_PREFIX = "ops_suspended_tos";

/** Whether a `retired_reason` is a Terms of Service suspension (matched exactly, case-sensitively). */
export function isOpsSuspendedTosRetiredReason(reason: string | null | undefined): boolean {
  return typeof reason === "string" && reason.startsWith(OPS_SUSPENDED_TOS_RETIRED_REASON_PREFIX);
}
