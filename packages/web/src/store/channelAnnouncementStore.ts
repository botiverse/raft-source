/**
 * Channel announcements (#proj-chat:#29; wherever Artifacts are on,
 * workspace_artifacts_v0, since an announcement is an Artifact): each
 * open channel's announcement as this person sees it
 * (ChannelAnnouncementForPerson: the Artifact, its version, who made it,
 * whether they have seen it and the first line of its text), for the strip under the channel header and the
 * Announcement row in channel details; and, beside it, why it can't have one now (`announcementUnavailable`:
 * a joint a sharing server has announcements off on), so details offers no pin the server would refuse.
 *
 * Its own slice, not the channel row: GET /channels (the list) doesn't carry
 * it and a list reload or a `channel:updated` row replaces the row, and a new
 * version changes the announcement without changing any channel row. Read
 * from GET /channels/:id/announcement; written back from the answer of
 * PATCH /channels/:id (set, replace, remove). useChannelAnnouncement says when
 * to read it again: on events only, never on a timer (a 60 s poll, a read on
 * every tab return and on every change of the channel row, which a busy
 * channel changes on each message, made it ~154k reads a day, 2026-11-22).
 */
import { useEffect } from "react";
import { create } from "zustand";
import {
  CHANNEL_ANNOUNCEMENT_UNAVAILABLE_JOINT_SERVER_OFF,
  WORKSPACE_ARTIFACTS_FEATURE_FLAG_KEY,
  channelTypeSupportsAnnouncement,
} from "@botiverse/raft-shared";
import type { ChannelAnnouncementForPerson, ChannelAnnouncementUnavailableReason } from "@botiverse/raft-shared";

import api from "../api/client";
import { subscribeObjectSummaryInvalidation } from "../objects/objectSummaryLoader";
import { useChannelStore } from "./channelStore";
import { isLoungeChannel } from "./channelDomain";
import { useServerStore } from "./serverStore";
import { registerServerReset } from "./serverResetRegistry";
import { useServerFeatureFlag } from "./serverFeatureFlags";
import { findStoredChannel } from "./storedChannel";
import type { Channel } from "./channelStore";

interface ChannelAnnouncementState {
  /** By channel id: the announcement, null for none; absent until read. */
  byChannel: Readonly<Record<string, ChannelAnnouncementForPerson | null>>;
  /** By channel id: why it can't have one now, from the same answer; absent when it can (or an older server). */
  unavailableByChannel: Readonly<Record<string, ChannelAnnouncementUnavailableReason>>;
  /** By channel id: the latest read failed before an answer was held (collapses any reserved skeleton row). */
  failedByChannel: Readonly<Record<string, true>>;
}

export const useChannelAnnouncementStore = create<ChannelAnnouncementState>(() => ({ byChannel: {}, unavailableByChannel: {}, failedByChannel: {} }));

/**
 * An answer's announcement fields as the server sent them (GET /channels/:id/announcement, or the PATCH
 * /channels/:id row): `announcementUnavailable` is the raw reason, narrowed by unavailableOf.
 */
type RawAnnouncementAnswer = { announcement?: ChannelAnnouncementForPerson | null; announcementUnavailable?: string };

/** The reason an answer gives, when it is one this client knows (anything else reads as none). */
function unavailableOf(answer: RawAnnouncementAnswer): ChannelAnnouncementUnavailableReason | undefined {
  return answer.announcementUnavailable === CHANNEL_ANNOUNCEMENT_UNAVAILABLE_JOINT_SERVER_OFF ? answer.announcementUnavailable : undefined;
}

/** Every answer older than the latest write or read of its channel is dropped (a read slower than a set). */
const generations = new Map<string, number>();
const nextGeneration = (channelId: string) => {
  const next = (generations.get(channelId) ?? 0) + 1;
  generations.set(channelId, next);
  return next;
};

function put(channelId: string, answer: RawAnnouncementAnswer): void {
  const reason = unavailableOf(answer);
  useChannelAnnouncementStore.setState((state) => {
    const { [channelId]: _previous, ...unavailableByChannel } = state.unavailableByChannel;
    const { [channelId]: _failed, ...failedByChannel } = state.failedByChannel;
    return {
      byChannel: { ...state.byChannel, [channelId]: answer.announcement ?? null },
      unavailableByChannel: reason ? { ...unavailableByChannel, [channelId]: reason } : unavailableByChannel,
      failedByChannel,
    };
  });
}

