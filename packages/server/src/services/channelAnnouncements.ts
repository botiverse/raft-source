/**
 * Channel announcements (#proj-chat:#29). On wherever the announcement's app
 * is (Artifacts: workspace_artifacts_v0, which the deployment answers); the
 * rollout flag channel_announcement_v0 is retired (the deployment answers it
 * the same way for old App builds, apps/artifacts/deployment.ts).
 *
 * A channel's announcement is one object homed in that channel, of the one
 * registered kind that declares `channelAnnouncement` (an Artifact): its id
 * is `channels.announcement_artifact_id`, the same on every projection of a
 * joint. Nothing else is stored: its versions are the edit history, its
 * comments the discussion, and who sees it is the home's rule.
 *
 * - A joint has an announcement only while every server sharing it has the
 *   announcement's app on (`jointsWithoutAnnouncements`): the
 *   id is one value on every side's copy, so it is every side's or nobody's.
 *   With one side off it reads as none everywhere, binds no push, tells no
 *   agent, and can't be set.
 * - Read (`resolveChannelAnnouncements`): only while the app is on for the
 *   reader's server; an id stands only while the reader can see the object
 *   (core's object visibility, both servers' app flag included) and it is
 *   still homed in that channel (for a joint, the joint's canonical channel
 *   or a projection of it). Anything else (deleted, taken down, moved out)
 *   reads as none, so a stale id never shows.
 * - Write (`channelAnnouncementChange`): the channel's owner (its channel
 *   admin) or a server owner or admin: editChannelMetadata, the capability
 *   PATCH /channels/:id and `raft channel update` check for the name. The
 *   object must be one the actor can see, homed in this channel.
 * - The object deleted or moved out: the app clears it in its own transaction
 *   (`clearChannelAnnouncementsOf`, through platform/channelAnnouncements).
 * - A new version: the app tells the channel's agents
 *   (`channelAnnouncementAudience`, the same entry point).
 */
import { and, eq, inArray, isNotNull, isNull } from "drizzle-orm";
import {
  CHANNEL_ANNOUNCEMENT_UNAVAILABLE_JOINT_SERVER_OFF,
  RAFT_HINTS,
  asArtifactId,
  asServerId,
  channelTypeSupportsAnnouncement,
  type ChannelAnnouncement,
  type ChannelAnnouncementForPerson,
  type ChannelAnnouncementUnavailableReason,
  type ServerId,
  raftHoldsLineBreak,
  raftOneLineValue,
} from "@botiverse/raft-shared";
import { getDb, type DatabaseExecutor } from "../db/index";
import { channelAgents, channelHumans, channels } from "../db/schema";
import { actorKey, actorNames } from "../platform/actors";
import { appEnabledOnLiveServers } from "../platform/flags";
import { channelAnnouncementObjectKind } from "../apps/firstPartyApps";
import { sentenceQuoting, type RefusalInput, type RefusalStatus } from "../lib/refusal";
import { actorHasChannelCapability } from "../lib/channelActorPermissions";
import {
  canAgentPostToChannel,
  canUserPostToChannel,
  isAgentMigrationReceiptChannel,
  resolveAgentFacingDmRefs,
} from "./channelService";
import { assertDmHumanPeersAreMembers, DmPeerNotMemberError } from "./dmSendPolicy";
import { evaluateFeatureFlags } from "./featureFlagService";
import { visibleObjectsOf } from "./objectSummaries";
import { isChannelReadOnlyByBillingFeature, isChannelReadOnlyByQuota } from "./planService";
import { jointHomeProjections, jointHomeRecords, type ServerViewActor } from "./visibilityService";

/**
 * Whether channel announcements are on for this server: the announcement's
 * app (Artifacts) is; an evaluation failure, or no such app, reads as off.
 */
export async function channelAnnouncementsEnabled(serverId: string, executor?: DatabaseExecutor): Promise<boolean> {
  return (await channelAnnouncementsEnabledOn([serverId], executor)).has(serverId);
}

