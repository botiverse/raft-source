/**
 * Where a fresh page's first `sync:resume` starts: the latest page of
 * `GET /messages/channel/:id` reports the sync horizon it took before its read
 * (`X-Sync-Horizon`) and, from the same statement, the server's message seq
 * (`X-Sync-Seq`; server services/syncHorizon.ts readSyncHorizon). Together
 * they are the pair (lastSeq, sinceHorizon) the first resume sends: rows that
 * commit after the horizon come back (late arm below the seq, page arm above
 * it), rows committed before it do not (the page's open conversation was read
 * after it; every other list loads its own). Without the seq (an older
 * server) the page's own newest seq stays the start, as before.
 */
export type PageSyncStart = { horizon: string; seq: number | null };

const DECIMAL_RE = /^(0|[1-9][0-9]*)$/;

function header(headers: unknown, name: string): unknown {
  const read = headers as { get?: (name: string) => unknown } & Record<string, unknown> | undefined;
  return typeof read?.get === "function" ? read.get(name) : read?.[name];
}

/** The page's start position, or null when it reported no horizon. */
export function readPageSyncStart(headers: unknown): PageSyncStart | null {
  const horizon = header(headers, "x-sync-horizon");
  if (typeof horizon !== "string" || !DECIMAL_RE.test(horizon)) return null;
  const rawSeq = header(headers, "x-sync-seq");
  const seq = typeof rawSeq === "string" && DECIMAL_RE.test(rawSeq) ? Number(rawSeq) : NaN;
  return { horizon, seq: Number.isSafeInteger(seq) && seq > 0 ? seq : null };
}

/**
 * The store fields a latest page sets. The start is taken only while the page
 * holds no horizon yet (the caller passes only a page that was the only
 * history read), the horizon and the seq together. The seq needs its own
 * horizon or an earlier one: with a later horizon the late arm would skip
 * rows that committed in between. A socket horizon already held is earlier
 * (startingSyncHorizonSafe), so (seq, it) would be safe too; keeping the
 * page's newest seq there is the conservative choice for a rare case (the
 * boot script's page makes the socket's horizon unsafe).
 */
export function withPageSyncStart(
  state: { lastSeq: number; syncHorizon: string | null },
  start: PageSyncStart | null,
  pageMaxSeq: number,
): { lastSeq: number; syncHorizon?: string } {
  if (!start || state.syncHorizon !== null) return { lastSeq: Math.max(state.lastSeq, pageMaxSeq) };
  return { lastSeq: Math.max(state.lastSeq, pageMaxSeq, start.seq ?? 0), syncHorizon: start.horizon };
}