/** Applies an answer when it is still the newest for its channel and the server hasn't changed since it was asked; says whether it did. */
function applier(channelId: string) {
  const generation = nextGeneration(channelId);
  const epoch = useServerStore.getState().serverEpoch;
  const isCurrent = () => generations.get(channelId) === generation && useServerStore.getState().serverEpoch === epoch;
  const apply = (answer: RawAnnouncementAnswer): boolean => {
    if (!isCurrent()) return false;
    lastReadAt.set(channelId, Date.now());
    put(channelId, answer);
    return true;
  };
  apply.fail = (): void => {
    if (!isCurrent()) return;
    useChannelAnnouncementStore.setState((state) => (
      Object.hasOwn(state.byChannel, channelId) || state.failedByChannel[channelId]
        ? state
        : { ...state, failedByChannel: { ...state.failedByChannel, [channelId]: true } }
    ));
  };
  return apply;
}

const inFlight = new Map<string, Promise<void>>();
/** By channel id: the announcement id its row named when the read in flight was asked. */
const askedFor = new Map<string, string | null | undefined>();
/** Channels with a trigger newer than their read in flight: read once more when it ends. */
const dirty = new Set<string>();
/** By channel id: when an answer about its announcement was last applied (Date.now()). */
const lastReadAt = new Map<string, number>();

/** Opening a channel again within this of its last read doesn't read it (open/close thrash, two hooks on one channel). */
export const CHANNEL_ANNOUNCEMENT_OPEN_FRESH_MS = 30_000;
/** The page becoming visible again, or a server-wide summary invalidation, reads only when the channel's last read is older than this. */
export const CHANNEL_ANNOUNCEMENT_STALE_MS = 5 * 60_000;

/** Whether an answer for the channel was applied within `ms`. */
function readWithin(channelId: string, ms: number): boolean {
  const at = lastReadAt.get(channelId);
  return at !== undefined && Date.now() - at < ms;
}

/** The announcement the store holds for the channel: undefined until an answer was applied. */
function held(channelId: string): ChannelAnnouncementForPerson | null | undefined {
  const { byChannel } = useChannelAnnouncementStore.getState();
  return Object.hasOwn(byChannel, channelId) ? byChannel[channelId] ?? null : undefined;
}

/**
 * Reads the channel's announcement (one request at a time per channel). A
 * failure keeps what is shown. `again`: the trigger is newer than a read in
 * flight (a change), so one more read follows it instead of sharing its answer.
 */
export function loadChannelAnnouncement(channelId: string, options: { again?: boolean } = {}): Promise<void> {
  const pending = inFlight.get(channelId);
  if (pending) {
    if (options.again) dirty.add(channelId);
    return pending;
  }
  const apply = applier(channelId);
  askedFor.set(channelId, channelRowAnnouncementKey(findStoredChannel(useChannelStore.getState(), channelId)));
  const request: Promise<void> = api.get(`/channels/${channelId}/announcement`)
    .then(({ data }) => {
      apply((data ?? {}) as RawAnnouncementAnswer);
    }, () => {
      apply.fail();
    })
    .finally(() => {
      // A reset since: a newer request (or none) is the channel's now.
      if (inFlight.get(channelId) !== request) return;
      inFlight.delete(channelId);
      askedFor.delete(channelId);
      if (dirty.delete(channelId)) void loadChannelAnnouncement(channelId);
    });
  inFlight.set(channelId, request);
  return request;
}

/** The refusal of a set while announcements are off for this server or, on a joint, for a server sharing it. */
const CHANNEL_ANNOUNCEMENT_DISABLED_CODE = "channel_announcement_disabled";

/**
 * Sets (`artifactId`), replaces or removes (null) the channel's announcement
 * through the channel's own update (PATCH /channels/:id, editChannelMetadata),
 * which also patches the channel row. Throws the server's refusal; refused as
 * disabled (a sharing server turned it off since the last read), it reads the
 * announcement again, so details shows why instead of a pin that can't work.
 */