/** channelAnnouncementsEnabled for many servers in one batched evaluation: the ones it is on for. */
async function channelAnnouncementsEnabledOn(serverIds: readonly string[], executor?: DatabaseExecutor): Promise<Set<string>> {
  const appFlag = channelAnnouncementObjectKind()?.app.flag;
  if (!appFlag || serverIds.length === 0) return new Set();
  const answers = await evaluateFeatureFlags(serverIds.map((serverId) => ({ key: appFlag, serverId })), executor).catch(() => []);
  return new Set(serverIds.filter((_, index) => answers[index]?.enabled === true));
}

/** Each of these channel ids' joint canonical channel when it is a joint projection, else itself. One query. */
async function canonicalOf(ids: readonly string[], executor: DatabaseExecutor = getDb()): Promise<(id: string) => string> {
  const distinct = [...new Set(ids)];
  const records = distinct.length === 0 ? [] : await jointHomeRecords("any", { localChannelIds: distinct, executor });
  const canonical = new Map(records.map((record) => [record.localChannelId, record.canonicalChannelId]));
  return (id) => canonical.get(id) ?? id;
}

/**
 * The joints among `jointChannelIds` (a projection of one, or its canonical
 * channel) that have no announcement now: a server sharing the joint has
 * the announcement's app off (or is gone). A joint's
 * announcement is one id on every side's copy. A side with it off could
 * neither see nor remove it, yet its members were refused their own pushes
 * to the Artifact, and read its title in the channel's event line (security
 * review v1.21.63, L1 and L2); so it is every sharing server's or nobody's.
 * An evaluation failure reads as off. A joint with no active projection is
 * not in the answer: only its own server's app flag applies, as for any channel.
 * Two queries and one batched evaluation; none for no ids.
 */
async function jointsWithoutAnnouncements(jointChannelIds: readonly string[], executor: DatabaseExecutor = getDb()): Promise<Set<string>> {
  const ids = [...new Set(jointChannelIds)];
  if (ids.length === 0) return new Set();
  const canonical = await canonicalOf(ids, executor);
  const projections = await jointHomeProjections("any", { canonicalChannelIds: [...new Set(ids.map(canonical))], executor });
  const sharing = new Map<string, Set<ServerId>>();
  for (const projection of projections) {
    const servers = sharing.get(projection.canonicalChannelId) ?? new Set<ServerId>();
    servers.add(projection.serverId);
    sharing.set(projection.canonicalChannelId, servers);
  }
  const servers = [...new Set(projections.map((projection) => projection.serverId))];
  const appFlag = channelAnnouncementObjectKind()?.app.flag;
  const on = new Set<ServerId>();
  try {
    const app = appFlag ? await appEnabledOnLiveServers(servers, appFlag, { executor }) : servers.map(() => false);
    servers.forEach((serverId, index) => {
      if (app[index]) on.add(serverId);
    });
  } catch {
    // Off for every server.
  }
  return new Set(ids.filter((id) => [...(sharing.get(canonical(id)) ?? [])].some((serverId) => !on.has(serverId))));
}

/**
 * The channel's `type` when this channel has announcements now (on for its
 * server and, for a joint, for every server sharing it), else null.
 */
export async function channelAnnouncementTypeInForce(channelId: string, executor: DatabaseExecutor = getDb()): Promise<string | null> {
  const [channel] = await executor.select({ serverId: channels.serverId, type: channels.type }).from(channels).where(eq(channels.id, channelId)).limit(1);
  if (!channel || !channelTypeSupportsAnnouncement(channel.type) || !await channelAnnouncementsEnabled(channel.serverId, executor)) return null;
  if (channel.type === "joint" && (await jointsWithoutAnnouncements([channelId], executor)).has(channelId)) return null;
  return channel.type;
}

/**
 * Whether this channel has announcements now: on for its server
 * and, for a joint, for every server sharing it (jointsWithoutAnnouncements).
 * False for a channel that does not exist.
 */
export async function channelAnnouncementsInForce(channelId: string, executor: DatabaseExecutor = getDb()): Promise<boolean> {
  return (await channelAnnouncementTypeInForce(channelId, executor)) !== null;
}

/**
 * Why `actor` cannot send a message in DM `row` right now, by the DM send
 * rules (canUserPostToChannel / canAgentPostToChannel, archive, plan read-only,
 * and assertDmHumanPeersAreMembers on `executor`); null when `actor` may send.
 */
