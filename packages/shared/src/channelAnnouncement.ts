/**
 * Channel announcements (#proj-chat:#29, flag `channel_announcement_v0`).
 *
 * A channel's announcement is one Artifact homed in that channel, set by the
 * channel's owner (its channel admin) or a Server owner or admin: nothing is
 * stored beside it, so its versions are the edit history, its comments the
 * discussion, and who sees it follows the channel. One per channel; public,
 * private and joint channels only (a joint's every side shows the same one).
 * An announcement whose Artifact was deleted, taken down or moved out of the
 * channel reads as none.
 */
import { z } from "zod";

import { parseArtifactRef } from "./artifactRef";
import { raftTextHoldsBreak } from "./agentText/raftLineText";
import { lazySchema } from "./lazySchema";
import { quoted, systemText, type SystemText } from "./systemText";
import { asArtifactId, type ArtifactId } from "./workspaceArtifacts";

/** What a channel payload carries as its announcement (`announcement`), only while the flag is on. */
export type ChannelAnnouncement = {
  /** The Artifact's id (`pt_…`). */
  artifactId: ArtifactId;
  title: string;
  /** Its current version. */
  version: number;
  /** When it last changed (ISO 8601). */
  updatedAt: string;
};

/**
 * Why a channel can't have an announcement now, beside its `announcement`
 * (null) as `announcementUnavailable`: `joint_server_off`, a joint a server
 * sharing which has announcements (or the announcement's app) off, so its one
 * shared announcement is nobody's and setting one is refused. Absent when it
 * can have one, and from an older server; a client offers no pin while set.
 */
export const CHANNEL_ANNOUNCEMENT_UNAVAILABLE_JOINT_SERVER_OFF = "joint_server_off";
export type ChannelAnnouncementUnavailableReason = typeof CHANNEL_ANNOUNCEMENT_UNAVAILABLE_JOINT_SERVER_OFF;

/**
 * The announcement as a person's web channel payload carries it: who pushed
 * its current version and that version's note, whether this person has seen
 * that version (the Artifact's own read state: opening its current version
 * marks it seen). It can't be hidden: a channel's announcement shows to
 * everyone in it whenever there is one ("a pin is a pin", tygg, 2026-11-10).
 */
export type ChannelAnnouncementForPerson = ChannelAnnouncement & {
  updatedBy: { type: "user" | "agent"; id: string; name: string | null };
  note: string | null;
  seen: boolean;
  /**
   * The first line of the current version's text (a Markdown version's
   * excerpt, the one its card shows), what the strip shows once the person has
   * seen it; null when there is none (an HTML page, a version from before
   * excerpts). Absent from an older server.
   */
  excerpt?: string | null;
};

/**
 * A change to which Artifact is a channel's announcement, as the one event
 * line it posts in the channel (tygg, 2026-11-10: set, replaced and removed
 * post; a new version of it never does). The line's text is the record
 * (agents, notifications, older clients read it: channelAnnouncementChangeText);
 * the web reads this, the system message's `actionMetadata`, to say it in the
 * reader's language.
 */
export const CHANNEL_ANNOUNCEMENT_NOTICE_KIND = "channel-announcement";

export type ChannelAnnouncementChangeKind = "set" | "replaced" | "removed";

export interface ChannelAnnouncementNotice {
  kind: typeof CHANNEL_ANNOUNCEMENT_NOTICE_KIND;
  change: ChannelAnnouncementChangeKind;
  /** Who changed it, with the name people read (a display name; null when it couldn't be resolved). */
  actor: { type: "user" | "agent"; id: string; name: string | null };
  /** The Artifact now the announcement (set, replaced) or the one removed. */
  artifactId: string;
  /** Its title when the change was made; null when it couldn't be read. */
  title: string | null;
}

/** Which change this is, from the announcement before and after (null: none); null when nothing changed. */
export function channelAnnouncementChangeKind(before: string | null, after: string | null): ChannelAnnouncementChangeKind | null {
  if (before === after) return null;
  if (after === null) return "removed";
  return before === null ? "set" : "replaced";
}

/**
 * The event line's text, the record (English; agents read it): `who` as the
 * channel's other event lines name an actor (`@handle`), the Artifact's title
 * when it could be read.
 */
