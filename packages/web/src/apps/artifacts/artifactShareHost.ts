import { createElement } from "react";
import type { ComponentType, ReactElement, ReactNode } from "react";
import { GitBranch, Hash } from "lucide-react";
import type { LucideIcon, LucideProps } from "lucide-react";
import { DirectMessageIcon, PrivateIcon } from "@botiverse/ricons";
import type { ArtifactAgentFollower, ArtifactHome, ArtifactId, ArtifactMessageTask, ArtifactViewerData, ChannelId, ChannelLoungeAgent, MessageId } from "@botiverse/raft-shared";

/**
 * A conversation chosen in the Forward dialog to send an Artifact to (F21,
 * #proj-workspace:#99). Core's dialog picks them from its own stores; the app
 * never reads those itself (the module boundary).
 */
export interface ArtifactForwardTarget {
  /** Unique among the chosen. */
  key: string;
  /** What the dialog calls it: `#general`, `@artin`. */
  label: string;
  /** Null until known: a new DM, or a channel to join first, has none before the send. */
  conversationId: ChannelId | null;
  kind: "channel" | "private" | "dm";
}

/** What the viewer hands core's Forward dialog for one Artifact. */
export interface ArtifactForwardDialogProps {
  data: ArtifactViewerData;
  onClose: () => void;
  /** After a send that moved it first: where it lives now. */
  onShared: (home: ArtifactHome) => void;
  /** A refusal saying the shown home or who may move it is out of date: the viewer reads it again. */
  onStale: () => void;
}

/**
 * What the public page (PublicArtifactPage, a signed-in reader) hands core's
 * dialog for "Send to conversation" (#proj-workspace:#128): an ordinary
 * message whose text is the Artifact's link, which the app draws as its card.
 * Core picks the server and the conversations; the app draws the preview.
 */
export interface ArtifactLinkSendDialogProps {
  /** The Artifact's canonical link (artifactUrl): the message's text. */
  link: string;
  /** What is about to be sent, as the app draws it. Not a way in. */
  preview: ReactNode;
  onClose: () => void;
}

/** A conversation as the reader's own channel list (the sidebar's) names it: a DM by the other person's display name, with handle/lounge ref metadata for task refs. */
export interface ArtifactHostConversation {
  id: string;
  name: string;
  type: "channel" | "private" | "joint" | "dm";
  /** For a DM: the peer's handle (`peerName`), for `dm:@handle:#N` task refs. */
  dmPeerName?: string | null;
  /** An agent's Lounge: `name` is "{Name}'s Lounge" (its agent's), never its reserved slug. */
  lounge?: true;
  /** For an agent's Lounge: the agent's handle (`useLoungeRefName`), for `lounge:@agent:#N` task refs. */
  loungeAgentName?: string | null;
}

/** Where a message is: its conversation, its thread's root when a reply in one, or its task when in a task conversation. */
export interface ArtifactMessagePlace {
  conversationId: ChannelId;
  /** Set for a reply in a thread: its root message, in `conversationId`. */
  threadRootId: MessageId | null;
  /** Set for a message in a task conversation: the task in `conversationId`. */
  task?: ArtifactMessageTask | null;
}

export interface ArtifactOpenMessageOptions {
  replace?: boolean;
  onOpened?: () => void;
}

/**
 * The server's monthly upload quota as it bears on Save as Artifact, whose
 * copy counts against it as an upload does. Core owns the quota, the upgrade
 * dialog and the analytics; the app only asks (the module boundary).
 */
export interface ArtifactUploadLimitsHost {
  /**
   * Before a save of a file this big: true, having opened the upgrade dialog,
   * when the month's uploads are used up, so the save doesn't start.
   */
  openIfUsedUp: (sizeBytes: number) => boolean;
  /**
   * A save the server refused for the quota (FILE_UPLOAD_QUOTA_EXCEEDED, its
   * details' `quota`): true, having opened the upgrade dialog, when that is the
   * answer (a Free server); false leaves the failure line to say it.
   */
  quotaRefused: (quota: unknown, file: { name: string; sizeBytes: number }) => boolean;
}

