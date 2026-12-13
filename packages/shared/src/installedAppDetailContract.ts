// An installed App's detail as anyone in the Server reads it (#wg-apps-ux:#43):
// `GET /api/integrations/clients/:clientId/installed-detail`, for the signed-in
// member in their current server (X-Server-Id). Read only: what the App's
// detail shows a member besides its record (`GET /api/integrations/marketplace`
// or `/clients`). Owners and admins read it too; their own reads (the card
// buttons' `/action-endpoint`, the installation's `/install/app-notifications`)
// stay theirs and keep their answers.
//
// - `card_buttons`: whether the App's card buttons act on this Server (RFC 076
//   §17), the `mode` / `state` / `in_force` of the admins' read; null for an App
//   with no link-preview registration, or an approved official App (Raft
//   decides its buttons everywhere). No endpoint, reject reason or who changed it.
// - `link_previews`: the App's link-preview registration origin, its
//   `additional_origins` (sorted; the answer covers their links too), and the
//   reader's own answer (`not_asked` until they answer). They change it with
//   `POST /api/integrations/clients/:clientId/link-preview-consent` (on) and
//   `/link-preview-decline` (off). Null for an App with no registration.
// - `can_see`: the login scopes and data groups this Server approved for the
//   installation (the admins' `approved_scopes` / `approved_groups`); never
//   what an update waiting for approval asks for.
//
// 404 `installation_not_found` when the App is not actively installed on the
// current Server; 403 for a Guest (as the other App reads). Answers are per
// reader: `Cache-Control: private, no-store`.

export const INSTALLED_APP_CARD_BUTTON_MODES = ["own_server", "allow"] as const;
export type InstalledAppCardButtonsMode = (typeof INSTALLED_APP_CARD_BUTTON_MODES)[number];

export const INSTALLED_APP_CARD_BUTTON_STATES = ["no_endpoint", "off", "suspended", "on", "pending_review", "not_allowed", "endpoint_changed", "allowed"] as const;
export type InstalledAppCardButtonsState = (typeof INSTALLED_APP_CARD_BUTTON_STATES)[number];

export const INSTALLED_APP_LINK_PREVIEW_CHOICES = ["allowed", "declined", "not_asked"] as const;
export type InstalledAppLinkPreviewChoice = (typeof INSTALLED_APP_LINK_PREVIEW_CHOICES)[number];

export interface InstalledAppDetailResponse {
  card_buttons: { mode: InstalledAppCardButtonsMode; state: InstalledAppCardButtonsState; in_force: boolean } | null;
  link_previews: { origin: string; additional_origins: string[]; your_choice: InstalledAppLinkPreviewChoice } | null;
  can_see: { approved_scopes: string[]; approved_groups: string[] };
}
