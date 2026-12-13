import { personalTimelineWireRows } from "../services/personalMessageVisibility";
import type { Socket } from "socket.io";
import { observeSyncResumeReplay, syncResumeTotal } from "../metrics";
import * as messageService from "../services/messageService";
import { attachResolvedInlineQuotesForViewer } from "../services/quoteReplyService";
import { getHistoryCutoff, getServerPlan } from "../services/planService";
import { parseSyncHeldIds, parseSyncHorizon, readSyncHorizon, type SyncHorizon } from "../services/syncHorizon";
import { routeFailureAttrs } from "../routes/errorResponse";
import { serializeErrorForLog } from "../tracing/safeErrorLog";
import { errorClassOf, recordTraceEvent } from "../tracing/semanticTrace";
import type { WebRecoveryLease } from "../services/reconnectAdmission";
import { decideBoundedCatchUp, type BoundedCatchUpDecision } from "../services/syncResumeCatchUp";
import { isSocketClientKind } from "./platformScope";

export const RESUME_LIMIT = 500;

function elapsedMs(since: number): number {
  return Math.round(performance.now() - since);
}

/**
 * Socket catch-up (services/syncHorizon.ts has the full contract).
 *
 * `sync:resume` { lastSeq, sinceHorizon?, heldIds?, cause?, catchUp? } -> `sync:resume:response`
 *   { messages, currentSeq, hasMore, horizon, horizonReset }.
 * Older clients send { lastSeq } and read { messages, currentSeq, hasMore }:
 * for them the rows are unchanged; `horizon` / `horizonReset` are additive.
 * Each message also carries the `conversationContext` its `message:new`
 * carries (additive), so a client can place a replayed message (thread
 * parent, task, DM) without first holding its conversation.
 * Paging rule: send `sinceHorizon` only on a round's FIRST resume; the next
 * round's sinceHorizon is the `horizon` of this round's first response; a
 * `hasMore` follow-up of the same round omits it. With sinceHorizon, the
 * response also carries "late" messages (seq <= lastSeq whose transaction
 * finished after that horizon); `currentSeq` never moves below lastSeq. If more
 * than SYNC_LATE_CAP late messages qualify, none are sent and
 * `horizonReset: true` tells the client to refetch its visible scope instead.
 * An invalid sinceHorizon is ignored (traced): the resume runs as an old one.
 * `heldIds` (#triage:#553; only with sinceHorizon, so only on a round's first
 * resume): the ids of the messages the client received through `message:new`
 * since it adopted that horizon, at most SYNC_HELD_IDS_CAP (200; a client
 * with more sends none). The late messages leave exactly those out; the page
 * (seq > lastSeq) is unaffected. An invalid list (not an array of message
 * ids, or over the cap) is ignored as a whole (traced: held_ids_invalid), and
 * so is a list without a valid sinceHorizon. Older servers ignore the field;
 * older clients do not send it.
 * `cause` (telemetry only, the trace event's `cause`): "load" for the first
 * resume after the client adopted a fresh start (page load, server switch,
 * re-sign-in), "reconnect" for a later one; anything else is left out.
 * `catchUp: "refresh"` (#proj-o11y:#61; any other value is ignored) says the
 * client, on `hasMore`, re-reads its visible scopes and its Activity list; a
 * valid sinceHorizon says the client refetches its visible scope on
 * `horizonReset`. Either admits a resume far behind on a server with many
 * channels (services/syncResumeCatchUp.ts has the gate) to the bounded answer:
 * no page rows at all (the page arm is not run), `hasMore: true` AND
 * `horizonReset: true` (so `horizonReset` may come with an empty page here,
 * not only when the late arm overflowed), `currentSeq` = max(lastSeq, the
 * largest seq the statement's snapshot sees), so the cursor never passes the
 * horizon; the late messages (with sinceHorizon) and `horizon` are as on any
 * resume. A client that sends neither is answered as before.
 *
 * `sync:horizon` (ack) -> { horizon }: the current horizon only, no message
 * access; a client that already holds its messages (a fresh page load) takes
 * it as its first round's since-horizon.
 */