async function dmSendRefusalReason(
  row: { id: string; serverId: string; archivedAt: Date | null },
  actor: { type: "user" | "agent"; id: string; serverId: string },
  executor: DatabaseExecutor = getDb(),
): Promise<"archived" | "peer_not_member" | "read_only" | "post_forbidden" | null> {
  if (row.serverId !== actor.serverId) return "post_forbidden";
  if (row.archivedAt !== null) return "archived";
  if (actor.type === "user") {
    if (!await canUserPostToChannel(row.id, actor.id)) return "post_forbidden";
  } else {
    if (await isAgentMigrationReceiptChannel(row.id) || !await canAgentPostToChannel(row.id, actor.id)) return "post_forbidden";
  }
  const serverId = asServerId(row.serverId);
  if (await isChannelReadOnlyByBillingFeature(row.id, serverId) || await isChannelReadOnlyByQuota(row.id, serverId)) {
    return "read_only";
  }
  try {
    await assertDmHumanPeersAreMembers(executor, row.id, actor.type, actor.id);
  } catch (err) {
    if (err instanceof DmPeerNotMemberError) return "peer_not_member";
    throw err;
  }
  return null;
}

/**
 * The channels' announcements as a viewer sees them (null for none), and the
 * joints among them that can't have one now (jointsWithoutAnnouncements).
 */
export interface ResolvedChannelAnnouncements {
  announcements: ReadonlyMap<string, ChannelAnnouncement | null>;
  unavailable: ReadonlyMap<string, ChannelAnnouncementUnavailableReason>;
}

/** What a channel payload carries about its announcement (withChannelAnnouncement). */
type ChannelAnnouncementFields = {
  announcement?: ChannelAnnouncement | null;
  announcementUnavailable?: ChannelAnnouncementUnavailableReason;
};

/** A channel row as the announcement reads it. */
export interface ChannelAnnouncementRow {
  id: string;
  type: string;
  announcementArtifactId: string | null;
}

/**
 * The announcement of each of these channels as `viewer` sees it, null for
 * none; channels that can't have one (a DM, a thread) are absent. Null (not
 * a map) while announcements are off for the viewer's server: callers then add no
 * `announcement` field at all. A person gets ChannelAnnouncementForPerson
 * (who made the current version and its note, whether they have seen it, and
 * the first line of its text); an agent the plain one. With
 * `withUnavailable` (the web's reads), `unavailable` names the joints that
 * can't have one now because a server sharing them has announcements off
 * (their announcement reads as null), so the web offers no pin; that checks
 * every joint row, not only those with a stored id. Without it `unavailable`
 * is empty and costs nothing (the agent inventory). A constant number of
 * queries however many channels.
 */
