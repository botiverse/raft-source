import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { IntlShape } from "react-intl";
import { WORKERS_SNAPSHOT_STALE_MS } from "@botiverse/raft-shared";
import type { AgentWorkersChangedEvent, WorkerStopOutcome, WorkerTimelineResponse, WorkersReadResponse, WorkersReadRow, WorkersRecentResponse, WorkersSnapshotComputer } from "@botiverse/raft-shared";
import api from "../../api/client";
import { showToast } from "../toastBridge";
import { getSocket } from "../../api/socket";
import { startVisiblePoll } from "../../utils/visiblePoll";

/**
 * Worker v1: an agent's Workers in its Workers panel
 * (docs/contracts/worker-snapshot.md). The rows come from the server's copy
 * of the Computer's last snapshot (`GET /api/agents/:id/workers`). When they
 * are read:
 *
 * - when the hook starts, when the Workers view is opened (the view switch
 *   calls `refresh`), when the page is visible again, and on a socket
 *   reconnect (a nudge is not replayed);
 * - on a nudge (`agent:workers:changed`), which the server sends only when
 *   the agent's rows changed: read again unless its digest is the one the
 *   last read already has (each read carries the server's digest of the
 *   agent's rows, the same one the nudge names, so a late or repeated nudge
 *   costs nothing);
 * - while the Workers view is open on screen and shows Worker rows, every
 *   WORKERS_PANEL_REREAD_MS (Tenny): with no nudge on a heartbeat, this is
 *   what keeps the rows' age honest.
 *
 * Stale: the server's word from the latest read (no snapshot within
 * WORKERS_SNAPSHOT_STALE_MS by its clock), held until newer data arrives; and,
 * should the reads themselves stop answering, rows older than
 * WORKERS_SNAPSHOT_STALE_MS + WORKERS_PANEL_REREAD_MS here. A snapshot can be
 * up to a heartbeat old when read, so aging it here from 30 s would call live
 * rows stale between two reads. Stale rows say how old they are and offer no
 * Stop.
 */

/** `agent:workers:changed`'s payload, or null for anything else. */
function workersChangedEvent(data: unknown): AgentWorkersChangedEvent | null {
  if (!data || typeof data !== "object") return null;
  const { agentId, digest, receivedAt } = data as Record<string, unknown>;
  return typeof agentId === "string" && typeof digest === "string" && typeof receivedAt === "string" ? { agentId, digest, receivedAt } : null;
}

/** How often an open panel re-judges its rows' age. */
const FRESHNESS_TICK_MS = 5_000;
/** While the Workers view is open on screen with Worker rows: a read this often. */
export const WORKERS_PANEL_REREAD_MS = 30_000;
/** After a Stop, the next read: the Computer's fresh snapshot can reach the server after the Stop's answer. */
const AFTER_STOP_READ_MS = 3_000;

export interface AgentWorkersView {
  /** `loading` until the first answer; `unknown`: no snapshot (an offline or older Computer, or none yet). */
  status: "loading" | "unknown" | "known";
  workers: readonly WorkersReadRow[];
  /** The agent's Workers the server's snapshot caps dropped (not in `workers`): "N more not shown". 0 from an older server. */
  omitted: number;
  /** When this tab took the latest read (the server's `inToolForMs` is as of then). */
  readAtMs: number;
  /** When the server received the rows' snapshot, on this tab's clock (from the server's age at the latest read). */
  receivedAtMs: number | null;
  stale: boolean;
  /** Now, as of the latest read or freshness tick (for ages). */
  nowMs: number;
  /** The Workers' Computer (cores, load), when the server gave it to this viewer (worker-observed-v1, `viewMachines`). */
  computer?: WorkersSnapshotComputer;
  /** A Stop went through: the row goes at once, and the rows are read again shortly. */
  markStopped: (worker: string) => void;
  /** Read now (the Workers view was opened: its rows may have aged while another view was shown). */
  refresh: () => Promise<void>;
}

interface ReadState {
  answer: WorkersReadResponse | null;
  /** When the snapshot was received, on this tab's clock. */
  receivedAtMs: number | null;
  /** When this tab took the answer (moves `nowMs` with every read). */
  readAtMs: number;
  /** Workers stopped here since the read. */
  stopped: ReadonlySet<string>;
}

const initialRead = (): ReadState => ({ answer: null, receivedAtMs: null, readAtMs: 0, stopped: new Set() });

