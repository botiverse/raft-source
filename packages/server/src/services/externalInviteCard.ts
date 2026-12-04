/**
 * The `channel:invite_external` card's server reads (#wg-rbac:#123; the card
 * itself is actionCardsService's like every typed card). An agent in a joint
 * channel its server hosts proposes inviting people outside the server; a
 * host owner or admin sends from the existing dialog through the existing
 * routes, as themselves:
 *
 *   - POST /api/channels/:id/external-invites (externalInviteService.sendExternalInvites)
 *   - POST /api/channels/:id/connect-my-servers (jointMemberConnectService)
 *
 * This module answers whether the card's flag is on, keeps the card's
 * addresses where only the server reads them, and whether the world shows
 * the card was handled; it sends and connects nothing.
 *
 * Who sees the addresses (Warden ca4a0ab4, cindyz f9bdbd5b): only a person
 * who may send them. The card's message, which every member of the channel,
 * every server of the joint channel and agents read, carries their count
 * (shared storedChannelInviteExternalActionSchema); the addresses stay in
 * action_cards.payload (ExternalInviteCardPayload), served only by
 * GET /api/actions/:messageId/external-invite-addresses
 * (actionCardsService.readExternalInviteCardAddresses).
 */
import { and, eq, gte, inArray, sql } from "drizzle-orm";
import {
  EXTERNAL_INVITE_CARD_FEATURE_FLAG_KEY,
  isActionCardPastExpiry,
  type ChannelInviteExternalAction,
  type StoredChannelInviteExternalAction,
} from "@botiverse/raft-shared";
import type { DatabaseExecutor } from "../db/index";
import { actionCards, channelExternalInvites, channelHumans, jointChannelMembers, jointChannelServers, users } from "../db/schema";
import { evaluateFeatureFlag } from "./featureFlagService";
import { jointMembershipRemovalPendingSql } from "./jointHumanMembershipAccess";

/** Whether agents on this server may prepare, and people mark executed, `channel:invite_external` cards (missing or failing = off). */
export async function isExternalInviteCardEnabled(serverId: string): Promise<boolean> {
  try {
    return (await evaluateFeatureFlag({ key: EXTERNAL_INVITE_CARD_FEATURE_FLAG_KEY, serverId })).enabled;
  } catch (err) {
    console.warn("[external-invite-card] flag evaluation failed; reading it as off", err instanceof Error ? err.message : err);
    return false;
  }
}

/**
 * A `channel:invite_external` card's action_cards payload: the action its
 * message carries, plus the addresses, which only the server reads (the
 * mark-executed check, and the one read a person who may send them has:
 * openExternalInviteCardEmails). Cards prepared before the message stopped
 * carrying the addresses have no `addresses` here.
 */
export type ExternalInviteCardPayload = StoredChannelInviteExternalAction & { emails: string[] };

/** What prepare stores for an agent's invite card, resolved (resolveInviteExternalCard): the message's copy, and the server's. */
export function externalInviteCardToStore(action: ChannelInviteExternalAction): { storedAction: StoredChannelInviteExternalAction; cardPayload: ExternalInviteCardPayload } {
  const { emails = [], ...rest } = action;
  const storedAction: StoredChannelInviteExternalAction = { ...rest, addresses: emails.length };
  return { storedAction, cardPayload: { ...storedAction, emails } };
}

/** The card's addresses from the server's record of it (action_cards.payload); none when it has none. */
export async function externalInviteCardEmails(executor: DatabaseExecutor, messageId: string): Promise<string[]> {
  const [card] = await executor.select({ payload: actionCards.payload }).from(actionCards).where(eq(actionCards.messageId, messageId)).limit(1);
  return payloadEmails(card?.payload);
}

function payloadEmails(payload: unknown): string[] {
  const emails = payload && typeof payload === "object" ? (payload as { emails?: unknown }).emails : undefined;
  return Array.isArray(emails) ? emails.filter((email): email is string => typeof email === "string") : [];
}

