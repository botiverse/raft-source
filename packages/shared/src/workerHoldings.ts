// #22: a Worker that holds zero, one or several conversations
// (docs/contracts/worker-holdings.md). The parent starts a Worker, then hands
// it conversations (`raft worker delegate`) and takes them back
// (`undelegate`). A conversation it holds is a *holding*: `full` (delegated:
// its messages go to the Worker, one Worker per conversation) or `post`
// (`--post-only`, today's `--also`: the Worker may post there; it stays the
// parent's).
//
// Everything here is additive. A daemon and a server that both advertise the
// capabilities below may use a Worker with no conversation, or with more than
// one; otherwise the daemon refuses those (`workerHoldingsGate`) and every
// shape stays the single-conversation one an older reader knows.

/** At most this many delegated (`full`) conversations per Worker (design §5). */
export const WORKER_HOLDINGS_FULL_MAX = 5;
/** At most this many post-only conversations per Worker (design §5; today's `--also` cap). */
export const WORKER_HOLDINGS_POST_MAX = 5;
/** All of a Worker's holdings, as a snapshot row or an answer lists them. */
export const WORKER_HOLDINGS_MAX = WORKER_HOLDINGS_FULL_MAX + WORKER_HOLDINGS_POST_MAX;

/**
 * The daemon reads Workers as holdings: it may send a snapshot row's
 * `conversations`, the `delegated` / `undelegated` events, and answer
 * `/worker/delegate` and `/worker/undelegate`, to a server that advertises
 * SERVER_CAPABILITY_WORKER_HOLDINGS_V1. In the daemon's `ready` from #22 part
 * 6, with the routes (a capability says this side does it). A server fills an
 * end report's `objects` only for such a daemon.
 */
export const DAEMON_CAPABILITY_WORKER_HOLDINGS = "agent:worker-holdings";
/**
 * The server stores and shows a Worker's holdings: a snapshot row's
 * `conversations` and the `delegated` / `undelegated` events. In
 * `machine:context`, from #22 part 5 (its parses accept both shapes from part
 * 4, without advertising this). Without it the daemon sends neither, and
 * refuses a Worker with no conversation or a second one (`workerHoldingsGate`).
 */
export const SERVER_CAPABILITY_WORKER_HOLDINGS_V1 = "machine:worker-holdings-v1";

/**
 * What the daemon is asked to do that needs both sides to read holdings:
 * start a Worker with no conversation, or hand a conversation to a Worker
 * that already holds one (a second delegate, full or post-only). A start
 * with one conversation, and the first delegate to an empty Worker (whose
 * start was already allowed), never need it.
 */
export type WorkerHoldingsAction =
  | { kind: "start_empty" }
  | { kind: "delegate"; /** What the Worker holds now (full and post-only). */ held: number };

/** Which side must be upgraded first (`daemon`: this Computer; `server`: its Raft server). */
export type WorkerHoldingsGate = { ok: true } | { ok: false; upgrade: "daemon" | "server" | "both" };

/**
 * The daemon's check before a start with no conversation or a second
 * delegate (design §9.2): both sides must advertise their holdings
 * capability, else it is refused, naming the side that needs upgrading.
 */
export function workerHoldingsGate(
  action: WorkerHoldingsAction,
  capabilities: { daemon: readonly string[]; server: readonly string[] },
): WorkerHoldingsGate {
  const needed = action.kind === "start_empty" || action.held > 0;
  if (!needed) return { ok: true };
  const daemon = capabilities.daemon.includes(DAEMON_CAPABILITY_WORKER_HOLDINGS);
  const server = capabilities.server.includes(SERVER_CAPABILITY_WORKER_HOLDINGS_V1);
  if (daemon && server) return { ok: true };
  return { ok: false, upgrade: !daemon && !server ? "both" : !daemon ? "daemon" : "server" };
}