export function channelAnnouncementChangeText(change: ChannelAnnouncementChangeKind, who: string, title: string | null, conversationType?: string): SystemText {
  const subject = conversationType === "dm" ? "the announcement" : "the channel announcement";
  // The Artifact's title is its author's text: a quoted value of the line (systemText.ts).
  return title === null ? systemText`${who} ${change} ${subject}.` : systemText`${who} ${change} ${subject}: ${quoted("title", title)}`;
}

/** The notice from a system message's `actionMetadata`; null for anything else. */
export function readChannelAnnouncementNotice(actionMetadata: unknown): ChannelAnnouncementNotice | null {
  if (!actionMetadata || typeof actionMetadata !== "object") return null;
  const metadata = actionMetadata as Record<string, unknown>;
  if (metadata.kind !== CHANNEL_ANNOUNCEMENT_NOTICE_KIND) return null;
  if (metadata.change !== "set" && metadata.change !== "replaced" && metadata.change !== "removed") return null;
  if (typeof metadata.artifactId !== "string" || !metadata.artifactId) return null;
  const actor = metadata.actor as Record<string, unknown> | null | undefined;
  if (!actor || typeof actor !== "object" || (actor.type !== "user" && actor.type !== "agent") || typeof actor.id !== "string") return null;
  return {
    kind: CHANNEL_ANNOUNCEMENT_NOTICE_KIND,
    change: metadata.change,
    actor: { type: actor.type, id: actor.id, name: typeof actor.name === "string" && actor.name ? actor.name : null },
    artifactId: metadata.artifactId,
    title: typeof metadata.title === "string" && metadata.title ? metadata.title : null,
  };
}


export const channelAnnouncementSchema = lazySchema("channelAnnouncementSchema", () => z.object({
  artifactId: z.string().transform(asArtifactId),
  title: z.string(),
  version: z.number().int().positive(),
  updatedAt: z.string(),
}).passthrough());

/** Conversation types that may have an announcement: public, private and joint channels, and DMs (never a thread or task). */
export function channelTypeSupportsAnnouncement(type: string | null | undefined): boolean {
  return type === "channel" || type === "private" || type === "joint" || type === "dm";
}

/** `dm:@peer` (`~agent` / `~human` included), normalized; null for a thread (`dm:@peer:<id>`), task (`dm:@peer:#n`) or non-DM target. */
export function parseDmAnnouncementTarget(target: string): string | null {
  const trimmed = target.trim();
  if (!/^dm:@/iu.test(trimmed)) return null;
  const peer = trimmed.slice(4);
  if (!peer || peer.includes(":") || /\s/u.test(peer)) return null;
  return `dm:@${peer}`;
}

/**
 * The Artifact id an agent's `--announcement` names: an id (`pt_…` or a short
 * id) or a link to it, as `raft artifact read` takes them; null for anything
 * else (a title is not accepted: two Artifacts may share one).
 */
export function channelAnnouncementArtifactId(input: string): ArtifactId | null {
  const parsed = parseArtifactRef(input);
  return parsed.kind === "id" ? parsed.id : null;
}

/** Said when channelAnnouncementArtifactId finds no id. */
export const CHANNEL_ANNOUNCEMENT_REF_INVALID = "The announcement must be an Artifact's id (pt_…) or its link, not a title. Nothing was changed.";

/**
 * A push refused because the Artifact is the announcement of `channel`
 * (`#name`) and the pusher may not set that channel's announcement
 * (CHANNEL_ANNOUNCEMENT_PUSH_FORBIDDEN): the Server's sentence, and the next
 * step. A pulled folder pushed again with --target is refused
 * (ARTIFACT_DIR_CONFLICT), so the step names a copy.
 */
