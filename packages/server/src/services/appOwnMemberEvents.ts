import { and, eq, exists, inArray, isNull, sql } from "drizzle-orm";
import type { DatabaseExecutor } from "../db/index";
import { oauthAccessTokens, oauthUserConsents } from "../db/schema";
import { isAppOwnMemberEvent, type AppOwnMemberEventType } from "./appOutboundPermissionService";
import { createAccountLoginGateChecker } from "./oauthAccountLogin";

/**
 * Own membership events (#proj-apps:#98: Tenny 778a02c7, Warden dd8a2cc7 and
 * fa6881f7). An installation whose effective groups lack `server`, of an App
 * in account mode whose audience includes the Server (accountModeServerInfoInScope,
 * which puts these events in its effective authority without `server`),
 * gets server.member_added / _removed / _role_changed only about the person
 * who signed in to the App for every Server, and only their own. That login
 * already showed the App the person's Servers and roles, so this tells it
 * nothing about anyone else. With `server` the events are ordinary ones.
 *
 * - Emit: a row only for a human member who, at emit time, has an active
 *   account-mode consent and an unrevoked account-mode login token for the
 *   App, while the account-login switches allow them. At emit, because an
 *   account deletion announces the removal in the transaction that then
 *   revokes them.
 * - Delivery: re-checked with the installation's groups at that time. The
 *   consent need not still be active, but once it is revoked only a removal
 *   is delivered.
 * - A removal (isMemberRemoval: shown here as server.member_removed) of a
 *   person who signed in is always sent: the switches (evaluateAccountLoginGate)
 *   decide neither its row nor its delivery (#proj-apps:#128, Tenny 500c0d0d,
 *   Warden 1430d7ea). It names only the `sub` the App got at sign-in and tells
 *   it to end their access; the switches limit what an App learns, never what
 *   it is told to give up. Every other own event still needs them on.
 * - A guest is answered as a non-member, as by the own-role read: joining or
 *   leaving as a guest is no event at all, and becoming or ceasing to be one
 *   is a removal or an addition.
 */

/**
 * A removal (membership-events.md, "Who is named"): server.member_removed of
 * someone who was not a guest, or server.member_role_changed from another
 * role into guest. Either ends the person's use of an account-mode App on
 * that Server. A guest leaving is not one: their use ended when they became a
 * guest. An installation without `server` sees exactly these as
 * server.member_removed (ownMemberEventView).
 */
export function isMemberRemoval(eventType: string, provenance: Record<string, unknown>): boolean {
  if (eventType === "server.member_removed") return provenance.role !== "guest";
  if (eventType === "server.member_role_changed") {
    return provenance.role === "guest" && typeof provenance.previous_role === "string" && provenance.previous_role !== "guest";
  }
  return false;
}

/** An event as an installation without `server` sees it: its type and provenance. */
export type OwnMemberEventView = { type: AppOwnMemberEventType; provenance: Record<string, unknown> };

/**
 * The event as shown to an installation without `server`, or null when such
 * an installation never sees it (not a human's membership event, or one that
 * shows the person only as a guest).
 */
export function ownMemberEventView(eventType: string, provenance: Record<string, unknown>): OwnMemberEventView | null {
  if (!isAppOwnMemberEvent(eventType) || provenance.principal_type !== "human") return null;
  const role = provenance.role;
  if (eventType !== "server.member_role_changed") {
    return role === "guest" ? null : { type: eventType, provenance };
  }
  const { previous_role: previousRole, ...rest } = provenance;
  if (typeof previousRole !== "string" || typeof role !== "string") return null;
  if (role === "guest" && previousRole !== "guest") {
    // Shown like any removal: the role they left with, nothing about the guest.
    return { type: "server.member_removed", provenance: { ...rest, role: previousRole } };
  }
  if (previousRole === "guest" && role !== "guest") return { type: "server.member_added", provenance: rest };
  if (role === "guest") return null;
  return { type: eventType, provenance };
}

/**
 * An installation on the event's Server, with its effective authority now
 * (computeEffectiveAppOutboundAuthority with accountModeServerInfoInScope:
 * account mode and audience, subscription and the App's current request).
 */
export type OwnMemberEventInstallation = {
  clientId: string;
  accountLoginSuspendedAt: Date | null;
  effective: { groups: readonly string[]; events: readonly string[] };
};