export async function resolveChannelAnnouncements(
  viewer: ServerViewActor,
  rows: readonly ChannelAnnouncementRow[],
  options: { withUnavailable?: boolean } = {},
): Promise<ResolvedChannelAnnouncements | null> {
  if (!await channelAnnouncementsEnabled(viewer.serverId)) return null;
  const result = new Map<string, ChannelAnnouncement | null>();
  const unavailable = new Map<string, ChannelAnnouncementUnavailableReason>();
  const resolved: ResolvedChannelAnnouncements = { announcements: result, unavailable };
  const candidates: Array<ChannelAnnouncementRow & { announcementArtifactId: string }> = [];
  for (const row of rows) {
    if (!channelTypeSupportsAnnouncement(row.type)) continue;
    result.set(row.id, null);
    if (row.announcementArtifactId) candidates.push(row as ChannelAnnouncementRow & { announcementArtifactId: string });
  }
  // A joint another side of which has announcements off has none here either, and can't be given one.
  const jointsToCheck = (options.withUnavailable ? rows : candidates).filter((row) => row.type === "joint");
  const withoutOne = await jointsWithoutAnnouncements(jointsToCheck.map((row) => row.id));
  if (options.withUnavailable) for (const id of withoutOne) unavailable.set(id, CHANNEL_ANNOUNCEMENT_UNAVAILABLE_JOINT_SERVER_OFF);
  if (withoutOne.size > 0) candidates.splice(0, candidates.length, ...candidates.filter((row) => !withoutOne.has(row.id)));
  const registered = channelAnnouncementObjectKind();
  if (candidates.length === 0 || !registered) return resolved;
  const ids = [...new Set(candidates.map((row) => row.announcementArtifactId))];
  const [homes, visible] = await Promise.all([registered.objectKind.homes(ids), visibleObjectsOf(viewer, registered, ids)]);
  const canonical = await canonicalOf([
    ...candidates.filter((row) => row.type === "joint").map((row) => row.id),
    ...[...homes.values()].flatMap((home) => (home.homeChannelId ? [home.homeChannelId] : [])),
  ]);
  const homedHere = candidates.filter((row) => {
    const home = homes.get(row.announcementArtifactId);
    return visible.has(row.announcementArtifactId)
      && home?.homeKind === "conversation"
      && home.homeChannelId !== null
      && canonical(home.homeChannelId) === canonical(row.id);
  });
  if (homedHere.length === 0) return resolved;
  const person = viewer.type === "user" ? { type: "user" as const, id: viewer.id } : undefined;
  const headlines = await registered.objectKind.channelAnnouncement.headlines([...new Set(homedHere.map((row) => row.announcementArtifactId))], person);
  const names = person ? await actorNames([...headlines.values()].map((headline) => headline.updatedBy)) : new Map<string, string>();
  for (const row of homedHere) {
    const headline = headlines.get(row.announcementArtifactId);
    if (!headline) continue;
    const base: ChannelAnnouncement = {
      artifactId: asArtifactId(row.announcementArtifactId),
      title: headline.title,
      version: headline.version,
      updatedAt: headline.updatedAt.toISOString(),
    };
    if (!person) {
      result.set(row.id, base);
      continue;
    }
    const forPerson: ChannelAnnouncementForPerson = {
      ...base,
      updatedBy: { ...headline.updatedBy, name: names.get(actorKey(headline.updatedBy)) ?? null },
      note: headline.note,
      seen: headline.seen === true,
      // What the strip shows once the person has seen this version (a Markdown version's excerpt, its first line).
      excerpt: headline.excerpt,
    };
    result.set(row.id, forPerson);
  }
  return resolved;
}

/**
 * resolveChannelAnnouncements for channels whose rows the caller holds
 * without the stored id (the agent directory): reads it, in one query, only
 * while announcements are on.
 */
export async function resolveChannelAnnouncementsOf(
  viewer: ServerViewActor,
  rows: ReadonlyArray<{ id: string; type: string }>,
): Promise<ResolvedChannelAnnouncements | null> {
  if (!await channelAnnouncementsEnabled(viewer.serverId)) return null;
  const supported = rows.filter((row) => channelTypeSupportsAnnouncement(row.type));
  const stored = supported.length === 0 ? [] : await getDb().select({ id: channels.id, announcementArtifactId: channels.announcementArtifactId }).from(channels)
    .where(and(inArray(channels.id, supported.map((row) => row.id)), isNotNull(channels.announcementArtifactId)));
  const storedOf = new Map(stored.map((row) => [row.id, row.announcementArtifactId]));
  return resolveChannelAnnouncements(viewer, supported.map((row) => ({ id: row.id, type: row.type, announcementArtifactId: storedOf.get(row.id) ?? null })));
}

/**
 * The row as a payload: without the stored id, with `announcement` (as
 * `viewer` sees it) only while announcements are on and the channel can have one,
 * and `announcementUnavailable` beside it when it can't have one now.
 */
export function withChannelAnnouncement<T extends { id: string; announcementArtifactId?: string | null }>(
  row: T,
  resolved: ResolvedChannelAnnouncements | null,
): Omit<T, "announcementArtifactId"> & ChannelAnnouncementFields {
  const { announcementArtifactId: _stored, ...rest } = row;
  if (!resolved?.announcements.has(row.id)) return rest;
  const unavailable = resolved.unavailable.get(row.id);
  return {
    ...rest,
    announcement: resolved.announcements.get(row.id) ?? null,
    ...(unavailable ? { announcementUnavailable: unavailable } : {}),
  };
}