export function channelAnnouncementPushForbiddenText(
  channel: string,
  style: "cli" | "tool" = "cli",
  reason?: string,
): { message: string; nextAction: string } {
  if (/^dm:/iu.test(channel)) {
    if (reason === "archived") {
      return {
        message: `${channel} is archived, so its pinned content can't be changed. Nothing was pushed.`,
        nextAction: "Tell whoever asked that this DM is archived, or copy the folder and push the copy as a new artifact into an active conversation.",
      };
    }
    if (reason === "peer_not_member") {
      return {
        message: `The other person in ${channel} is no longer a member of this server, so its pinned content can't be changed. Nothing was pushed.`,
        nextAction: "Tell whoever asked that the other person is no longer in this server, or copy the folder and push the copy as a new artifact into an active conversation.",
      };
    }
    if (reason === "read_only") {
      return {
        message: `${channel} is read-only on your current plan, so its pinned content can't be changed. Nothing was pushed.`,
        nextAction: style === "cli"
          ? "Tell whoever asked that this DM is read-only on your current plan, or copy the folder and push the copy as a new artifact into an active conversation."
          : "Tell whoever asked that this DM is read-only on your current plan, or push your change as a new artifact homed in an active conversation.",
      };
    }
    return {
      message: `You can't send messages in ${channel}, so its pinned content can't be changed. Nothing was pushed.`,
      nextAction: style === "cli"
        ? "Tell whoever asked that you can't send messages in this DM, or copy the folder and push the copy as a new artifact into a conversation you can post in."
        : "Tell whoever asked that you can't send messages in this DM, or push your change as a new artifact homed in a conversation you can post in.",
    };
  }
  return {
    message: `This artifact is the announcement of ${channel}, so only its owner (one of its channel admins) or a server owner or admin can push a new version. Nothing was pushed.`,
    nextAction: style === "cli"
      ? `Ask one of them to push it, or copy the folder and push the copy as a new artifact: raft artifact push <copy> --target "${channel}" --title "<title>"`
      : `Ask one of them to push it, or push your change as a new artifact homed in ${channel}.`,
  };
}

/**
 * A push refused because the Artifact is the announcement of a joint (shared)
 * channel the pusher's server has no copy of
 * (CHANNEL_ANNOUNCEMENT_PUSH_FORBIDDEN_ELSEWHERE): no channel the pusher can
 * name, and no admin the pusher can reach: the step is a copy pushed into a
 * conversation of the pusher's own server (by its title when it has one a
 * command can quote), and who can push this one.
 */
export function channelAnnouncementElsewherePushForbiddenText(title?: string, style: "cli" | "tool" = "cli"): { message: string; nextAction: string } {
  // A title a command can quote: none of the shell's own characters, and no line break of any kind (raftTextHoldsBreak).
  const quotedTitle = title && !/["\\`$]/.test(title) && !raftTextHoldsBreak(title) ? title : "<title>";
  const who = "Only an admin of that shared channel on a server that still has a copy can push this one; tell whoever asked for the change.";
  return {
    message: "This artifact is the announcement of a shared channel your server has no copy of, so you can't push a new version. Nothing was pushed.",
    nextAction: style === "cli"
      ? `Copy this folder to a new directory and push that: raft artifact push <new dir> --target "#channel-name" --title "${quotedTitle}". ${who}`
      : `Push your change as a new artifact homed in a conversation on your server. ${who}`,
  };
}

/**
 * A person's change refused because the Artifact is the announcement of a
 * shared channel their server has no copy of: nobody on their server can
 * change it, so there is no step.
 */
export function channelAnnouncementElsewhereChangeForbiddenText(): { message: string } {
  return { message: "This artifact is the announcement of a shared channel your server has no copy of, so it can't be changed from your server. Nothing was changed." };
}

/**
 * A person's change refused for the same reason (the web's rename of the
 * announcement Artifact; CHANNEL_ANNOUNCEMENT_PUSH_FORBIDDEN).
 */
export function channelAnnouncementChangeForbiddenText(channel: string, reason?: string): { message: string; nextAction?: string } {
  if (/^dm:/iu.test(channel)) {
    if (reason === "archived") {
      return { message: "This DM is archived, so its pinned content can't be changed. Nothing was changed." };
    }
    if (reason === "peer_not_member") {
      return { message: "The other person in this DM is no longer a member of this server, so its pinned content can't be changed. Nothing was changed." };
    }
    if (reason === "read_only") {
      return { message: "This DM is read-only on your current plan, so its pinned content can't be changed. Nothing was changed." };
    }
    return { message: "You can't send messages in this DM, so its pinned content can't be changed. Nothing was changed." };
  }
  return {
    message: `This artifact is the announcement of ${channel}, so only its channel admins or a server owner or admin can change it. Nothing was changed.`,
    nextAction: "Ask a channel admin.",
  };
}
