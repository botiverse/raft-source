// Bounded catch-up for socket `sync:resume` (#proj-o11y:#61).
//
// A resume's page arm reads `seq > lastSeq ORDER BY seq LIMIT 500` joined to
// the server's channels with per-channel visibility. messages.seq is one
// sequence for every server, so a client far behind (a gap of hundreds of
// thousands of seqs) on a server with many channels walks a long stretch of
// other servers' rows and hits the statement timeout (57014), and the same
// client retries the same backlog on every reconnect.
//
// Such a resume is answered without the page: the horizon and the late arm as
// always, `hasMore: true` and `horizonReset: true`, and the cursor moved to the
// largest seq the statement's own snapshot sees. Only a client that handles
// that gets it: one that sent `catchUp: "refresh"` (the web: on hasMore it
// re-reads its visible scopes and its Activity list), or a valid sinceHorizon
// (every client that sends one, mobile since v1.15.5 included, refetches its
// visible scope on horizonReset). An old client sends neither and is answered
// as before. The gate is all of:
//   - the capability (`catchUp === "refresh"`, any other value ignored, or a
//     valid sinceHorizon);
//   - gap = messages.seq's last value - lastSeq > SYNC_RESUME_BOUNDED_GAP
//     (default 200000); an unreadable last value is not bounded;
//   - the server's live channels (server_id = S AND deleted_at IS NULL,
//     threads and tasks included) >= SYNC_RESUME_BOUNDED_MIN_CHANNELS
//     (default 1000), cached per server for SERVER_CHANNEL_COUNT_TTL_MS.
// A failure while deciding answers "not bounded": the resume runs as today.

import { and, count, eq, isNull } from "drizzle-orm";
import { getDb } from "../db/index";
import { channels } from "../db/schema";
import { readMessagesSeqLastValue, type SyncHorizon } from "./syncHorizon";

/** The resume payload's `catchUp` value that turns the bounded catch-up on. */
export const SYNC_RESUME_CATCH_UP_REFRESH = "refresh";

/** Gap (global seqs behind) above which a capable resume may be bounded, when SYNC_RESUME_BOUNDED_GAP is unset or invalid. */
export const DEFAULT_SYNC_RESUME_BOUNDED_GAP = 200_000;
/** Live channels a server needs for a bounded resume, when SYNC_RESUME_BOUNDED_MIN_CHANNELS is unset or invalid. */
export const DEFAULT_SYNC_RESUME_BOUNDED_MIN_CHANNELS = 1_000;

function nonNegativeIntEnv(raw: string | undefined, fallback: number): number {
  const trimmed = raw?.trim();
  if (!trimmed) return fallback;
  const value = Number(trimmed);
  return Number.isSafeInteger(value) && value >= 0 ? value : fallback;
}

/** SYNC_RESUME_BOUNDED_GAP: a non-negative integer, else the default. Read at every resume. */
export function syncResumeBoundedGap(raw = process.env.SYNC_RESUME_BOUNDED_GAP): number {
  return nonNegativeIntEnv(raw, DEFAULT_SYNC_RESUME_BOUNDED_GAP);
}

/** SYNC_RESUME_BOUNDED_MIN_CHANNELS: a non-negative integer, else the default. Read at every resume. */
export function syncResumeBoundedMinChannels(raw = process.env.SYNC_RESUME_BOUNDED_MIN_CHANNELS): number {
  return nonNegativeIntEnv(raw, DEFAULT_SYNC_RESUME_BOUNDED_MIN_CHANNELS);
}

/** How long a server's live channel count is reused before it is counted again. */
export const SERVER_CHANNEL_COUNT_TTL_MS = 10 * 60_000;
/** The most servers whose count this process remembers; the oldest entry goes first. */
export const SERVER_CHANNEL_COUNT_CACHE_MAX = 2_000;

const channelCounts = new Map<string, { count: number; at: number }>();

/** Tests only: forget every cached channel count. */
export function __clearServerChannelCountCacheForTests(): void {
  channelCounts.clear();
}

/**
 * The server's live channels (threads and tasks included), from this
 * process's cache when counted within SERVER_CHANNEL_COUNT_TTL_MS. One
 * count over idx_channels_server otherwise.
 */
export async function serverLiveChannelCount(serverId: string, now = Date.now()): Promise<number> {
  const cached = channelCounts.get(serverId);
  if (cached && now - cached.at < SERVER_CHANNEL_COUNT_TTL_MS) return cached.count;
  const [row] = await getDb()
    .select({ n: count() })
    .from(channels)
    .where(and(eq(channels.serverId, serverId), isNull(channels.deletedAt)));
  const value = Number(row?.n ?? 0);
  channelCounts.delete(serverId);
  while (channelCounts.size >= SERVER_CHANNEL_COUNT_CACHE_MAX) {
    const oldest = channelCounts.keys().next().value;
    if (oldest === undefined) break;
    channelCounts.delete(oldest);
  }
  channelCounts.set(serverId, { count: value, at: now });
  return value;
}

/** Which part of the resume says its client handles a bounded answer (the trace's bounded_admit). */
export type BoundedCatchUpAdmit = "catch_up" | "since_horizon";

/**
 * Whether the resume's client handles a bounded answer, and by what: catchUp
 * "refresh" (preferred when both), else a valid sinceHorizon; null when
 * neither. The one place the capability is decided.
 */
export function boundedCatchUpAdmit(payload: { catchUp: unknown; sinceHorizon: SyncHorizon | null }): BoundedCatchUpAdmit | null {
  if (payload.catchUp === SYNC_RESUME_CATCH_UP_REFRESH) return "catch_up";
  if (payload.sinceHorizon) return "since_horizon";
  return null;
}

export type BoundedCatchUpDecision = {
  bounded: boolean;
  /** What admitted the resume to the gate; unset when the client has no capability. */
  admit?: BoundedCatchUpAdmit;
  /** messages.seq's last value read for the gate; unset without the capability or when unreadable. */
  maxSeqAtStart?: number;
  /** The server's live channel count; unset when the gate stopped before it (no capability, gap at or below the threshold). */
  serverChannels?: number;
};

/**
 * Whether this resume takes the bounded catch-up (see the top of this file).
 * Cheapest first: the capability, then one sequence read, then the (cached)
 * channel count. Never throws.
 */
export async function decideBoundedCatchUp(input: {
  catchUp: unknown;
  /** The resume's validated sinceHorizon (null when none or invalid). */
  sinceHorizon: SyncHorizon | null;
  lastSeq: number;
  serverId: string;
}): Promise<BoundedCatchUpDecision> {
  const admit = boundedCatchUpAdmit(input);
  if (!admit) return { bounded: false };
  const maxSeqAtStart = await readMessagesSeqLastValue();
  if (maxSeqAtStart === null) return { bounded: false, admit };
  if (maxSeqAtStart - input.lastSeq <= syncResumeBoundedGap()) return { bounded: false, admit, maxSeqAtStart };
  let serverChannels: number;
  try {
    serverChannels = await serverLiveChannelCount(input.serverId);
  } catch {
    return { bounded: false, admit, maxSeqAtStart };
  }
  return { bounded: serverChannels >= syncResumeBoundedMinChannels(), admit, maxSeqAtStart, serverChannels };
}
