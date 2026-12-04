/**
 * Two marks per channel id, both this person's (cleared on sign-out or an
 * account switch, resetChannelAccessLoss):
 *
 * - `lost`: channels this person can no longer read (removed from a private
 *   or shared channel while it was open). Marked only by `GET /channels/:id`
 *   refusing it (a sync refusal is checked there first, checkChannelAccess):
 *   the open channel stops asking `GET /messages/sync` for it (the
 *   heartbeat asked every 15 s, forever, after a removal) and shows "You're no
 *   longer in this channel" instead of an empty "Select a channel".
 * - `unavailable`: conversations a link or URL opened that `GET /channels/:id`
 *   refused (missing, deleted or not readable: one 404 for all), shown as
 *   "This conversation isn't available to you" (noteChannelOpenResult, from
 *   ensureChannel). It changes no request; a later answer that isn't a
 *   denial clears it.
 *
 * clearChannelAccessLost clears both: when the channel comes back (re-added:
 * `channel:updated` with joined, or a sync `scope` added) or when a check
 * or an open (`GET /channels/:id`) answers it can be read: the lost page checks
 * again each time it opens (useChannelAccessRecheck), so a wrong mark heals without a restart.
 */
import type { RefusalCode } from "@botiverse/raft-shared";
import { isAxiosError } from "axios";
import { useEffect } from "react";
import { create } from "zustand";

import api from "../api/client";
import { channelDetailRequestConfig } from "./channelDetailReason";
import { channelServerOf } from "./channelServerMemo";
import { useServerStore } from "./serverStore";

/**
 * The server's answers that mean "this channel, for this person": the bodies
 * of `denyChannelAccess` (403 for an ex-member, 404 otherwise, routes/
 * channelAccessDenial.ts) and `GET /channels/:id`'s 404. Today they carry no
 * code, so the body tells them from every other 403/404 (not a member of the
 * server, email verification, device sessions, an unknown server), which
 * must not say the person left this channel.
 */
// refusal-ok: today's Servers send these bodies with no code; kept for every Server before the server slice gives them one (#wg-ax:#13 P3).
const CODELESS_CHANNEL_ACCESS_DENIALS: Readonly<Record<number, readonly string[]>> = {
  403: ["Access denied", "You do not have access to this channel"],
  404: ["Channel not found or not visible", "Channel not found"],
};

/**
 * The same answers once the server slice gives them a code (clients first,
 * #wg-ax:#13 P3): one code for every 403 reason (removed, guest scope, a
 * joint channel disconnected), and the 404 the missing channel's own code and
 * sentence, so a denial still can't tell a stranger the channel exists. A
 * body with any other code is another refusal. Trusted only from the reads
 * that call this (GET /channels/:id, GET /messages/sync): other channel
 * routes send `channel_not_found` for reasons that are no loss (an unjoined
 * public channel's display settings).
 */
const CHANNEL_ACCESS_DENIAL_CODES: Readonly<Record<number, RefusalCode>> = {
  403: "channel_access_lost",
  404: "channel_not_found",
};

export function isChannelAccessDenial(error: unknown): boolean {
  if (!isAxiosError(error) || !error.response) return false;
  const { status } = error.response;
  const body = error.response.data as { error?: unknown; code?: unknown } | undefined;
  if (body?.code !== undefined) return body.code === CHANNEL_ACCESS_DENIAL_CODES[status];
  if (typeof body?.error !== "string") return false;
  return CODELESS_CHANNEL_ACCESS_DENIALS[status]?.includes(body.error) ?? false;
}

type ChannelAccessLossState = {
  lost: Readonly<Record<string, true>>;
  /**
   * Conversations a link or URL opened that the server refused to show
   * (`GET /channels/:id` answered with a denial): it doesn't exist, was
   * deleted, or this person can't read it. One answer for all of them, so the
   * page says one thing ("This conversation isn't available to you") instead
   * of an empty "Select a channel". A failed load that isn't a denial
   * (offline, a 500) is not one.
   */
  unavailable: Readonly<Record<string, true>>;
};

export const useChannelAccessLossStore = create<ChannelAccessLossState>(() => ({ lost: {}, unavailable: {} }));

/** Bumped by resetChannelAccessLoss: a check that answers after the person changed marks nothing. */
let lossGeneration = 0;
const accessChecks = new Map<string, Promise<void>>();

export function useChannelAccessLost(channelId: string): boolean {
  return useChannelAccessLossStore((state) => state.lost[channelId] === true);
}

export function isChannelAccessLost(channelId: string | null | undefined): boolean {
  return Boolean(channelId && useChannelAccessLossStore.getState().lost[channelId]);
}

/** The marks are this person's: followSignedInUser clears them when the signed-in person changes, so they tell the next one nothing. */
export function resetChannelAccessLoss(): void {
  lossGeneration += 1;
  accessChecks.clear();
  useChannelAccessLossStore.setState({ lost: {}, unavailable: {} });
}

export function clearChannelAccessLost(channelId: string): void {
  clearChannelUnavailable(channelId);
  if (!isChannelAccessLost(channelId)) return;
  useChannelAccessLossStore.setState(({ lost }) => {
    const rest = { ...lost };
    delete rest[channelId];
    return { lost: rest };
  });
}

export function useChannelUnavailable(channelId: string): boolean {
  return useChannelAccessLossStore((state) => state.unavailable[channelId] === true);
}

