import { recordTraceEvent } from "../tracing/semanticTrace";
import type { HistoryRefusalReason } from "./historyReplicaError";
import { Counter, Gauge, Histogram } from "prom-client";
import { register } from "../metrics";

export const historyProbePublications = new Counter({
  name: "slock_db_history_probe_publications_total",
  help: "Primary probe votes by probe and Redis publication outcome",
  registers: [register],
  labelNames: ["probe", "publication"] as const,
});

export const historyReplayRefusals = new Counter({
  name: "slock_db_history_replay_refusals_total",
  help: "History requests refused because recovery state, WAL or commit evidence was insufficient",
  registers: [register],
});

export const historyPrimaryBorrows = new Histogram({
  name: "slock_db_history_request_primary_borrows",
  help: "Physical primary pool borrow calls per degraded channel history request",
  registers: [register],
  buckets: [0, 1, 2],
});

const decisions = new Counter({
  name: "slock_db_history_decisions_total",
  help: "Channel history source decisions by outcome",
  registers: [register],
  labelNames: ["outcome", "reason"] as const,
});

const votes = new Gauge({
  name: "slock_db_history_votes",
  help: "Fresh votes at the last channel history decision (-1 when unknown)",
  registers: [register],
  labelNames: ["state"] as const,
});

const voteReadTime = new Gauge({ name: "slock_db_history_votes_read_timestamp_seconds",
  help: "Last successful fleet vote read in Unix seconds", registers: [register] });
const replayGap = new Gauge({ name: "slock_db_history_replay_gap_ms",
  help: "Latest measured primary watermark minus replica replay timestamp in milliseconds", registers: [register] });
const duration = new Histogram({ name: "slock_db_history_request_duration_seconds",
  help: "Degraded history request duration including admission and transaction settlement",
  labelNames: ["outcome"] as const, registers: [register] });

export function recordVoteRead(healthy: number, unavailable: number, desired: number) {
  votes.set({ state: "healthy" }, healthy);
  votes.set({ state: "unavailable" }, unavailable);
  votes.set({ state: "desired" }, desired);
  voteReadTime.set(Date.now() / 1000);
}

let servingReplica = false;
export function recordHistoryDecision(outcome: "normal" | "replica" | "503",
  reason: HistoryRefusalReason | "normal" | "eligible", healthy: number, unavailable: number,
  desired: number, replayGapMs: number | null, seconds?: number) {
  decisions.inc({ outcome, reason });
  if (seconds !== undefined) duration.observe({ outcome }, seconds);
  if (replayGapMs !== null) replayGap.set(replayGapMs);
  if (servingReplica !== (outcome === "replica")) {
    servingReplica = outcome === "replica";
    recordTraceEvent("server.db.history_replica.transition", {
      serving_replica: servingReplica, healthy, unavailable, desired, reason,
      ...(replayGapMs === null ? {} : { replay_gap_ms: replayGapMs }),
    });
  }
}