/** Props for a following-agent row rendered by core's host (ChannelMemberRow + AgentActivityInfo, #proj-workspace:#515). */
export interface ArtifactAgentFollowerRowProps {
  agent: ArtifactAgentFollower;
  removing: boolean;
  onRemove: (agentId: string, agentLabel: string) => void;
  onOpenProfile?: () => void;
}

/** A person or an agent to open: an ArtifactActor's `type` and `id`. */
export interface ArtifactPerson {
  type: "user" | "agent";
  id: string;
}

/** What the host (core) does for "Send to conversation", the viewer's original message and the people it names. */
export interface ArtifactShareHost {
  /**
   * "Send to conversation": core's Forward dialog with this Artifact as what
   * is forwarded (the app's useArtifactForward), one dialog for messages and
   * Artifacts. Rendered while open.
   */
  ForwardDialog: ComponentType<ArtifactForwardDialogProps>;
  /**
   * "Send to conversation" on the public page: core's Forward dialog with the
   * link as what is sent, in a server of the reader's (they may be in
   * several). Rendered while open. Absent: the page doesn't offer it.
   */
  LinkSendDialog?: ComponentType<ArtifactLinkSendDialogProps>;
  /**
   * A hook: opens a message in its conversation (or its thread) and
   * highlights it, as a message link does: the toast's View, the viewer's
   * original message. `replace`: in place of the current history entry.
   * `onOpened`: once the navigation has happened (at once, or after the
   * unsaved channel-settings prompt lets it go; never if that keeps the page).
   * In an App that opens messages itself (`hostOpen=message`, embed.ts), the App is asked instead
   * (`#host=open&to=`, artifactPageOpening) and the page stays; `onOpened` runs once asked.
   */
  useOpenMessage: () => (at: ArtifactMessagePlace, messageId: MessageId, options?: ArtifactOpenMessageOptions) => void;
  /**
   * A hook: the conversation as the reader's own channel list has it, null
   * while it isn't there (not loaded yet, or not the reader's). Never a name
   * from anywhere else.
   */
  useConversation: (conversationId: ChannelId | null) => ArtifactHostConversation | null;
  /**
   * A hook: useConversation's rule for a list of conversations at once ("Linked from"'s discussions,
   * #proj-workspace:#336 step 2): a function naming each as the reader's own channel list has it, null
   * while it isn't there; a new one as the list changes. Absent: none is named (the rows stay hidden).
   */
  useConversationNames?: () => (conversationId: ChannelId) => ArtifactHostConversation | null;
  /**
   * A hook: opens a person's or an agent's profile the way a message's avatar
   * or a mention does (the profile panel beside what is open), or, where there
   * is no panel to open it in (the Artifact's own page), at the profile's
   * address. Null: people aren't opened here (their rows stay plain text).
   */
  useOpenPerson: () => ((person: ArtifactPerson) => void) | null;
  /**
   * A hook: "{Name}'s Lounge" when the conversation is an agent's Lounge (its
   * agent's current name, the bare "Lounge" while the agent isn't loaded),
   * else null. A Lounge's own name is a reserved slug the app never shows.
   * For a place that shows one conversation: it reads that one title (a
   * string), so nothing else re-renders it. `name`, the server's name for
   * it, makes a Lounge the host does not hold one too (its reserved slug);
   * `loungeAgent`, the server's word that it is a Lounge and whose, names it
   * ahead of what the host holds. Absent: no conversation is a Lounge.
   */
  useLoungeTitle?: (conversationId: string | null, name?: string | null, loungeAgent?: ChannelLoungeAgent | null) => string | null;
  /**
   * A hook: useLoungeTitle for a list's rows at once, a function naming each
   * (null: not a Lounge); a new one as the Lounges or their agents change.
   * Absent: none is a Lounge.
   */
  useLoungeTitles?: () => (conversationId: string, name?: string | null, loungeAgent?: ChannelLoungeAgent | null) => string | null;
  /** The Lounge's glyph (core's), drawn for a Lounge in place of a channel's #. Absent: the #. */
  LoungeIcon?: LucideIcon;
  /**
   * A conversation's own icon as the sidebar draws it (#proj-workspace:#375): a channel's ChannelIcon (always its own
   * kind, never the public-page globe) or a DM peer's avatar. Absent: the plain kind glyph.
   */
  ConversationIcon?: ComponentType<{
    conversationId: string | null;
    type: "channel" | "private" | "joint" | "dm";
    size?: "inline" | "item";
  }>;
  /** The conversation a message is in, for saving its attachment (the fake names the home from it). */
  conversationOf: (conversationId: string) => ArtifactHostConversation | null;
  /** The upload quota for Save as Artifact; absent: no limit is acted on here (the server still refuses). */
  uploadLimits?: ArtifactUploadLimitsHost;
  /**
   * Puts `text` in a dialog note's draft (`draftKey`) when it has none, just
   * before the dialog opens: Fork in Raft starts "Send to conversation"'s note
   * so (#proj-workspace:#140). The note box reads its draft once, as it
   * mounts, so the start must be there first; the reader may change it. Absent:
   * the note starts as its draft is.
   */
  startNote?: (draftKey: string, text: string) => void;
  /** Core's member-list row for an Artifact's following agent (ChannelMemberRow + AgentActivityInfo; #proj-workspace:#515). */
  AgentFollowerRow?: ComponentType<ArtifactAgentFollowerRowProps>;
}

