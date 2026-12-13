/**
 * An App just added for selected agents opens on its agent list (#proj-apps:#102, design 6):
 * the install marks it, and the detail's "Who can use it" takes the mark once, when it first
 * draws that App's card (its Edit), and opens the list's dialog (#wg-apps-ux:#20, App detail v6). One App at a
 * time; a later mark replaces it.
 */
let pendingAppId: string | null = null;

/** Marks `appId`: its install confirmation's Add, for selected agents. */
export function revealAgentListOnOpen(appId: string): void {
  pendingAppId = appId;
}

/** Whether the list of `appId` should open now; true at most once per mark. */
export function takeAgentListReveal(appId: string): boolean {
  if (pendingAppId !== appId) return false;
  pendingAppId = null;
  return true;
}
