// #154: what `messages.sent_by_worker_launch_id` says about who wrote an
// agent's post. The column means "not written by the agent's main session":
// null for a post the agent's session wrote (the only kind that is a send-hold
// baseline), else a Worker launch id (a Worker posting with its parent's
// credential, Worker v1) or `no-session:<launch id>` (a `raft proc` job's post
// while its agent had no session). This module is the only place that writes
// or reads the `no-session:` form; a reader asking "did a Worker send this"
// uses messagePostOriginOf, never a null check.
import { isWorkerLaunchId } from "@botiverse/raft-shared";

const NO_SESSION_POST_PREFIX = "no-session:";

export type MessagePostOrigin =
  /** Written by the agent's main session (the column is null). */
  | { kind: "main_session" }
  /** Posted by a Worker of the agent, with its parent's credential. */
  | { kind: "worker"; launchId: string }
  /** Posted by a `raft proc` job while the agent had no session (`launchId`: the ended launch's, or null when unknown). */
  | { kind: "no_session"; launchId: string | null }
  /** A value neither form matches (written by no current code). */
  | { kind: "unknown"; value: string };

/** The column's value for a `raft proc` job's post while its agent has no session. */
export function noSessionPostMark(launchId: string | null): string {
  return `${NO_SESSION_POST_PREFIX}${(launchId ?? "unknown").slice(0, 180)}`;
}

/** Who wrote the post, from the column's value. */
export function messagePostOriginOf(sentByWorkerLaunchId: string | null | undefined): MessagePostOrigin {
  if (!sentByWorkerLaunchId) return { kind: "main_session" };
  if (sentByWorkerLaunchId.startsWith(NO_SESSION_POST_PREFIX)) {
    const launchId = sentByWorkerLaunchId.slice(NO_SESSION_POST_PREFIX.length);
    return { kind: "no_session", launchId: launchId && launchId !== "unknown" ? launchId : null };
  }
  if (isWorkerLaunchId(sentByWorkerLaunchId)) return { kind: "worker", launchId: sentByWorkerLaunchId };
  return { kind: "unknown", value: sentByWorkerLaunchId };
}