/** `panelOpen`: the Workers view is the one shown (its rows are on screen when the page is visible). */
export function useAgentWorkers(agentId: string, enabled: boolean, panelOpen = false): AgentWorkersView {
  const [read, setRead] = useState<ReadState>(initialRead);
  const [tickMs, setTickMs] = useState(() => Date.now());
  const readSeq = useRef(0);
  const lastDigest = useRef<string | null>(null);
  const afterStopTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const refresh = useCallback(async () => {
    if (!enabled) return;
    const seq = ++readSeq.current;
    const startedAtMs = Date.now();
    let next: ReadState;
    try {
      const { data } = await api.get<WorkersReadResponse>(`/agents/${agentId}/workers`);
      if (seq !== readSeq.current) return;
      if (data?.status === "known") {
        lastDigest.current = data.digest;
        next = { answer: data, receivedAtMs: startedAtMs - Math.max(0, data.ageMs), readAtMs: Date.now(), stopped: new Set() };
      } else {
        lastDigest.current = null;
        next = { answer: { status: "unknown" }, receivedAtMs: null, readAtMs: Date.now(), stopped: new Set() };
      }
    } catch {
      if (seq !== readSeq.current) return;
      lastDigest.current = null;
      next = { answer: { status: "unknown" }, receivedAtMs: null, readAtMs: Date.now(), stopped: new Set() };
    }
    setRead(next);
  }, [agentId, enabled]);

  // Another agent, or the flag changed: nothing of the last one's is kept (its answer, digest, a pending read).
  useEffect(() => () => {
    readSeq.current += 1;
    lastDigest.current = null;
    if (afterStopTimer.current) clearTimeout(afterStopTimer.current);
    afterStopTimer.current = null;
    setRead(initialRead());
  }, [agentId, enabled]);

  // Read on start, and when the page is visible again.
  useEffect(() => {
    if (!enabled) return;
    void refresh();
    const onVisible = () => { if (document.visibilityState === "visible") void refresh(); };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [enabled, refresh]);

  // The nudge (subscribed here, as the activity log's live reload is), and a reconnect.
  useEffect(() => {
    if (!enabled) return;
    const socket = getSocket();
    const onNudge = (data: unknown) => {
      const event = workersChangedEvent(data);
      if (!event || event.agentId !== agentId || event.digest === lastDigest.current) return;
      void refresh();
    };
    const onConnect = () => { void refresh(); };
    socket.on("agent:workers:changed", onNudge);
    socket.on("connect", onConnect);
    return () => {
      socket.off("agent:workers:changed", onNudge);
      socket.off("connect", onConnect);
    };
  }, [agentId, enabled, refresh]);

  // Open on screen with Worker rows (or "N more not shown" alone): read every 30 s while the page is visible.
  const showsRows = read.answer?.status === "known" && (read.answer.workers.length > 0 || (read.answer.omitted ?? 0) > 0);
  useEffect(() => {
    if (!enabled || !panelOpen || !showsRows) return;
    return startVisiblePoll(() => void refresh(), { intervalMs: WORKERS_PANEL_REREAD_MS });
  }, [enabled, panelOpen, refresh, showsRows]);

  // The rows' age is judged again every few seconds.
  useEffect(() => {
    if (!enabled) return;
    const tick = setInterval(() => setTickMs(Date.now()), FRESHNESS_TICK_MS);
    return () => clearInterval(tick);
  }, [enabled]);

  const markStopped = useCallback((worker: string) => {
    setRead((prev) => ({ ...prev, stopped: new Set(prev.stopped).add(worker) }));
    if (afterStopTimer.current) clearTimeout(afterStopTimer.current);
    afterStopTimer.current = setTimeout(() => {
      afterStopTimer.current = null;
      void refresh();
    }, AFTER_STOP_READ_MS);
  }, [refresh]);

  return useMemo(() => {
    const { answer, receivedAtMs, readAtMs, stopped } = read;
    const nowMs = Math.max(tickMs, readAtMs);
    const known = answer?.status === "known" ? answer : null;
    const workers = known ? known.workers.filter((row) => !stopped.has(row.worker)) : [];
    const stale = known !== null && (known.stale || (receivedAtMs !== null && nowMs - receivedAtMs > WORKERS_SNAPSHOT_STALE_MS + WORKERS_PANEL_REREAD_MS));
    return {
      status: answer === null ? "loading" : answer.status,
      workers,
      omitted: Math.max(0, known?.omitted ?? 0),
      readAtMs,
      receivedAtMs,
      stale,
      nowMs,
      ...(known?.computer ? { computer: known.computer } : {}),
      markStopped,
      refresh,
    };
  }, [markStopped, read, refresh, tickMs]);
}

/** Why a Stop was refused (409), as the server names it. */
const REFUSAL_MESSAGE_IDS = {
  computer_offline: "agent.detail.stopTurn.computerOffline",
  workers_snapshot_stale: "activity.workers.stop.stale",
  computer_upgrade_required: "activity.workers.stop.upgradeRequired",
} as const;

function refusalCode(error: unknown): keyof typeof REFUSAL_MESSAGE_IDS | null {
  const code = (error as { response?: { data?: { code?: unknown } } } | null)?.response?.data?.code;
  return typeof code === "string" && code in REFUSAL_MESSAGE_IDS ? code as keyof typeof REFUSAL_MESSAGE_IDS : null;
}

export async function stopWorker(agentId: string, worker: string): Promise<WorkerStopOutcome> {
  const { data } = await api.post(`/agents/${agentId}/workers/${encodeURIComponent(worker)}/stop`);
  return (data as { outcome?: string }).outcome === "stopped" ? "stopped" : "not_found";
}

/**
 * Stop one Worker (after the panel's confirmation) and say what happened in
 * one short toast, as a sub-agent's Stop does: Retry on a plain failure (the
 * Stop is idempotent). `onStopped` once the Worker is no longer running,
 * whether the first try or a Retry got there. True when it is.
 */
/** #22: the conversations a live row's Worker holds in full (today's rows: their one `object`; one that holds nothing: none). */
export function workerRowFullObjects(row: { object?: string; conversations?: ReadonlyArray<{ mode: "full" | "post"; object: string }> }): string[] {
  if (row.conversations) return row.conversations.flatMap((holding) => (holding.mode === "full" ? [holding.object] : []));
  return row.object !== undefined ? [row.object] : [];
}

export async function stopWorkerWithFeedback(
  /**
   * `objects`: what it holds in full (#22: none, one or several), `objectList`
   * the same as the locale lists them; `object` alone: its one conversation.
   */
  input: { agentId: string; worker: string; object?: string; objects?: readonly string[]; objectList?: string; parentHandle: string; onStopped?: (worker: string) => void },
  formatMessage: IntlShape["formatMessage"],
): Promise<boolean> {
  const objects = input.objects ?? (input.object !== undefined ? [input.object] : []);
  try {
    const outcome = await stopWorker(input.agentId, input.worker);
    // The Retry of a failed Stop gets here too: the row goes either way.
    input.onStopped?.(input.worker);
    showToast(outcome === "stopped"
      ? { title: objects.length === 0
        ? formatMessage({ id: "activity.workers.stop.stoppedNone" }, { worker: input.worker })
        : objects.length === 1
          ? formatMessage({ id: "activity.workers.stop.stopped" }, { worker: input.worker, object: objects[0], parent: input.parentHandle })
          : formatMessage({ id: "activity.workers.stop.stoppedMany" }, { worker: input.worker, objects: input.objectList ?? objects.join(", "), parent: input.parentHandle }), type: "success" }
      : { title: formatMessage({ id: "activity.workers.stop.notRunning" }, { worker: input.worker }), type: "info" });
    return true;
  } catch (error) {
    const refusal = refusalCode(error);
    if (refusal) {
      showToast({ title: formatMessage({ id: REFUSAL_MESSAGE_IDS[refusal] }), type: "error" });
      return false;
    }
    showToast({
      title: formatMessage({ id: "activity.workers.stop.failed" }, { worker: input.worker }),
      type: "error",
      actionProps: {
        children: formatMessage({ id: "agent.detail.stopTurn.retry" }),
        onClick: () => { void stopWorkerWithFeedback(input, formatMessage); },
      },
    });
    return false;
  }
}

/** One Worker launch of the last 7 days (`GET /api/agents/:id/workers/recent`). */
export type RecentWorker = WorkersRecentResponse["workers"][number];

/**
 * Worker observability (step 4): the agent's Worker launches of the last 7
 * days, read when the Workers view is open and again whenever its live rows
 * change (a Worker that ended moves here). Null until the first answer; a
 * failed read is an empty list (the group is left out).
 */
export function useRecentWorkers(agentId: string, enabled: boolean, liveDigest: string): readonly RecentWorker[] | null {
  const [answer, setAnswer] = useState<{ agentId: string; workers: readonly RecentWorker[] } | null>(null);
  // A live row that went away: its `ended` can reach the server after the snapshot that dropped it, so read once more shortly.
  const [afterEnd, setAfterEnd] = useState(0);
  const lastLive = useRef<{ agentId: string; launches: readonly string[] } | null>(null);
  useEffect(() => {
    const launches = liveDigest ? liveDigest.split(",") : [];
    const previous = lastLive.current?.agentId === agentId ? lastLive.current.launches : [];
    lastLive.current = { agentId, launches };
    if (!enabled || !previous.some((launch) => !launches.includes(launch))) return;
    const timer = setTimeout(() => setAfterEnd((count) => count + 1), AFTER_STOP_READ_MS);
    return () => clearTimeout(timer);
  }, [agentId, enabled, liveDigest]);
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    api.get<WorkersRecentResponse>(`/agents/${agentId}/workers/recent`, { params: { days: 7 } })
      .then(({ data }) => { if (live) setAnswer({ agentId, workers: data?.workers ?? [] }); })
      .catch(() => { if (live) setAnswer({ agentId, workers: [] }); });
    return () => { live = false; };
  }, [afterEnd, agentId, enabled, liveDigest]);
  return enabled && answer?.agentId === agentId ? answer.workers : null;
}

