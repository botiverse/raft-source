// An Artifact's original message from a link (`link`; README "Original
// message") and chat link-post auto-follow (#proj-workspace:#386): the
// registration's linkedInMessage (AppObjectKind), which core calls after a new
// ordinary message committed (services/firstPartyAppMessageLinks, never
// awaited by the send) with the ids its visible links name, as the message's
// cards read them (linkId: webCards.ts artifactIdOfLink).
//
// 1. Original message (`origin_via = 'link'`):
//    The message becomes the original message of each linked Artifact that has
//    none yet, only when all of these hold:
//    - the Artifact is live and lives in a conversation (home_kind
//      `conversation`, its channel not gone), of the server the message was
//      posted through;
//    - the message is in that conversation, at its top level or in one of its
//      threads (platform/messages messageSource, as the author's server has it:
//      a joint's by that server's projection, which names either that
//      projection, as a save homes it, or the joint's canonical channel, as a
//      push does: platform/conversations conversationHome), and the author can
//      read it now;
//    - the author can see the Artifact (canViewArtifacts);
//    - it isn't the Artifact app's own message (a share, webShare.ts, records its
//      message as `share` itself).
//    One conditional UPDATE (`WHERE origin_via IS NULL AND origin_message_id IS
//    NULL`, the home rechecked), so of two messages racing the first to commit
//    its update wins and the other changes nothing; once set it never moves.
//
// 2. Auto-follow for people directly involved in the message (#386):
//    For every live linked Artifact the message's author can see where the
//    person takes part in the Artifact (its own server or through a joint,
//    never as an outsider of another server's public Artifact) and can see it
//    now, the message's human sender, @-mentioned humans, DM human peers,
//    thread root human author, and task human creator / source message human
//    author (platform/messages messageInvolvedHumans) auto-follow it via
//    `autoSubscribe(..., "followed")` (`ON CONFLICT DO NOTHING`, so an earlier
//    explicit unfollow sticks; messages posted by `POST /:id/share` are
//    ordinary chat messages and auto-follow the same way). When newly
//    subscribed, their read position advances to `item.lastPosition` (as
//    explicit `follow()` does) so an old Artifact's prior history does not
//    turn unread.
//
// Best effort: core logs a throw.
import { and, eq, inArray, isNotNull, isNull } from "drizzle-orm";
import type { AppLinkingMessage } from "../../platform/apps";
import { conversationHome } from "../../platform/conversations";
import { getDb } from "../../platform/db";
import { messageInvolvedHumans, messageSource } from "../../platform/messages";
import type { ServerViewActor } from "../../platform/visibility";
import { advanceReadPosition, artifactsEnabled, takesPartIn } from "./apiCommon";
import { ARTIFACTS_APP_ID } from "./kinds";
import { autoSubscribe } from "./notices";
import { artifactItems } from "./schema";
import { actorsWhoCanViewArtifact, canViewArtifacts } from "./visibility";

/** linkedInMessage: record `link` origin for homeless conversation items, and auto-follow involved humans. */
export async function recordLinkOrigins(message: AppLinkingMessage, ids: readonly string[]): Promise<void> {
  const uniqueIds = [...new Set(ids)];
  if (uniqueIds.length === 0 || !(await artifactsEnabled(message.serverId))) return;
  const db = getDb();
  const liveItems = await db.select().from(artifactItems)
    .where(and(inArray(artifactItems.id, uniqueIds), isNull(artifactItems.deletedAt), isNull(artifactItems.revokedAt)));
  if (liveItems.length === 0) return;

  const author: ServerViewActor = { type: message.author.type, id: message.author.id, serverId: message.serverId };
  const authorSees = await canViewArtifacts(author, liveItems);
  const visibleItems = liveItems.filter((_item, index) => authorSees[index]);
  if (visibleItems.length === 0) return;

  if (message.postedByApp !== ARTIFACTS_APP_ID) {
    const candidates = visibleItems.filter((item) =>
      item.serverId === message.serverId
      && item.homeKind === "conversation"
      && item.homeChannelId !== null
      && item.originVia === null
      && item.originMessageId === null,
    );
    if (candidates.length > 0) {
      const source = await messageSource(author, message.id);
      if (source) {
        // The conversation as the author's server has it, and the home an object put there names (a joint's canonical channel).
        const homes = new Set([source.conversationId]);
        if (candidates.some((item) => item.homeChannelId !== source.conversationId)) {
          const home = await conversationHome(message.serverId, source.conversationId);
          if (home !== null) homes.add(home);
        }
        const linked = candidates.filter((item) => item.homeChannelId !== null && homes.has(item.homeChannelId)).map((item) => item.id);
        if (linked.length > 0) {
          const homeless = and(isNull(artifactItems.originVia), isNull(artifactItems.originMessageId));
          const inConversation = and(eq(artifactItems.homeKind, "conversation"), isNotNull(artifactItems.homeChannelId), isNull(artifactItems.deletedAt), isNull(artifactItems.revokedAt));
          await db.update(artifactItems).set({ originMessageId: message.id, originVia: "link" })
            .where(and(inArray(artifactItems.id, linked), inArray(artifactItems.homeChannelId, [...homes]), homeless, inConversation));
        }
      }
    }
  }

  const humanIds = await messageInvolvedHumans(author, message.id);
  if (humanIds.length === 0) return;
  const viewers: ServerViewActor[] = humanIds.map((userId) => ({ type: "user", id: userId, serverId: message.serverId }));
  for (const item of visibleItems) {
    const canSee = await actorsWhoCanViewArtifact(viewers, item);
    for (let index = 0; index < viewers.length; index += 1) {
      if (!canSee[index]) continue;
      const viewer = viewers[index]!;
      if (!(await takesPartIn(viewer, item))) continue;
      const actor = { type: "user" as const, id: viewer.id };
      const newlySubscribed = await autoSubscribe(db, item.id, actor, "followed");
      if (newlySubscribed && item.lastPosition > 0) {
        await advanceReadPosition(actor, item.id, item.lastPosition, db);
      }
    }
  }
}