export function attachSyncHandlers(
  socket: Pick<Socket, "on" | "emit" | "connected">,
  context: {
    userId: string;
    serverId: string | null | undefined;
    /**
     * The session's reconnect admission slot (services/reconnectAdmission.ts),
     * or null when the gate is off: given back once this session's first
     * `sync:resume` settles, on every path (answered, failed, an early
     * return, the socket gone), after the recovery tail.
     */
    recovery?: Pick<WebRecoveryLease, "onResumeStarted" | "onResumeSettled"> | null;
    /** The socket's client kind (socket.data.clientKind), telemetry only: the trace's client_kind. */
    clientKind?: unknown;
  },
): void {
  const { userId, serverId, recovery } = context;
  const clientKind = isSocketClientKind(context.clientKind) ? context.clientKind : "other";

  socket.on("sync:resume", async (payload: unknown) => {
    recovery?.onResumeStarted();
    try {
      await resume(payload);
    } finally {
      recovery?.onResumeSettled();
    }
  });

  const resume = async (payload: unknown): Promise<void> => {
    // Same guard as before the horizon: older clients' payloads behave as they did.
    const { lastSeq, sinceHorizon: rawSinceHorizon, heldIds: rawHeldIds, cause: rawCause, catchUp } = (payload ?? {}) as {
      lastSeq: number;
      sinceHorizon?: unknown;
      heldIds?: unknown;
      cause?: unknown;
      catchUp?: unknown;
    };
    if (!lastSeq || lastSeq <= 0) return;
    if (!serverId) return;
    const sinceHorizon: SyncHorizon | null = rawSinceHorizon === undefined ? null : parseSyncHorizon(rawSinceHorizon);
    const sinceHorizonInvalid = rawSinceHorizon !== undefined && !sinceHorizon;
    const parsedHeldIds = rawHeldIds === undefined ? null : parseSyncHeldIds(rawHeldIds);
    const heldIdsInvalid = rawHeldIds !== undefined && !parsedHeldIds;
    // Held ids only mean something against the horizon they were held since.
    const heldIds = sinceHorizon ? parsedHeldIds ?? [] : [];

    // Time of the whole resume (plan, query, quotes, contexts) and of the
    // query alone, so a deploy's reconnect wave can be read in time, not only
    // in rows. The handler has no span: these ride on the event.
    const startedAt = performance.now();
    let queryMs: number | undefined;
    // The step a failure happened in: drizzle wraps a database error in a bare `Error`.
    let stage: "plan" | "query" | "context" | "answer" = "plan";
    // Telemetry only: a value this server does not know is left out.
    const causeAttr = rawCause === "load" || rawCause === "reconnect" ? { cause: rawCause } : {};
    // Who resumed and how heavy their statement was, to find the people a
    // slow or timed-out resume concentrates on: the exporting sinks replace
    // user_id with trace_user_id and server_id with server_id_hash. The
    // joint-id count and the main statement's time come from the read itself
    // (set even when the statement fails). last_seq against the global max
    // seq read just before the statement (max_seq_at_start; seq_gap is the
    // difference) says how far back the page arm reads. bounded_admit: what
    // made the client eligible for the bounded answer (catch_up or
    // since_horizon; absent when neither); bounded: this resume skipped the
    // page (server_channels: the gate's channel count, when it got that far).
    const syncTrace: messageService.SyncMessagesTrace = {};
    let catchUpDecision: BoundedCatchUpDecision = { bounded: false };
    const traceAttrs = () => ({
      user_id: userId,
      server_id: serverId,
      client_kind: clientKind,
      last_seq: lastSeq,
      ...(catchUpDecision.admit === undefined ? {} : { bounded_admit: catchUpDecision.admit }),
      bounded: catchUpDecision.bounded,
      ...(catchUpDecision.serverChannels === undefined ? {} : { server_channels: catchUpDecision.serverChannels }),
      ...(syncTrace.jointIdsCount === undefined ? {} : { joint_ids_count: syncTrace.jointIdsCount }),
      ...(syncTrace.statementMs === undefined ? {} : { statement_ms: syncTrace.statementMs }),
      ...(syncTrace.maxSeqAtStart === undefined
        ? {}
        : { max_seq_at_start: syncTrace.maxSeqAtStart, seq_gap: syncTrace.maxSeqAtStart - lastSeq }),
    });

    try {
      // The plan's history window, as on every other read: a Free server's
      // replay must not page through the messages its 30 days leave out.
      const historyCutoff = getHistoryCutoff(await getServerPlan(serverId));
      catchUpDecision = await decideBoundedCatchUp({ catchUp, sinceHorizon, lastSeq, serverId });
      const bounded = catchUpDecision.bounded;
      // The gate's sequence read is the trace's max seq at start (not read twice).
      if (catchUpDecision.maxSeqAtStart !== undefined) syncTrace.maxSeqAtStart = catchUpDecision.maxSeqAtStart;
      stage = "query";
      const queryStartedAt = performance.now();
      const result = await messageService.syncMessagesWithHorizon(
        lastSeq,
        undefined, // all channels
        RESUME_LIMIT,
        serverId,
        historyCutoff,
        userId,
        serverId,
        { sinceHorizon, heldIds, includeHiddenThreadRoots: true, omitPage: bounded, trace: syncTrace },
      );
      queryMs = elapsedMs(queryStartedAt);
      stage = "context";
      const missed = await attachResolvedInlineQuotesForViewer(
        await messageService.withStorageConversationContexts(result.messages),
        { serverId, userId, historyCutoff },
      );
      // Late messages sit at or below lastSeq, so the cursor never moves back.
      // Bounded: no page; the cursor goes to the largest seq the statement's
      // snapshot saw, never past it (a row below it that had not finished is
      // the next round's late arm), and hasMore asks the client to re-read.
      const currentSeq = bounded
        ? Math.max(lastSeq, result.snapshotMaxSeq ?? lastSeq)
        : missed.length > 0 ? Math.max(lastSeq, ...missed.map((m) => m.seq)) : lastSeq;
      // Only the page (seq > lastSeq) counts toward the limit.
      const pageCount = missed.filter((m) => m.seq > lastSeq).length;
      const hasMore = bounded || pageCount >= RESUME_LIMIT;
      // The late arm's reset, and always on a bounded answer: the client
      // refetches its visible scope (what the skipped page would have brought).
      const horizonReset = result.horizonReset || bounded;
      stage = "answer";
      syncResumeTotal.labels(hasMore ? "has_more" : "ok").inc();
      observeSyncResumeReplay({ pageCount, lateCount: missed.length - pageCount, horizonReset });
      recordTraceEvent("server.socket.sync_resume", {
        outcome: "ok",
        ...causeAttr,
        ...traceAttrs(),
        horizon_requested: Boolean(sinceHorizon),
        since_horizon_invalid: sinceHorizonInvalid,
        late_count: result.lateCount,
        held_ids_invalid: heldIdsInvalid,
        held_ids_count: heldIds.length,
        held_ids_skipped: result.heldSkipped,
        horizon_reset: horizonReset,
        ...(result.snapshotXidSpan === null ? {} : { snapshot_xid_span: result.snapshotXidSpan }),
        ...(bounded && result.snapshotMaxSeq !== null ? { snapshot_max_seq: result.snapshotMaxSeq } : {}),
        messages_count: missed.length,
        has_more: hasMore,
        duration_ms: elapsedMs(startedAt),
        query_ms: queryMs,
      });
      if (socket.connected) {
        socket.emit("sync:resume:response", {
          messages: await personalTimelineWireRows(missed, userId),
          currentSeq,
          hasMore,
          horizon: result.horizon,
          horizonReset,
        });
      }
    } catch (err) {
      syncResumeTotal.labels("error").inc();
      recordTraceEvent("server.socket.sync_resume", {
        outcome: "error",
        ...causeAttr,
        ...traceAttrs(),
        horizon_requested: Boolean(sinceHorizon),
        since_horizon_invalid: sinceHorizonInvalid,
        held_ids_invalid: heldIdsInvalid,
        held_ids_count: heldIds.length,
        // error_class, cause_class, sqlstate, error_code (incl. acquire_timeout),
        // constraint: from the whole cause chain, never the message.
        ...routeFailureAttrs(err),
        failed_stage: stage,
        duration_ms: elapsedMs(startedAt),
        ...(queryMs === undefined ? {} : { query_ms: queryMs }),
      });
      console.error("[Socket] sync:resume failed:", serializeErrorForLog(err));
    }
  };

  socket.on("sync:horizon", async (...args: unknown[]) => {
    // `emit("sync:horizon", ack)` or `emit("sync:horizon", {}, ack)`.
    const ack = args[args.length - 1];
    if (typeof ack !== "function") return;
    if (!serverId) {
      ack({ error: "server_required" });
      return;
    }
    try {
      // readSyncHorizon runs on the PRIMARY (getDb), never the read replica:
      // a standby's snapshot describes its replay state, not the writer's
      // in-flight transactions.
      const { horizon, snapshotXidSpan } = await readSyncHorizon();
      recordTraceEvent("server.socket.sync_horizon", {
        outcome: "ok",
        ...(snapshotXidSpan === null ? {} : { snapshot_xid_span: snapshotXidSpan }),
      });
      ack({ horizon });
    } catch (err) {
      recordTraceEvent("server.socket.sync_horizon", { outcome: "error", error_class: errorClassOf(err) });
      console.error("[Socket] sync:horizon failed:", serializeErrorForLog(err));
      ack({ error: "horizon_unavailable" });
    }
  });
}
