// Worker v1: what one Worker's session is doing (moved from workerHost.ts's
// HostedWorker): its turns (`turn_started` / `turn_ended` on its timeline),
// its open tool calls and the `doing` its row and `raft worker list` show,
// its token totals, and its quiet watch (`quiet` / `active`). It reads its
// session's events (`noteActivity`) and tells the WorkerHost through a
// timeline port: the events, traces and row changes go out there.

import { foldAgentOneLineText, WORKER_EVENT_IDS_MAX, WORKER_TOOL_NAME_PATTERN, type WorkerEventData, type WorkerEventKind } from "@botiverse/raft-shared";
import type { WorkerDeliveryQueue } from "./workerDeliveryQueue";
import type { WorkerInfo } from "./workerHost";
import { turnTokens } from "./workerLaunchConfig";
import { WorkerQuietWatch } from "./workerQuiet";

/** A Server message id as a timeline event names it (a uuid today); anything else (the parent's own sends to its Worker) is left out. */
export const MESSAGE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

/** Its token totals: the session's (`usage.total`) when reported, else its root path's (`usage.tokens`). */
export type WorkerTokens = { scope: "session" | "root"; input: number; output: number; cacheRead?: number; cacheWrite?: number };

/** What a Worker's activity tells, and reads of, its WorkerHost: the Worker's own timeline, traces and row. */
export interface WorkerTimelinePort {
  /** One event on its timeline (a failure never touches the Worker). */
  emit<K extends WorkerEventKind>(kind: K, data: WorkerEventData<K>): void;
  trace(name: string, attrs: Record<string, unknown>): void;
  /** The Workers panel's rows changed. */
  changed(): void;
  now(): number;
  /** Its end began (set once, by whatever ends it first). */
  ending(): boolean;
  /** Its row: `state` is read, `doing` written. */
  info(): WorkerInfo;
  /** What its session was handed (the inputs a turn carries). */
  deliveries(): WorkerDeliveryQueue;
}

/** The first words of a line, at most `words` and ~40 characters, for `raft worker list`. */
function fewWords(text: string, words = 6): string {
  // Every line separator, not `\s` alone (it misses U+001C to U+001E and U+0085): the shared one-line fold.
  const folded = foldAgentOneLineText(text);
  let out = folded.split(" ").slice(0, words).join(" ");
  if (out.length > 40) out = `${out.slice(0, 39).trimEnd()}…`;
  return out.replace(/[.:;,]+$/u, "");
}

export class WorkerActivity {
  /** The assistant text of its current turn so far (its last line is what it is doing). */
  turnText = "";
  /** Its token totals so far, for `daemon.worker.ended`: the session's (`usage.total`) when reported, else its root path's (`usage.tokens`). */
  tokens: WorkerTokens | null = null;
  /** When its current turn started (its session's `turn_started`), for the hand-back line. */
  turnStartedAt: number | null = null;
  // Observability (workerEventLog.ts): its timeline's facts.
  /** The running turn (its session's `turn_started` to `turn_ended`), null between turns. */
  turn: { n: number; startedAt: number; toolCalls: number; sent: string[]; tokensAtStart: WorkerTokens | null } | null = null;
  /** Turns started so far. */
  turns = 0;
  /** Tool calls of the running turn not ended yet, by call id: their names. */
  openTools = new Map<string, string>();
  /** When its runtime last did anything, and whether its running turn went quiet. */
  quietWatch: WorkerQuietWatch | null = null;
  /** What it was doing when its turn went quiet (`active` says the same). */
  quietState: { doing: "model" | "tool"; tool?: string } | null = null;

  constructor(private readonly port: WorkerTimelinePort) {}

  /** What it is doing, as its row says it. */
  doingOf(): "starting" | "model" | "tool" | "idle" {
    if (this.port.info().state === "starting") return "starting";
    if (!this.turn) return "idle";
    return this.openTools.size > 0 ? "tool" : "model";
  }

  /** The open tool call's name (the latest one), when it reads as a name. */
  toolOf(): string | null {
    const tool = [...this.openTools.values()].pop();
    return tool && WORKER_TOOL_NAME_PATTERN.test(tool) ? tool : null;
  }

  /** Starts its quiet watch (`quietAfterMs`: the host's, when it sets one). */
  watchQuiet(quietAfterMs: number | undefined): void {
    this.quietWatch = new WorkerQuietWatch({
      ...(quietAfterMs !== undefined ? { afterMs: quietAfterMs } : {}),
      now: () => this.port.now(),
      onQuiet: (sinceMs) => {
        if (this.port.ending()) return false;
        const doing = this.openTools.size > 0 ? "tool" as const : "model" as const;
        const tool = doing === "tool" ? this.toolOf() : null;
        this.quietState = { doing, ...(tool ? { tool } : {}) };
        this.port.trace("daemon.worker.quiet", { doing, quiet_ms: Math.max(0, this.port.now() - sinceMs) });
        this.port.emit("quiet", { ...this.quietState, quietSinceAt: new Date(sinceMs).toISOString() });
        return true;
      },
      onActive: (sinceMs) => {
        if (this.port.ending()) return;
        const state = this.quietState ?? { doing: "model" as const };
        this.quietState = null;
        this.port.trace("daemon.worker.active", { doing: state.doing, quiet_ms: Math.max(0, this.port.now() - sinceMs) });
        this.port.emit("active", { ...state, quietSinceAt: new Date(sinceMs).toISOString() });
      },
    });
  }

