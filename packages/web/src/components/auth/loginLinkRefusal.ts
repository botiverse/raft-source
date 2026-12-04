/**
 * The words the app login and revoke-link pages show for a refused request
 * (refusal P3 slice B4, #wg-ax:#13): picked by status, which those routes
 * answer one to one, not by their unlisted codes.
 */

export type AppLoginUnusableMessageId = "pages.appLogin.expired" | "pages.appLogin.alreadyUsed" | "pages.appLogin.invalid";

// refusal-ok: by status, which app login answers one to one (routes/appLogin.ts resolveErrorStatus:
// 410 request_expired, 409 request_already_resolved, else 404); its sentence is one generic line
// ("App login request is not usable"), so the page keeps its own words for each.
export function appLoginUnusableMessageId(status: number | undefined): AppLoginUnusableMessageId {
  if (status === 410) return "pages.appLogin.expired";
  if (status === 409) return "pages.appLogin.alreadyUsed";
  return "pages.appLogin.invalid";
}

export type RevokeFailureMessageId =
  | "pages.deviceLoginRevoke.linkUsed"
  | "pages.deviceLoginRevoke.computerLinkUsed"
  | "pages.deviceLoginRevoke.linkExpired"
  | "pages.deviceLoginRevoke.linkInvalid"
  | "pages.deviceLoginRevoke.failedFallback"
  | "pages.deviceLoginRevoke.computerFailedFallback";

// refusal-ok: by status, which the revoke route answers one to one (routes/deviceAuth.ts: 404
// revoke_link_invalid, 409 _used, 410 _expired); its sentence is one generic line ("This revoke
// link can't be used"), so the page keeps its own words for each.
export function revokeFailureMessageId(status: number | undefined, computer: boolean): RevokeFailureMessageId {
  if (status === 409) return computer ? "pages.deviceLoginRevoke.computerLinkUsed" : "pages.deviceLoginRevoke.linkUsed";
  if (status === 410) return "pages.deviceLoginRevoke.linkExpired";
  if (status === 404) return "pages.deviceLoginRevoke.linkInvalid";
  return computer ? "pages.deviceLoginRevoke.computerFailedFallback" : "pages.deviceLoginRevoke.failedFallback";
}