function clearChannelUnavailable(channelId: string): void {
  if (!useChannelAccessLossStore.getState().unavailable[channelId]) return;
  useChannelAccessLossStore.setState(({ unavailable }) => {
    const rest = { ...unavailable };
    delete rest[channelId];
    return { unavailable: rest };
  });
}

/**
 * Opening `channelId` (ensureChannel's `GET /channels/:id`) answered: `null`
 * when it could be read, else the error. Marks it unavailable only for a
 * denial; any other answer clears an earlier mark, so a later offline retry
 * doesn't keep saying it isn't available.
 */
export function noteChannelOpenResult(channelId: string, error: unknown): void {
  if (error === null) {
    // It could be read: an earlier `lost` mark was wrong or is over.
    clearChannelAccessLost(channelId);
    return;
  }
  if (!isChannelAccessDenial(error)) {
    clearChannelUnavailable(channelId);
    return;
  }
  markChannelUnavailable(channelId);
}

/** Marks `channelId` unavailable as a denial does: also an id no channel route takes (a link's short id, threadLinkIds). */
export function markChannelUnavailable(channelId: string): void {
  if (useChannelAccessLossStore.getState().unavailable[channelId]) return;
  useChannelAccessLossStore.setState(({ unavailable }) => ({ unavailable: { ...unavailable, [channelId]: true } }));
}

/**
 * A read about `channelId` failed (`GET /messages/sync`). One refusal is not
 * proof the person left: the server answers the same neutral 404 when the
 * channel isn't on the server the request named, and a lost mark stops every
 * later sync of the channel (cs29: "You're no longer in this channel" on a
 * channel the person still owned, until a restart). So a denial is checked
 * once with `GET /channels/:id`, and only that answer marks it
 * (checkChannelAccess).
 */
export function noteChannelReadError(channelId: string | null | undefined, error: unknown, serverId?: string | null): void {
  if (!channelId || isChannelAccessLost(channelId) || !isChannelAccessDenial(error)) return;
  void checkChannelAccess(channelId, serverId);
}

/**
 * Ask `GET /channels/:id` whether this person can still read `channelId`, on
 * `serverId`, else the server that listed it, else the current one: readable
 * clears both marks, a denial marks it lost, anything else (offline, a 500)
 * changes nothing. One check per channel and server at a time; a check asked
 * once the answer is in (the lost page opening on it) asks again.
 */
export function checkChannelAccess(channelId: string, serverId?: string | null): Promise<void> {
  const server = serverId ?? channelServerOf(channelId);
  const key = `${server ?? ""}:${channelId}`;
  const pending = accessChecks.get(key);
  if (pending) return pending;
  const generation = lossGeneration;
  const settle = (apply: () => void) => {
    if (accessChecks.get(key) === check) accessChecks.delete(key);
    if (generation === lossGeneration) apply();
  };
  const { headers } = channelDetailRequestConfig("refresh");
  const check: Promise<void> = api.get(`/channels/${channelId}`, { headers: server ? { ...headers, "X-Server-Id": server } : headers }).then(
    () => settle(() => clearChannelAccessLost(channelId)),
    (error: unknown) => settle(() => {
      if (isChannelAccessLost(channelId) || !isChannelAccessDenial(error)) return;
      useChannelAccessLossStore.setState(({ lost }) => ({ lost: { ...lost, [channelId]: true } }));
    }),
  );
  accessChecks.set(key, check);
  return check;
}

export type ChannelRead = { serverId: string | null; serverEpoch: number; config: { headers: Record<string, string> } | undefined };

/**
 * A read about `channelId` (syncGap; undefined: every scope) is about to
 * start: the server it asks, or null when it must not run: the channel is
 * marked lost (its sync is refused every time), or another server listed it
 * (a read asked just after a switch waits for that server to be current).
 */
export function startChannelRead(channelId: string | undefined): ChannelRead | null {
  if (isChannelAccessLost(channelId)) return null;
  const { current, serverEpoch } = useServerStore.getState();
  const serverId = current?.id ?? null;
  const listedOn = channelServerOf(channelId);
  if (listedOn !== null && listedOn !== serverId) return null;
  return { serverId, serverEpoch, config: serverId ? { headers: { "X-Server-Id": serverId } } : undefined };
}

/** The read failed: a channel denial is checked on the read's server, unless the server switched under it. */
export function noteChannelReadRefusal(read: ChannelRead, channelId: string | undefined, error: unknown): void {
  if (useServerStore.getState().serverEpoch !== read.serverEpoch) return;
  noteChannelReadError(channelId, error, read.serverId);
}

/** The lost page of `channelId` is open: check it once more (a readable answer clears the mark). */
export function useChannelAccessRecheck(channelId: string | undefined): void {
  useEffect(() => {
    // oxlint-disable-next-line react-doctor/no-event-handler -- The page showing is the event: no handler sees it open (a route, a restored tab, the mark landing on an open channel).
    if (channelId) void checkChannelAccess(channelId);
  }, [channelId]);
}

/**
 * A sync `scope` change for one channel. Removed is a membership change, not
 * always lost access (a public channel stays readable after leaving it), so
 * the channel is read once and marked only if that read is refused.
 */
export function applyChannelScopeChange(channelId: string, op: "added" | "removed"): void {
  if (op === "added") {
    clearChannelAccessLost(channelId);
    return;
  }
  void checkChannelAccess(channelId);
}