/**
 * One channel's payload with its announcement (withChannelAnnouncement);
 * `withUnavailable` for the web's reads (resolveChannelAnnouncements).
 */
export async function attachChannelAnnouncement<T extends { id: string; type: string; announcementArtifactId?: string | null }>(
  viewer: ServerViewActor,
  row: T,
  options: { withUnavailable?: boolean } = {},
): Promise<Omit<T, "announcementArtifactId"> & ChannelAnnouncementFields> {
  const announcements = await resolveChannelAnnouncements(viewer, [{ id: row.id, type: row.type, announcementArtifactId: row.announcementArtifactId ?? null }], options);
  return withChannelAnnouncement(row, announcements);
}

export type ChannelAnnouncementChange =
  | { ok: true; artifactId: string | null }
  | { ok: false; status: RefusalStatus; refusal: RefusalInput };

const refused = (status: RefusalStatus, refusal: RefusalInput): ChannelAnnouncementChange => ({ ok: false, status, refusal });

/** The channel or DM a refusal is about, as the request named it or by the channel's stored name. */
export function channelAnnouncementTargetWords(target: string | undefined, isDm: boolean, channelName: string): string {
  return target ?? (isDm ? "this DM" : `#${channelName}`);
}

/**
 * The next steps of the announcement refusals, for the target
 * channelAnnouncementTargetWords gives. A next step is sent as composed, so
 * the shared rule for a target holds here (packages/cli/AGENTS.md, "A target
 * with a line break is `?`"): the sentence names it `?` (raftOneLineValue),
 * and the commands that would be built from it are left out.
 */
export const CHANNEL_ANNOUNCEMENT_NEXT_STEPS = {
  postInstead: (target: string): string => `Post the standing rules or links as a message in ${raftOneLineValue(target)} instead.`,
  askOrPost: (target: string): string => `Ask one of them to set it, or post what you wanted to announce as a message in ${raftOneLineValue(target)}.`,
  pickInDm: (target: string): string => raftHoldsLineBreak(target)
    ? "Pick one in ?, or push it there."
    : `Pick one in ${target} (raft artifact list --target "${target}"), or push it there: raft artifact push <dir> --target "${target}" --title "<title>" --announcement`,
  pickInChannel: (target: string): string => raftHoldsLineBreak(target)
    ? "Pick one homed in ?, or push a new one there."
    : `Pick one homed in ${target} (raft artifact list --target "${target}"), or push a new one there with raft artifact push <dir> --target "${target}" --title "<title>" --announcement.`,
  pushToDm: (target: string): string => raftHoldsLineBreak(target)
    ? "Push it to this DM so both of you can open it."
    : `Push it to this DM so both of you can open it: raft artifact push <dir> --target "${target}" --title "<title>" --announcement`,
} as const;

/**
 * Whether `actor` may set (`raw` an object id) or remove (`raw` null) this
 * channel's announcement, and the id to store. In order: the value, the
 * channel's type (no DM or thread), announcements on for the actor's server, the
 * permission (`canEditChannelMetadata`, the caller's editChannelMetadata
 * check), then for a set: on a joint, on for every server sharing it,
 * and the object, which the actor must see, homed in this channel. Each
 * refusal says why and what to do instead.
 */
