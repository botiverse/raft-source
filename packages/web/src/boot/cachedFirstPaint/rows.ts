// The cached first paint's data shapes (#proj-desktop:#72; docs/frontend/local-tables.md,
// "The boot conversation's latest page"). Pure: no storage, no crypto, no store.
//
// Aligned with the sync engine's CanonicalMessageV2 / RaftDatabase.sq (Lagoon's RFC), in its own namespace
// (`consumerId = "desktop.boot-first-paint.v1"`, never `sync-core.messages.v2`: these rows are a lossy display
// subset, so the engine must never take them for canonical facts; when it takes over, the table is dropped):
// - a message row's key is (environmentId, serverId, principalId, consumerId, id), its plain index columns
//   (id, seq, createdAt, bodyRevision, editedAt, updatedAt, deletedAt), and the display fields encrypted;
// - a segment is the engine's 6 columns (lowSeq, highSeq, reachesOldest, headAtVerify, verifiedAtMs, source)
//   under (environmentId, serverId, principalId, consumerId, scopeKind, scopeId), mapped from the page's window
//   as CanonicalMessageV2Segments.fromMessageWindow does;
// - rows sort (seq ASC, id ASC).

export const CACHED_FIRST_PAINT_CONSUMER_ID = "desktop.boot-first-paint.v1" as const;

/** Scope kinds as the engine writes them on the wire. A thread is never the boot conversation. */
export type CachedScopeKind = "channel" | "private" | "dm" | "joint" | "task";

export function cachedScopeKindOf(channelType: string | undefined): CachedScopeKind | null {
  switch (channelType) {
    case "channel":
    case "private":
    case "dm":
    case "joint":
    case "task":
      return channelType;
    default:
      return null;
  }
}

export interface CachedScopeKey {
  environmentId: string;
  serverId: string;
  principalId: string;
  consumerId: typeof CACHED_FIRST_PAINT_CONSUMER_ID;
  scopeKind: CachedScopeKind;
  scopeId: string;
}

/** messageSegmentEntity's columns. */
export interface CachedSegment {
  lowSeq: number;
  highSeq: number;
  reachesOldest: boolean;
  headAtVerify: boolean;
  verifiedAtMs: number;
  source: "latest";
}

/** The page's window as the web knows it after reading the latest page. */
export interface CachedMessageWindow {
  coveredAfterSeq: number;
  coveredThroughSeq: number;
  historyLimited: boolean;
  completeThroughLatest: boolean;
}

/** CanonicalMessageV2Segments.fromMessageWindow. Null for a window that covers nothing and is not the empty baseline. */
export function segmentFromMessageWindow(window: CachedMessageWindow, verifiedAtMs: number): CachedSegment | null {
  const reachesOldest = window.coveredAfterSeq === 0 && !window.historyLimited;
  if (window.coveredAfterSeq + 1 <= window.coveredThroughSeq) {
    return { lowSeq: window.coveredAfterSeq + 1, highSeq: window.coveredThroughSeq, reachesOldest, headAtVerify: window.completeThroughLatest, verifiedAtMs, source: "latest" };
  }
  if (reachesOldest && window.coveredThroughSeq === 0) {
    return { lowSeq: 0, highSeq: 0, reachesOldest: true, headAtVerify: window.completeThroughLatest, verifiedAtMs, source: "latest" };
  }
  return null;
}

/**
 * The latest page's window: it reaches the newest message (`completeThroughLatest`), covers its rows' seqs, and
 * reaches the oldest when the page was not full (`hasMore` false).
 */
export function latestPageWindow(seqs: readonly number[], hasMore: boolean, historyLimited: boolean): CachedMessageWindow {
  const real = seqs.filter((seq) => Number.isSafeInteger(seq) && seq > 0);
  if (real.length === 0) return { coveredAfterSeq: 0, coveredThroughSeq: 0, historyLimited, completeThroughLatest: true };
  const low = Math.min(...real);
  return { coveredAfterSeq: hasMore ? low - 1 : 0, coveredThroughSeq: Math.max(...real), historyLimited, completeThroughLatest: true };
}

/** The plain index columns of a row. */
export interface CachedIndexColumns {
  id: string;
  seq: number;
  createdAt: string | null;
  bodyRevision: string | null;
  editedAt: string | null;
  updatedAt: string | null;
  deletedAt: string | null;
}

/**
 * What the page would draw: the fields a message row shows, nothing else. Any field the server adds later stays
 * off the device until it is listed. Left out: per-viewer quote resolutions, conversation context, client ids.
 */
export const CACHED_DISPLAY_FIELDS = [
  "id",
  "seq",
  "channelId",
  "senderType",
  "senderId",
  "senderName",
  "senderDisplayName",
  "senderMembershipStatus",
  "externalAuthor",
  "messageType",
  "content",
  "mentions",
  "threadId",
  "createdAt",
  "updatedAt",
  "deletedAt",
  "bodyRevision",
  "editedAt",
  "reactions",
  "commentRef",
  "actionMetadata",
  "taskCurrentProjection",
] as const;