/** The draft key of the note in the viewer's "Send to conversation" (core's Forward dialog with the Artifact). */
export function artifactShareNoteKey(id: ArtifactId): string {
  return `artifact-share-note:${id}`;
}

/** The draft key of the note in the public page's "Send to conversation" (the Artifact's link as what it sends). */
export function artifactLinkSendNoteKey(link: string): string {
  return `artifact-link-send-note:${link}`;
}

const NoForwardDialog = () => null;
const noOpen = () => () => {};
const noOpenPerson = () => null;

const emptyHost: ArtifactShareHost = { ForwardDialog: NoForwardDialog, useOpenMessage: noOpen, useOpenPerson: noOpenPerson, useConversation: () => null, conversationOf: () => null };

let host: ArtifactShareHost = emptyHost;

/**
 * Core registers its host once, at load, before anything renders (the
 * hooks must stay the same functions for the life of the app). Tests set
 * their own; null puts back the empty one.
 */
export function setArtifactShareHost(next: ArtifactShareHost | null): void {
  host = next ?? emptyHost;
}

export function artifactShareHost(): ArtifactShareHost {
  return host;
}

const noLoungeTitle = (_conversationId: string | null, _name?: string | null, _loungeAgent?: ChannelLoungeAgent | null): string | null => null;
const noLoungeTitles = () => noLoungeTitle;

/** The host's useLoungeTitle (a hook; the host is fixed for the app's life, so the same one each render). */
export function useHostLoungeTitle(conversationId: string | null, name?: string | null, loungeAgent?: ChannelLoungeAgent | null): string | null {
  return (host.useLoungeTitle ?? noLoungeTitle)(conversationId, name, loungeAgent);
}

/** The host's useLoungeTitles (a hook, as useHostLoungeTitle). */
export function useHostLoungeTitles(): (conversationId: string, name?: string | null, loungeAgent?: ChannelLoungeAgent | null) => string | null {
  return (host.useLoungeTitles ?? noLoungeTitles)();
}

/** The Lounge's glyph from the host, else a channel's #. */
export function HostLoungeIcon(props: LucideProps): ReactElement {
  return createElement(host.LoungeIcon ?? Hash, props);
}

/** A conversation's sidebar icon from the host, else its plain kind glyph. */
export function renderHostConversationIcon(props: {
  conversationId: string | null;
  type: "channel" | "private" | "joint" | "dm";
  size?: "inline" | "item";
}): ReactElement {
  if (host.ConversationIcon) return createElement(host.ConversationIcon, props);
  if (props.type === "private") return createElement(PrivateIcon, { "aria-hidden": true });
  if (props.type === "joint") return createElement(GitBranch, { "aria-hidden": true });
  if (props.type === "dm") return createElement(DirectMessageIcon, { "aria-hidden": true });
  return createElement(Hash, { "aria-hidden": true });
}