export type WorkerTimelineState =
  | { status: "loading" }
  | { status: "unavailable" }
  | { status: "loaded"; events: WorkerTimelineResponse["events"] };

/**
 * One launch's timeline (`GET /api/agents/:id/workers/:launchId/timeline`),
 * read when it is opened and again whenever `refreshKey` changes (its live
 * row moved on, or it ended); the events shown stay until the new ones come.
 * 404 (gone, or not the viewer's to read) is unavailable.
 */
export function useWorkerTimeline(agentId: string, launchId: string, refreshKey = ""): WorkerTimelineState {
  const [state, setState] = useState<{ key: string; value: WorkerTimelineState } | null>(null);
  const key = `${agentId}\n${launchId}`;
  useEffect(() => {
    let live = true;
    api.get<WorkerTimelineResponse>(`/agents/${agentId}/workers/${encodeURIComponent(launchId)}/timeline`)
      .then(({ data }) => { if (live) setState({ key, value: { status: "loaded", events: data?.events ?? [] } }); })
      .catch(() => { if (live) setState((previous) => (previous?.key === key && previous.value.status === "loaded" ? previous : { key, value: { status: "unavailable" } })); });
    return () => { live = false; };
  }, [agentId, key, launchId, refreshKey]);
  return state?.key === key ? state.value : { status: "loading" };
}

