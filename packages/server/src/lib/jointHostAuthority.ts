/**
 * The host's authority an actor holds in a joint channel through the copy a
 * channel actor context resolves (#wg-rbac:#133): on the host's own copy, its
 * owner/admin role (`inherited`) or channel admin appointment (`appointed`)
 * there; on another server's copy, the person's own standing on the host
 * (`personHost`, lib/channelActorPermissions), or none. No imports: the audit
 * writer (services/channelMembershipAudit.ts) reads it too.
 */
export function jointHostAuthority(
  authority: { isHostEntry: boolean; inherited: boolean; appointed: boolean; personHost?: { inherited: boolean; appointed: boolean } },
): { inherited: boolean; appointed: boolean } {
  if (authority.isHostEntry) return { inherited: authority.inherited, appointed: authority.appointed };
  return authority.personHost ?? { inherited: false, appointed: false };
}

/**
 * What a joint channel action was authorized as (audit metadata
 * `jointAuthority`): the host's owner/admin role or its appointed channel
 * admin (from either copy), or the entry server's own owner/admin (its own
 * people and Agents, rule 2). Null when none applies.
 */
export type JointAuthorityBasis = "host_owner_admin" | "host_appointed" | "entry_owner_admin";

export function jointAuthorityBasis(
  authority: { isHostEntry: boolean; inherited: boolean; appointed: boolean; personHost?: { inherited: boolean; appointed: boolean } },
): JointAuthorityBasis | null {
  const host = jointHostAuthority(authority);
  if (host.inherited) return "host_owner_admin";
  if (host.appointed) return "host_appointed";
  return !authority.isHostEntry && authority.inherited ? "entry_owner_admin" : null;
}