export async function channelAnnouncementChange(input: {
  actor: ServerViewActor;
  channel: { id: string; name: string; type: string; serverId?: string };
  /** Conversation target as the caller addresses it (`dm:@peer` for an agent's DM); omitted on web human routes. */
  target?: string;
  raw: unknown;
  canEditChannelMetadata: boolean;
}): Promise<ChannelAnnouncementChange> {
  const { actor, channel, raw } = input;
  const isDm = channel.type === "dm";
  const named = channelAnnouncementTargetWords(input.target, isDm, channel.name);
  // In a sentence, and in a hint built from it: `?` when it holds a line break.
  const target = raftOneLineValue(named);
  if (raw !== null && (typeof raw !== "string" || raw.trim() === "")) {
    return refused(400, { code: "channel_announcement_invalid", error: "The announcement must be an Artifact's id, or null to remove it." });
  }
  if (!channelTypeSupportsAnnouncement(channel.type)) {
    return refused(400, {
      code: "channel_announcement_unsupported_channel",
      error: "Only a channel or a DM has an announcement; a thread or a task has none.",
      suggestedNextAction: "Post it as a message in that conversation instead, or set it as the announcement of the channel or DM it belongs to.",
    });
  }
  if (!await channelAnnouncementsEnabled(actor.serverId)) {
    return refused(403, {
      code: "channel_announcement_disabled",
      error: "Channel announcements are not turned on for this server, so nothing was changed.",
      suggestedNextAction: CHANNEL_ANNOUNCEMENT_NEXT_STEPS.postInstead(named),
    });
  }
  // On a DM, the route's own read/404 and message-send gates already ran before reaching here.
  if (!isDm && !input.canEditChannelMetadata) {
    return refused(403, {
      code: "channel_announcement_forbidden",
      error: `Only a channel admin of ${target} or a server owner or admin can set or remove its announcement.`,
      suggestedNextAction: CHANNEL_ANNOUNCEMENT_NEXT_STEPS.askOrPost(named),
    });
  }
  // Removing stays possible: it only ever takes away what the other side can't see.
  if (raw === null) return { ok: true, artifactId: null };
  if (channel.type === "joint" && (await jointsWithoutAnnouncements([channel.id])).has(channel.id)) {
    return refused(403, {
      code: "channel_announcement_disabled",
      error: `Channel announcements are not turned on for every server that shares ${target}, so nothing was changed.`,
      suggestedNextAction: CHANNEL_ANNOUNCEMENT_NEXT_STEPS.postInstead(named),
    });
  }
  const id = (raw as string).trim();
  const registered = channelAnnouncementObjectKind();
  const [homes, visible] = registered
    ? await Promise.all([registered.objectKind.homes([id]), visibleObjectsOf(actor, registered, [id])])
    : [new Map(), new Set<string>()];
  const home = homes.get(id);
  if (!home || !visible.has(id)) {
    return refused(404, {
      code: "channel_announcement_artifact_not_found",
      error: sentenceQuoting(
        [target],
        `No Artifact you can see has that id, so ${target}'s announcement was not changed.`,
        "No Artifact you can see has that id, so the announcement was not changed.",
      ),
      ...((isDm && !input.target) || raftHoldsLineBreak(named) ? {} : { next: RAFT_HINTS.artifactList({ target }) }),
    });
  }
  const canonical = await canonicalOf(home.homeChannelId ? [channel.id, home.homeChannelId] : [channel.id]);
  if (home.homeKind !== "conversation" || home.homeChannelId === null || canonical(home.homeChannelId) !== canonical(channel.id)) {
    return refused(400, isDm ? {
      code: "channel_announcement_not_in_channel",
      error: sentenceQuoting(
        [target],
        `That Artifact is not homed in ${target}: a DM's pinned content must be an Artifact pushed to that DM.`,
        "That Artifact is not homed in this DM: a DM's pinned content must be an Artifact pushed to that DM.",
      ),
      ...(input.target ? {
        suggestedNextAction: CHANNEL_ANNOUNCEMENT_NEXT_STEPS.pickInDm(named),
      } : {}),
    } : {
      code: "channel_announcement_not_in_channel",
      error: `That Artifact is not homed in ${target}: a channel's announcement must be an Artifact that lives in that channel, so its readers are the channel's.`,
      suggestedNextAction: CHANNEL_ANNOUNCEMENT_NEXT_STEPS.pickInChannel(named),
    });
  }
  // Pinning gives no access: on a DM, every participant of the DM must already be able to open the Artifact.
  // Checked only after confirming the Artifact is homed in this DM, so external Artifacts never reveal peer visibility.
  if (isDm && registered) {
    const db = getDb();
    const [dmHumans, dmAgents] = await Promise.all([
      db.select({ userId: channelHumans.userId }).from(channelHumans).where(eq(channelHumans.channelId, channel.id)),
      db.select({ agentId: channelAgents.agentId }).from(channelAgents).where(eq(channelAgents.channelId, channel.id)),
    ]);
    const serverId = asServerId(channel.serverId ?? actor.serverId);
    const peers: ServerViewActor[] = [
      ...dmHumans
        .filter((human) => !(actor.type === "user" && human.userId === actor.id))
        .map((human) => ({ type: "user" as const, id: human.userId, serverId })),
      ...dmAgents
        .filter((agent) => !(actor.type === "agent" && agent.agentId === actor.id))
        .map((agent) => ({ type: "agent" as const, id: agent.agentId, serverId })),
    ];
    for (const peer of peers) {
      if (!(await visibleObjectsOf(peer, registered, [id])).has(id)) {
        return refused(403, {
          code: "channel_announcement_peer_cannot_open",
          error: input.target
            ? sentenceQuoting(
              [target],
              `The other participant in ${target} can't open that Artifact, so ${target}'s pinned content was not changed.`,
              "The other participant in this DM can't open that Artifact, so nothing was changed.",
            )
            : "The other participant in this DM can't open that Artifact, so nothing was changed.",
          ...(input.target ? {
            suggestedNextAction: CHANNEL_ANNOUNCEMENT_NEXT_STEPS.pushToDm(named),
          } : {}),
        });
      }
    }
  }
  return { ok: true, artifactId: id };
}