/**
 * An open invite card's addresses, or null: unless the card is a
 * `channel:invite_external` card, still open (prepared and not past its 30
 * days: once handled, declined or expired its addresses are read by no one)
 * and its server's flag is on. Who may read them is the caller's check
 * (actionCardsService.readExternalInviteCardAddresses).
 */
export async function openExternalInviteCardEmails(executor: DatabaseExecutor, messageId: string): Promise<string[] | null> {
  const [card] = await executor.select({
    serverId: actionCards.serverId,
    actionType: actionCards.actionType,
    state: actionCards.state,
    createdAt: actionCards.createdAt,
    payload: actionCards.payload,
  }).from(actionCards).where(eq(actionCards.messageId, messageId)).limit(1);
  if (!card || card.actionType !== "channel:invite_external" || card.state !== "prepared") return null;
  if (isActionCardPastExpiry({ actionType: card.actionType, createdAt: card.createdAt })) return null;
  if (!await isExternalInviteCardEnabled(card.serverId)) return null;
  return payloadEmails(card.payload);
}

/**
 * Whether the card was handled since it was posted (`since`), by what the
 * person who marks it did or what is true now (Warden, #wg-rbac:#123). At
 * least one of:
 *   (a) one of the card's addresses has an external invite on its channel
 *       that this person sent since;
 *   (b) one of the card's addresses is in the channel now (a member of its
 *       joint, not queued for removal, or of the host's own copy);
 *   (c) a server this person connected (joined_by_user_id) joined the
 *       channel's joint since.
 * A card with no addresses is handled only by (c). An invite someone else
 * sent, or one from before the card, does not count. Nothing per address is
 * returned: the caller records the card's own count only.
 */
export async function externalInviteCardHandled(executor: DatabaseExecutor, input: {
  channelId: string;
  emails: readonly string[];
  userId: string;
  since: Date;
}): Promise<boolean> {
  const emails = [...new Set(input.emails.map((email) => email.trim().toLowerCase()))];
  if (emails.length > 0) {
    const [invited] = await executor.select({ id: channelExternalInvites.id }).from(channelExternalInvites).where(and(
      eq(channelExternalInvites.channelId, input.channelId),
      inArray(channelExternalInvites.email, emails),
      eq(channelExternalInvites.invitedByUserId, input.userId),
      gte(channelExternalInvites.createdAt, input.since),
    )).limit(1);
    if (invited) return true;
    const [inChannel] = await executor.select({ id: users.id }).from(users).where(and(
      inArray(sql`lower(${users.email})`, emails),
      sql`(
        EXISTS (SELECT 1 FROM ${channelHumans} WHERE ${channelHumans.channelId} = ${input.channelId}::uuid AND ${channelHumans.userId} = ${users.id})
        OR EXISTS (
          SELECT 1 FROM ${jointChannelMembers}
          JOIN ${jointChannelServers} ON ${jointChannelServers.jointChannelId} = ${jointChannelMembers.jointChannelId}
          WHERE ${jointChannelServers.localChannelId} = ${input.channelId}::uuid
            AND ${jointChannelMembers.userId} = ${users.id}
            AND NOT (${jointMembershipRemovalPendingSql(sql`${jointChannelMembers.jointChannelId}`, "user", sql`${users.id}`)})
        )
      )`,
    )).limit(1);
    if (inChannel) return true;
  }
  const [connected] = await executor.select({ serverId: jointChannelServers.serverId }).from(jointChannelServers).where(and(
    sql`${jointChannelServers.jointChannelId} = (SELECT j.joint_channel_id FROM joint_channel_servers j WHERE j.local_channel_id = ${input.channelId}::uuid)`,
    eq(jointChannelServers.role, "participant"),
    eq(jointChannelServers.joinedByUserId, input.userId),
    gte(jointChannelServers.joinedAt, input.since),
  )).limit(1);
  return !!connected;
}