/** The launch a timeline is opened for. */
export interface OpenWorkerTimeline {
  launchId: string;
  worker: string;
  /** #22: absent for a Worker that holds no conversation. */
  object?: string;
}

/**
 * The Workers panel's recent launches and the timeline it has open: the
 * launches are read again whenever the live rows change (one that ended
 * moves there).
 */
export function useWorkersPanelTimeline(agentId: string, view: AgentWorkersView) {
  const liveKey = view.workers.map((row) => row.launchId ?? row.worker).join(",");
  const recent = useRecentWorkers(agentId, true, liveKey);
  const [timeline, setTimeline] = useState<OpenWorkerTimeline | null>(null);
  const openLive = useCallback((row: AgentWorkersView["workers"][number]) => {
    if (row.launchId) setTimeline({ launchId: row.launchId, worker: row.worker, ...(row.object !== undefined ? { object: row.object } : {}) });
  }, []);
  const close = useCallback(() => setTimeline(null), []);
  // The open launch's live row (while it runs) and recent row (once it ended).
  const live = timeline ? view.workers.find((row) => row.launchId === timeline.launchId) ?? null : null;
  const ended = timeline ? recent?.find((row) => row.launchId === timeline.launchId && Boolean(row.endedAt)) ?? null : null;
  // The timeline is read again when its live row moves on, when the row goes, and when its end is known.
  const refreshKey = live
    ? [live.state, live.lastEventAt, live.doing, live.tool, live.queued, live.progress?.at, live.oldestWaitingAt].join("|")
    : `ended:${ended?.endedAt ?? "pending"}`;
  return { recent, timeline, live, ended, refreshKey, open: setTimeline, openLive, close };
}