/**
 * The channel ids an object homed in `homeChannelId` may be the announcement
 * of: the home itself and, for a joint, its canonical channel and every
 * active projection. Two queries.
 */
async function channelAnnouncementChannelIdsOf(homeChannelId: string, executor: DatabaseExecutor): Promise<string[]> {
  const canonical = (await canonicalOf([homeChannelId], executor))(homeChannelId);
  const projections = await jointHomeProjections("any", { canonicalChannelIds: [canonical], executor });
  return [...new Set([homeChannelId, canonical, ...projections.map((projection) => projection.localChannelId)])];
}

/**
 * The agents to tell that this object, homed in `homeChannelId`, got a new
 * version, because it is the announcement of a live channel of theirs whose
 * server has announcements on: each agent member once, with that channel as it
 * names it (`#name`). Empty when it is no channel's announcement. Who may
 * see the object is the caller's check.
 */
export async function channelAnnouncementAudience(
  objectId: string,
  homeChannelId: string | null,
  executor: DatabaseExecutor = getDb(),
): Promise<Array<{ agentId: string; channel: string }>> {
  if (homeChannelId === null) return [];
  const ids = await channelAnnouncementChannelIdsOf(homeChannelId, executor);
  const rows = await executor.select({ id: channels.id, serverId: channels.serverId, name: channels.name, type: channels.type }).from(channels).where(and(
    inArray(channels.id, ids),
    eq(channels.announcementArtifactId, objectId),
    isNull(channels.deletedAt),
    isNull(channels.archivedAt),
  ));
  const supported = rows.filter((row) => channelTypeSupportsAnnouncement(row.type));
  if (supported.length === 0) return [];
  const servers = [...new Set(supported.map((row) => row.serverId))];
  const on = await channelAnnouncementsEnabledOn(servers, executor);
  const withoutOne = await jointsWithoutAnnouncements(supported.filter((row) => row.type === "joint").map((row) => row.id), executor);
  const live = supported.filter((row) => on.has(row.serverId) && !withoutOne.has(row.id));
  if (live.length === 0) return [];
  const byId = new Map(live.map((row) => [row.id, row]));
  const members = await executor.select({ agentId: channelAgents.agentId, channelId: channelAgents.channelId }).from(channelAgents)
    .where(inArray(channelAgents.channelId, live.map((row) => row.id)));
  const audience = new Map<string, string>();
  for (const member of members) {
    if (audience.has(member.agentId)) continue;
    const row = byId.get(member.channelId);
    if (!row) continue;
    if (row.type === "dm") {
      const dmRef = (await resolveAgentFacingDmRefs(row.serverId, member.agentId, [row.id])).get(row.id);
      if (dmRef) audience.set(member.agentId, dmRef);
      continue;
    }
    audience.set(member.agentId, `#${row.name}`);
  }
  return [...audience].map(([agentId, channel]) => ({ agentId, channel }));
}