export async function setChannelAnnouncement(channelId: string, artifactId: string | null): Promise<void> {
  const apply = applier(channelId);
  let updated: Channel;
  try {
    updated = await useChannelStore.getState().updateChannel(channelId, { announcement: artifactId });
  } catch (error) {
    const code = (error as { response?: { data?: { code?: string } } } | null)?.response?.data?.code;
    if (code === CHANNEL_ANNOUNCEMENT_DISABLED_CODE) void loadChannelAnnouncement(channelId, { again: true });
    throw error;
  }
  apply(updated as RawAnnouncementAnswer);
}

/** Opening a channel reads it, unless the store holds an answer applied in the last CHANNEL_ANNOUNCEMENT_OPEN_FRESH_MS. */
function readOnOpen(channelId: string): void {
  if (held(channelId) !== undefined && readWithin(channelId, CHANNEL_ANNOUNCEMENT_OPEN_FRESH_MS)) return;
  void loadChannelAnnouncement(channelId);
}

/**
 * The row names announcement `rowKey` (undefined: it says nothing): read when
 * that is not the one the store holds (none held yet counts as different),
 * or, with a read in flight, when the row named another one as it was asked.
 */
function readIfRowDiffers(channelId: string, rowKey: string | null | undefined): void {
  if (rowKey === undefined) return;
  if (inFlight.has(channelId)) {
    if (askedFor.get(channelId) !== rowKey) dirty.add(channelId);
    return;
  }
  const current = held(channelId);
  if (current !== undefined && (current?.artifactId ?? null) === rowKey) return;
  void loadChannelAnnouncement(channelId);
}

const pageHidden = () => typeof document !== "undefined" && document.visibilityState === "hidden";

/**
 * Which announcement the channel row names, or undefined when the row says
 * nothing about it. Only these fields, never the whole row: the row changes on
 * every message, unread count and activity. `channel:updated` carries the
 * stored `announcementArtifactId` (PATCH /channels/:id, set or not); a
 * single-row read or our own update's answer carries `announcement`; the list
 * (GET /channels) carries neither, so a list reload reads as "nothing said".
 * A row holds only the field of its newest source (channelDomain toChannel).
 */
export function channelRowAnnouncementKey(row: Channel | undefined): string | null | undefined {
  if (!row) return undefined;
  if (row.announcementArtifactId !== undefined) return row.announcementArtifactId ?? null;
  if (row.announcement !== undefined) return row.announcement?.artifactId ?? null;
  return undefined;
}

/** Whether the stored channel/DM row hints that a pinned announcement exists (for pre-reserving the strip height). */
export function channelRowHasAnnouncement(row: Channel | undefined): boolean {
  if (!row || isLoungeChannel(row)) return false;
  if (row.announcement !== undefined) return row.announcement !== null;
  if (row.announcementArtifactId !== undefined) return row.announcementArtifactId !== null;
  return row.hasAnnouncement === true;
}

/**
 * The announcement of a channel while it is shown (`channelId` null: none
 * shown), as the store has it: null for none, undefined until first read and
 * always where Artifacts are off or the channel can't have one (a DM, a
 * thread), so nothing about announcements shows there. Read only on events:
 * - when the channel opens, unless the store holds an answer applied in the
 *   last CHANNEL_ANNOUNCEMENT_OPEN_FRESH_MS (one request at a time per
 *   channel);
 * - when the announcement its channel row names is not the one the store
 *   holds (someone's set, replace or remove reaches us as `channel:updated`;
 *   our own update), never on other changes of the row (messages, unread,
 *   activity); a change while a read is in flight reads once more after it;
 * - when the socket reconnects (the summary invalidation socketBridge sends
 *   with `reason: "reconnect"`): a `channel:updated` sent while it was down
 *   isn't replayed, and the list reload after it names no announcement;
 * - when its Artifact's summaries are invalidated by id (opening it in the
 *   viewer: now seen), at once (once more after a read in flight);
 * - when every summary of its server is invalidated (no id: `activity:changed`,
 *   a new version for those who follow it; frequent on a busy server), and
 *   when the page becomes visible again, only if the channel's last read is
 *   older than CHANNEL_ANNOUNCEMENT_STALE_MS.
 * No timer: a new version reaches someone who doesn't follow the Artifact only
 * through one of these (a server push of new versions would close that gap).
 */