/** The installation takes this event type only as its signed-in person's own event. */
export function takesOwnMemberEvent(installation: OwnMemberEventInstallation, type: AppOwnMemberEventType): boolean {
  return !installation.effective.groups.includes("server") && installation.effective.events.includes(type);
}

/**
 * Emit time, one query for a chunk: which of these people signed in to which
 * of these Apps for every Server, with the consent still active and a login
 * token unrevoked, and the account-login switches allowing them, except for
 * `removalUserIds`, whose event is a removal: the switches don't decide that.
 * Keys `${clientId}:${userId}`.
 */
export async function signedInForOwnMemberEvents(input: {
  userIds: readonly string[];
  removalUserIds: ReadonlySet<string>;
  clients: ReadonlyMap<string, { accountLoginSuspendedAt: Date | null }>;
}, executor: DatabaseExecutor): Promise<Set<string>> {
  const signedIn = new Set<string>();
  if (input.userIds.length === 0 || input.clients.size === 0) return signedIn;
  const rows = await executor.select({ userId: oauthUserConsents.userId, clientId: oauthUserConsents.clientId })
    .from(oauthUserConsents)
    .where(and(
      inArray(oauthUserConsents.userId, [...input.userIds]),
      inArray(oauthUserConsents.clientId, [...input.clients.keys()]),
      isNull(oauthUserConsents.serverId),
      isNull(oauthUserConsents.revokedAt),
      exists(accountLoginToken(executor, { revoked: false })),
    ));
  const gates = new Map<string, ReturnType<typeof createAccountLoginGateChecker>>();
  for (const row of rows) {
    if (input.removalUserIds.has(row.userId)) {
      signedIn.add(`${row.clientId}:${row.userId}`);
      continue;
    }
    let gate = gates.get(row.userId);
    if (!gate) gates.set(row.userId, gate = createAccountLoginGateChecker(row.userId, "membership_event", executor));
    const client = input.clients.get(row.clientId)!;
    if ((await gate({ id: row.clientId, accountLoginSuspendedAt: client.accountLoginSuspendedAt })).allowed) {
      signedIn.add(`${row.clientId}:${row.userId}`);
    }
  }
  return signedIn;
}

/**
 * Delivery time: the event as this installation without `server` gets it, or
 * null to suppress. The person must be one who signed in to the App for every
 * Server (an account-mode consent and login token, revoked or not, so the
 * delivery carries `sub`); a queued event about anyone else, as an
 * installation that lost `server` still holds, is suppressed. Once their
 * consent is revoked, only a removal still goes. A removal goes whatever the
 * account-login switches say; anything else only while they allow the person.
 */
export async function ownMemberEventForDelivery(input: {
  event: { eventType: string; subjectId: string | null; provenance: Record<string, unknown> };
  installation: OwnMemberEventInstallation;
}, executor: DatabaseExecutor): Promise<OwnMemberEventView | null> {
  const view = ownMemberEventView(input.event.eventType, input.event.provenance);
  const userId = input.event.subjectId;
  if (!view || !userId || !takesOwnMemberEvent(input.installation, view.type)) return null;
  const [consent] = await executor.select({ revokedAt: oauthUserConsents.revokedAt })
    .from(oauthUserConsents)
    .where(and(
      eq(oauthUserConsents.userId, userId),
      eq(oauthUserConsents.clientId, input.installation.clientId),
      isNull(oauthUserConsents.serverId),
      exists(accountLoginToken(executor, { revoked: true })),
    ))
    .limit(1);
  if (!consent) return null;
  if (isMemberRemoval(input.event.eventType, input.event.provenance)) return view;
  if (consent.revokedAt) return null;
  const gate = createAccountLoginGateChecker(userId, "membership_event", executor);
  const { allowed } = await gate({ id: input.installation.clientId, accountLoginSuspendedAt: input.installation.accountLoginSuspendedAt });
  return allowed ? view : null;
}

/** The outer consent row's person's account-mode login token for its App; `revoked` also counts revoked ones. */
function accountLoginToken(executor: DatabaseExecutor, options: { revoked: boolean }) {
  return executor.select({ one: sql`1` }).from(oauthAccessTokens).where(and(
    eq(oauthAccessTokens.clientId, oauthUserConsents.clientId),
    eq(oauthAccessTokens.userId, oauthUserConsents.userId),
    eq(oauthAccessTokens.principalType, "human"),
    isNull(oauthAccessTokens.serverId),
    options.revoked ? undefined : isNull(oauthAccessTokens.revokedAt),
  ));
}
