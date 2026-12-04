// An installed App's update that waits on an admin (Approve update, #16559),
// as the detail's banner and the review dialog read it (App detail v6, D17):
// the login scopes and data groups it adds and removes, its agent text before
// and after, and a card-button address it changed. The banner names only the
// kinds of change it has; the dialog shows a section per kind.

import type { AppPermissionUpdateChange } from "../../lib/appPermissionUpdateChange";
import type { AppPromptTextFields } from "../../lib/appPromptText";

export type AppUpdateReview = {
  /** Scopes and groups against this Server's approval; all empty when only the text changed. */
  change: AppPermissionUpdateChange;
  /** The agent text: what agents use now (null before any confirmation) and what approving confirms. */
  promptText: { before: AppPromptTextFields | null; after: AppPromptTextFields } | null;
  /** The card-button address the App changed after this Server allowed it, and the one allowed before. */
  actionEndpoint: { current: string; allowed: string | null } | null;
};

/** A kind of change the banner names, in the order it names them. */
export type AppUpdateChangeKind =
  | { kind: "scopes"; count: number }
  | { kind: "groups" }
  | { kind: "text" }
  | { kind: "endpoint" };

/**
 * What waits for approval, kind by kind. Removed scopes and groups are not
 * among them: they take effect without an approval, so the banner, which says
 * none of this takes effect before one, doesn't name them.
 */
export function appUpdateChangeKinds(review: AppUpdateReview): AppUpdateChangeKind[] {
  const kinds: AppUpdateChangeKind[] = [];
  if (review.change.addedScopes.length > 0) kinds.push({ kind: "scopes", count: review.change.addedScopes.length });
  if (review.change.addedGroups.length > 0) kinds.push({ kind: "groups" });
  if (review.promptText) kinds.push({ kind: "text" });
  if (review.actionEndpoint) kinds.push({ kind: "endpoint" });
  return kinds;
}

/** An update that changes nothing in scopes or groups: only its text, its address, or both. */
export const NO_PERMISSION_CHANGE: AppPermissionUpdateChange = {
  addedScopes: [],
  addedGroups: [],
  removedScopes: [],
  removedGroups: [],
  unchangedScopes: [],
  unchangedGroups: [],
};
