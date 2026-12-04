/**
 * slock.composer.mention_list — how long the chat composer's @ list takes to
 * appear, and how often it never does (Hands f157b679). A person on a small
 * server reported the list showing up only after a long wait; nothing
 * recorded that wait, so its cause could not be told apart (the channel
 * roster still loading, ranking, or no candidates at all). One event per @
 * picker opening in the chat composer (MessageInput, not the artifact
 * comment picker), when the opening ends: the list first shows, or the
 * picker closes without it ever showing.
 *
 * Fields (closed sets and numbers; no names, ids or query text):
 *   outcome          shown | closed_empty
 *   wait_ms          from the picker opening to the list showing (shown) or
 *                    to the picker closing (closed_empty), whole milliseconds
 *   candidate_count  candidates the picker had when the opening ended, capped
 *                    at MENTION_LIST_CANDIDATE_CAP
 *   scope            member_scoped (private/joint: only the channel roster
 *                    can be mentioned) | server_wide
 *   members_loaded   whether the channel roster had arrived when the picker
 *                    opened
 *   client_scheme    app (Raft Desktop) / https / http / other
 */

import { directPutClientScheme } from "./directPutFailureTrace";
import { emitWebEvent } from "./webAuthTrace";
import type { WebEventName } from "./webAuthTrace";

/** Narrowed from the registry: dropping the name there stops this compiling. */
type MentionListTraceEventName = Extract<WebEventName, "slock.composer.mention_list">;

const MENTION_LIST: MentionListTraceEventName = "slock.composer.mention_list";

export const MENTION_LIST_CANDIDATE_CAP = 1000;

type MentionListEmitter = (name: MentionListTraceEventName, attrs: Record<string, unknown>) => void;

let emitter: MentionListEmitter = emitWebEvent;

/** Test seam: observe emissions without coupling to the trace pipeline. */
export function __setMentionListEmitterForTest(next: MentionListEmitter | null): void {
  emitter = next ?? emitWebEvent;
}

export type MentionListOutcome = "shown" | "closed_empty";

export type MentionListOpening = Readonly<{
  outcome: MentionListOutcome;
  waitMs: number;
  candidateCount: number;
  memberScoped: boolean;
  membersLoaded: boolean;
}>;

function currentProtocol(): string | undefined {
  try {
    return globalThis.location?.protocol;
  } catch {
    return undefined;
  }
}

function wholeCount(value: number, cap: number): number {
  return Number.isFinite(value) ? Math.min(cap, Math.max(0, Math.round(value))) : 0;
}

export function mentionListAttrs(opening: MentionListOpening): Record<string, unknown> {
  return {
    outcome: opening.outcome,
    wait_ms: wholeCount(opening.waitMs, Number.MAX_SAFE_INTEGER),
    candidate_count: wholeCount(opening.candidateCount, MENTION_LIST_CANDIDATE_CAP),
    scope: opening.memberScoped ? "member_scoped" : "server_wide",
    members_loaded: opening.membersLoaded,
    client_scheme: directPutClientScheme(currentProtocol()),
  };
}

export function reportMentionList(opening: MentionListOpening): void {
  try {
    emitter(MENTION_LIST, mentionListAttrs(opening));
  } catch {
    // Telemetry must never be able to break the composer.
  }
}
