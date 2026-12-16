// Zero-dependency Worker v1 timing & state constants shared by the web app,
// daemon, server, and CLI. Kept in a leaf module so web callers do not pull
// `workerEvents.ts` Zod schemas or `agentText/workerCli.ts` CLI formatters
// into the initial bundle.

/** A running turn with no runtime event this long is quiet (`quiet`; the next event writes `active`). */
export const WORKER_QUIET_AFTER_MS = 10 * 60_000;
/** A person's message unanswered this long is `human_waiting` (the hand-back's wait). */
export const WORKER_HUMAN_WAITING_AFTER_MS = 2 * 60_000;
/** A person's message nobody answered in this long is settled `expired_24h`. */
export const WORKER_WAITING_EXPIRES_MS = 24 * 60 * 60_000;

/** The web's socket event (to the conversation's channel room) and the read's answer: who handles this conversation now. */
export const CONVERSATION_WORKER_STATE_SOCKET_EVENT = "conversation:worker:state";

export const CONVERSATION_WORKER_STATES = ["handling", "stalled", "waiting", "handed_back", "none"] as const;
export type ConversationWorkerStateKind = (typeof CONVERSATION_WORKER_STATES)[number];

/**
 * `progress` is the Worker's latest line for its parent: it does not wake the
 * parent, and a new one replaces the one before (one per Worker). The others
 * are inbox items that wake the parent. `delivered` (#31): something is ready
 * for the parent to take now (a commit to merge, a file); each is its own
 * item, never replaced, and no answer is expected. `heads_up` (#39): the same
 * mechanism, for something that affects more than the Worker's own work (a
 * broken main branch, an environment failing for everyone). Appended, never
 * reordered: the Server's `reported.reportKind` is this same enum.
 */
export const WORKER_REPORT_KINDS = ["out_of_scope", "needs_decision", "needs_parent", "progress", "delivered", "heads_up"] as const;
export type WorkerReportKind = (typeof WORKER_REPORT_KINDS)[number];
