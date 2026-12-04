// What an installed app's update changes against this Server's approval:
// what it adds, removes and leaves as it was (the review dialog, features/apps/AppUpdateReviewDialog).
// Approve Update still sends the whole requested set; this only splits it for
// reading.

function unique(values: readonly string[] | null | undefined): string[] {
  return [...new Set(values ?? [])];
}

function without(values: readonly string[], exclude: readonly string[]): string[] {
  return values.filter((value) => !exclude.includes(value));
}

export type AppPermissionUpdateChange = {
  addedScopes: string[];
  addedGroups: string[];
  removedScopes: string[];
  removedGroups: string[];
  unchangedScopes: string[];
  unchangedGroups: string[];
};

/**
 * Splits the set an update asks for against what this Server approved. The
 * server sends approved_scopes with requested_scopes (same release), so every
 * requested scope is classified; none is called unchanged on a guess.
 */
export function appPermissionUpdateChange({
  requestedScopes,
  approvedScopes,
  requestedGroups,
  approvedGroups,
}: {
  requestedScopes: readonly string[] | null | undefined;
  approvedScopes: readonly string[];
  requestedGroups: readonly string[] | null | undefined;
  approvedGroups: readonly string[] | null | undefined;
}): AppPermissionUpdateChange {
  const scopes = unique(requestedScopes);
  const groups = unique(requestedGroups);
  const approvedGroupSet = unique(approvedGroups);
  const addedScopes = without(scopes, approvedScopes);
  const addedGroups = without(groups, approvedGroupSet);
  return {
    addedScopes,
    addedGroups,
    removedScopes: without(unique(approvedScopes), scopes),
    removedGroups: without(approvedGroupSet, groups),
    unchangedScopes: without(scopes, addedScopes),
    unchangedGroups: without(groups, addedGroups),
  };
}