export function useChannelAnnouncement(channelId: string | null, channelType: string | null | undefined): ChannelAnnouncementForPerson | null | undefined {
  const flag = useServerFeatureFlag(WORKSPACE_ARTIFACTS_FEATURE_FLAG_KEY);
  const enabled = flag.enabled && channelId !== null && channelTypeSupportsAnnouncement(channelType);
  const announcement = useChannelAnnouncementStore((state) => (channelId ? state.byChannel[channelId] : undefined));
  const rowKey = useChannelStore((state) => (enabled && channelId ? channelRowAnnouncementKey(findStoredChannel(state, channelId)) : undefined));
  const artifactId = announcement?.artifactId ?? null;

  useEffect(() => {
    if (!enabled || !channelId) return;
    readOnOpen(channelId);
  }, [enabled, channelId]);

  useEffect(() => {
    if (!enabled || !channelId) return;
    readIfRowDiffers(channelId, rowKey);
  }, [enabled, channelId, rowKey]);

  useEffect(() => {
    if (!enabled || !channelId) return;
    const unsubscribe = subscribeObjectSummaryInvalidation((change) => {
      if (change.kind !== undefined && change.kind !== "artifact") return;
      if (change.id !== undefined && change.id !== artifactId) return;
      const current = useServerStore.getState().current?.id ?? null;
      if (change.serverId != null && change.serverId !== current) return;
      if (pageHidden()) return;
      // A reconnect: what was pushed while the socket was down is lost (one read, sharing one in flight).
      if (change.reason === "reconnect") {
        void loadChannelAnnouncement(channelId);
        return;
      }
      // A server-wide one (no id: `activity:changed`) comes often on a busy server.
      if (change.id === undefined) {
        if (!readWithin(channelId, CHANNEL_ANNOUNCEMENT_STALE_MS)) void loadChannelAnnouncement(channelId);
        return;
      }
      void loadChannelAnnouncement(channelId, { again: true });
    });
    const onVisibility = () => {
      if (pageHidden() || readWithin(channelId, CHANNEL_ANNOUNCEMENT_STALE_MS)) return;
      void loadChannelAnnouncement(channelId);
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      unsubscribe();
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [enabled, channelId, artifactId]);

  if (!enabled) return undefined;
  return announcement;
}

/**
 * Why the shown channel can't have an announcement now (a joint a sharing
 * server has it off on), from the answer useChannelAnnouncement reads;
 * undefined when it can, until read, and wherever useChannelAnnouncement is
 * undefined. Reads nothing itself: use it beside useChannelAnnouncement.
 */
export function useChannelAnnouncementUnavailable(channelId: string | null, channelType: string | null | undefined): ChannelAnnouncementUnavailableReason | undefined {
  const flag = useServerFeatureFlag(WORKSPACE_ARTIFACTS_FEATURE_FLAG_KEY);
  const enabled = flag.enabled && channelId !== null && channelTypeSupportsAnnouncement(channelType);
  const reason = useChannelAnnouncementStore((state) => (channelId ? state.unavailableByChannel[channelId] : undefined));
  return enabled ? reason : undefined;
}

/**
 * Whether `ChatPanel` should reserve the pinned strip's 1-line height before
 * the first `GET /channels/:id/announcement` finishes (#proj-raft-ui:#323):
 * true only while announcements are enabled, the channel/DM row carries a
 * pinned hint (`hasAnnouncement` / `announcementArtifactId`), no answer is held
 * yet, and the initial read has not failed.
 */
export function useChannelAnnouncementPending(channelId: string | null, channelType: string | null | undefined): boolean {
  const flag = useServerFeatureFlag(WORKSPACE_ARTIFACTS_FEATURE_FLAG_KEY);
  const enabled = flag.enabled && channelId !== null && channelTypeSupportsAnnouncement(channelType);
  const loaded = useChannelAnnouncementStore((state) => (channelId !== null && Object.hasOwn(state.byChannel, channelId)));
  const failed = useChannelAnnouncementStore((state) => (channelId !== null && state.failedByChannel[channelId] === true));
  const hasHint = useChannelStore((state) => (enabled && channelId ? channelRowHasAnnouncement(findStoredChannel(state, channelId)) : false));
  return enabled && hasHint && !loaded && !failed;
}

/** A new server: nothing of the last one's channels is kept. */
export function resetChannelAnnouncements(): void {
  generations.clear();
  inFlight.clear();
  askedFor.clear();
  dirty.clear();
  lastReadAt.clear();
  useChannelAnnouncementStore.setState({ byChannel: {}, unavailableByChannel: {}, failedByChannel: {} });
}

registerServerReset(resetChannelAnnouncements);