  /**
   * What `raft worker list` says it is doing, from its session's own events:
   * its last tool call (`running <its first words>`), else the last line of
   * what it is saying in this turn, a few words of either.
   */
  noteActivity(event: { kind: string; tool?: unknown; input?: unknown; text?: unknown; usage?: unknown; callId?: unknown; outcome?: unknown }): void {
    // Its running token totals. OAR's `usage.total` is the whole session's (sub-agents included; Claude reports it);
    // `usage.tokens` is this root agent path's only (the Worker reads root events), so it is kept apart as `root`.
    if (event.kind === "usage") {
      type Totals = { input?: unknown; output?: unknown; cacheRead?: unknown; cacheWrite?: unknown };
      const usage = event.usage as { tokens?: Totals; total?: Totals } | undefined;
      const valid = (totals: Totals | undefined): totals is Totals & { input: number; output: number } => totals !== undefined && typeof totals.input === "number" && typeof totals.output === "number";
      const scope = valid(usage?.total) ? "session" : valid(usage?.tokens) ? "root" : null;
      const tokens = scope === "session" ? usage!.total! : scope === "root" ? usage!.tokens! : null;
      if (scope && tokens && valid(tokens) && !(scope === "root" && this.tokens?.scope === "session")) {
        this.tokens = {
          scope,
          input: tokens.input,
          output: tokens.output,
          ...(typeof tokens.cacheRead === "number" ? { cacheRead: tokens.cacheRead } : {}),
          ...(typeof tokens.cacheWrite === "number" ? { cacheWrite: tokens.cacheWrite } : {}),
        };
      }
    }
    if (event.kind === "turn_started") {
      this.turnText = "";
      this.turnStartedAt = this.port.now();
      this.turnStarted();
    }
    if (event.kind === "turn_ended") this.turnEnded(event.outcome);
    if (event.kind === "tool_call_ended" && typeof event.callId === "string") this.openTools.delete(event.callId);
    if (event.kind === "text_delta" && typeof event.text === "string") {
      this.turnText = (this.turnText + event.text).slice(-2_000);
      const line = this.turnText.split("\n").map((each) => each.trim()).filter(Boolean).pop();
      if (line) this.port.info().doing = fewWords(line);
    }
    if (event.kind === "tool_call_started") {
      if (this.turn) this.turn.toolCalls += 1;
      if (typeof event.callId === "string") this.openTools.set(event.callId, typeof event.tool === "string" ? event.tool : "");
      const what = typeof event.input === "string" && event.input.trim() ? event.input : typeof event.tool === "string" ? event.tool : "";
      if (what) this.port.info().doing = `running ${fewWords(what, 4)}`;
      this.turnText = "";
    }
  }

  /** Its session started a turn: `turn_started`, with the messages that input carried. */
  private turnStarted(): void {
    const deliveries = this.port.deliveries();
    const inputs = [...deliveries.inFlight, ...deliveries.inTurn]
      .filter((delivery) => !delivery.fromParent)
      .map((delivery) => delivery.message.message_id)
      .filter((id): id is string => typeof id === "string" && MESSAGE_ID_PATTERN.test(id));
    this.turns += 1;
    this.turn = { n: this.turns, startedAt: this.port.now(), toolCalls: 0, sent: [], tokensAtStart: this.tokens ? { ...this.tokens } : null };
    this.openTools.clear();
    this.quietWatch?.setTurnOpen(true);
    this.port.emit("turn_started", { turn: this.turn.n, inputs: [...new Set(inputs)].slice(0, WORKER_EVENT_IDS_MAX) });
    this.port.changed();
  }

  /** Its session's turn ended: `turn_ended`, with how long, its tool calls, what it sent and spent. */
  private turnEnded(outcome: unknown): void {
    const turn = this.turn;
    this.turn = null;
    this.openTools.clear();
    this.quietWatch?.setTurnOpen(false);
    if (!turn) return;
    const kind = (outcome as { kind?: unknown } | undefined)?.kind;
    const tokens = turnTokens(turn.tokensAtStart, this.tokens);
    this.port.emit("turn_ended", {
      turn: turn.n,
      outcome: kind === "failed" ? "failed" : kind === "aborted" ? "interrupted" : "completed",
      durationMs: Math.max(0, Math.round(this.port.now() - turn.startedAt)),
      toolCalls: turn.toolCalls,
      sent: turn.sent,
      ...(tokens ? { tokens } : {}),
    });
    this.port.changed();
  }
}