/**
 * Why channelAnnouncementPushRefusal refuses: the channel (as `#name`) whose
 * announcement it is, or `elsewhere` when that is a joint the actor's server
 * has no copy of (no channel the actor could name, so none is named).
 */
export type ChannelAnnouncementPushRefusal =
  | { channel: string; reason?: "archived" | "peer_not_member" | "read_only" | "post_forbidden" }
  | { elsewhere: true };

/**
 * While an object is a channel's announcement, a new version of it needs the
 * same right as choosing it (Tenny, PR review): editChannelMetadata on that
 * channel (the actor's own server's copy for a joint), or on a DM the right to
 * send a message in that DM (covering archive, peer membership, and read-only
 * DM surfaces). Null when the push may go; else the channel (`#name` or
 * `dm:@peer`) that refuses it, or `elsewhere`. Once it stops being the
 * announcement, the app's own push rule alone applies again.
 */
export async function channelAnnouncementPushRefusal(
  objectId: string,
  homeChannelId: string | null,
  actor: { type: "user" | "agent"; id: string; serverId: string },
  executor: DatabaseExecutor = getDb(),
): Promise<ChannelAnnouncementPushRefusal | null> {
  if (homeChannelId === null) return null;
  const ids = await channelAnnouncementChannelIdsOf(homeChannelId, executor);
  const rows = (await executor.select({
    id: channels.id,
    serverId: channels.serverId,
    name: channels.name,
    type: channels.type,
    archivedAt: channels.archivedAt,
  }).from(channels).where(and(
    inArray(channels.id, ids),
    eq(channels.announcementArtifactId, objectId),
    isNull(channels.deletedAt),
  ))).filter((row) => channelTypeSupportsAnnouncement(row.type));
  if (rows.length === 0) return null;
  const servers = [...new Set(rows.map((row) => row.serverId))];
  const on = await channelAnnouncementsEnabledOn(servers, executor);
  // A joint with announcements off on one side has none, so it binds nobody's push.
  const withoutOne = await jointsWithoutAnnouncements(rows.filter((row) => row.type === "joint").map((row) => row.id), executor);
  const live = rows.filter((row) => on.has(row.serverId) && !withoutOne.has(row.id));
  if (live.length === 0) return null;
  // Rights are the actor's own server's: on another server's copy of a joint it has none. Named by its own
  // server's copy when it has one, else as `elsewhere`, naming no other server's (#460).
  const own = live.filter((row) => row.serverId === actor.serverId);
  if (own.length === 0) {
    const [ownCopy] = await executor.select({ name: channels.name, type: channels.type }).from(channels)
      .where(and(inArray(channels.id, ids), eq(channels.serverId, actor.serverId), isNull(channels.deletedAt))).limit(1);
    return ownCopy && ownCopy.type !== "dm" ? { channel: `#${ownCopy.name}` } : { elsewhere: true };
  }
  for (const row of own) {
    if (row.type === "dm") {
      const dmRefusal = await dmSendRefusalReason(row, actor, executor);
      if (dmRefusal !== null) {
        const dmRef = actor.type === "agent" ? (await resolveAgentFacingDmRefs(row.serverId, actor.id, [row.id])).get(row.id) : null;
        return {
          channel: dmRef ?? "dm:@peer",
          reason: dmRefusal,
        };
      }
      continue;
    }
    if (!await actorHasChannelCapability(row.serverId, row.id, actor.type, actor.id, "editChannelMetadata", executor)) return { channel: `#${row.name}` };
  }
  return null;
}

/**
 * The object, homed in `homeChannelId` until now, left that home (deleted,
 * moved out): no channel has it as its announcement any more. In the
 * caller's transaction; returns the channels cleared.
 */
export async function clearChannelAnnouncementsOf(
  objectId: string,
  homeChannelId: string | null,
  executor: DatabaseExecutor = getDb(),
): Promise<string[]> {
  if (homeChannelId === null) return [];
  const ids = await channelAnnouncementChannelIdsOf(homeChannelId, executor);
  const cleared = await executor.update(channels).set({ announcementArtifactId: null })
    .where(and(inArray(channels.id, ids), eq(channels.announcementArtifactId, objectId)))
    .returning({ id: channels.id });
  return cleared.map((row) => row.id);
}