/** Attachments keep their metadata only: no URL (a thumbnail's may be signed), no image bytes. */
const ATTACHMENT_FIELDS = ["id", "filename", "mimeType", "sizeBytes", "width", "height", "commentCount"] as const;

function text(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function revisionText(value: unknown): string | null {
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return String(value);
  return typeof value === "string" && value.length > 0 ? value : null;
}

/** A server row's index columns; null for a row with no id or no real seq (never cached). */
export function indexColumnsOf(row: unknown): CachedIndexColumns | null {
  if (typeof row !== "object" || row === null) return null;
  const r = row as Record<string, unknown>;
  if (typeof r.id !== "string" || r.id.length === 0) return null;
  if (typeof r.seq !== "number" || !Number.isSafeInteger(r.seq) || r.seq <= 0) return null;
  return {
    id: r.id,
    seq: r.seq,
    createdAt: text(r.createdAt),
    bodyRevision: revisionText(r.bodyRevision),
    editedAt: text(r.editedAt),
    updatedAt: text(r.updatedAt),
    deletedAt: text(r.deletedAt),
  };
}

/** A server row as it is encrypted: the display fields only. */
export function displayRowOf(row: unknown): Record<string, unknown> {
  const r = row as Record<string, unknown>;
  const kept: Record<string, unknown> = {};
  for (const field of CACHED_DISPLAY_FIELDS) if (field in r && r[field] !== undefined) kept[field] = r[field];
  if (Array.isArray(r.attachments)) {
    kept.attachments = r.attachments.map((attachment) => {
      const a = (attachment ?? {}) as Record<string, unknown>;
      const meta: Record<string, unknown> = {};
      for (const field of ATTACHMENT_FIELDS) if (field in a && a[field] !== undefined) meta[field] = a[field];
      return meta;
    });
  }
  return kept;
}

export function compareRows(a: { seq: number; id: string }, b: { seq: number; id: string }): number {
  return a.seq - b.seq || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/** What `cached_diff` compares: never the rendered content (local time formats, derived fields). */
export interface CachedRowShape {
  id: string;
  seq: number;
  /** bodyRevision, else editedAt. */
  revision: string | null;
  deletedAt: string | null;
}

export function rowShapeOf(row: unknown): CachedRowShape | null {
  const columns = indexColumnsOf(row);
  if (!columns) return null;
  return { id: columns.id, seq: columns.seq, revision: columns.bodyRevision ?? columns.editedAt, deletedAt: columns.deletedAt };
}

export type CachedDiff = "same" | "appended" | "changed";

/**
 * The cached page against the fresh one, by (id, seq, bodyRevision/editedAt, deletedAt):
 * - `same`: the same rows, unchanged;
 * - `appended`: every cached row the fresh page still covers is unchanged, and the only new rows come after the
 *   newest cached one (older cached rows may have fallen off the page's bottom);
 * - `changed`: anything else: an edit, a delete (`deletedAt`), a row gone from the covered range (hidden, removed),
 *   a row new in the middle, a seq that moved.
 */
export function cachedDiff(cached: readonly CachedRowShape[], fresh: readonly CachedRowShape[]): CachedDiff {
  const freshById = new Map(fresh.map((row) => [row.id, row]));
  const cachedIds = new Set(cached.map((row) => row.id));
  const minFreshSeq = fresh.length > 0 ? Math.min(...fresh.map((row) => row.seq)) : Number.POSITIVE_INFINITY;
  const maxCachedSeq = cached.length > 0 ? Math.max(...cached.map((row) => row.seq)) : 0;
  let fellOff = false;
  for (const row of cached) {
    const now = freshById.get(row.id);
    if (!now) {
      if (row.seq < minFreshSeq) {
        fellOff = true;
        continue;
      }
      return "changed";
    }
    if (now.seq !== row.seq || now.revision !== row.revision || now.deletedAt !== row.deletedAt) return "changed";
  }
  let appended = false;
  for (const row of fresh) {
    if (cachedIds.has(row.id)) continue;
    if (row.seq > maxCachedSeq) appended = true;
    else return "changed";
  }
  if (appended) return "appended";
  return fellOff ? "changed" : "same";
}

export type CachedAgeBucket = "<1h" | "<1d" | "<7d" | ">=7d";

export function cachedAgeBucket(ageMs: number): CachedAgeBucket {
  if (ageMs < 60 * 60 * 1000) return "<1h";
  if (ageMs < 24 * 60 * 60 * 1000) return "<1d";
  if (ageMs < 7 * 24 * 60 * 60 * 1000) return "<7d";
  return ">=7d";
}
