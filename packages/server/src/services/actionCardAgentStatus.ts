// An action card's state as its agent reads it, in words (#wg-ax:#56): what
// `raft action list` / `raft action view` print and the one line `raft
// message read` puts under a card. Pure: it reads only the card's metadata
// as the agent may read it (withoutAgentHiddenActionCardSpec, after
// servedActionCardMetadata), never the stored row. A request card's end
// words are its result reply's (replyToPreparer, #16615).

import type { AgentMessageActionCardStatus, PreparedRequestOutcome } from "@botiverse/raft-shared";

/** How the card ended, in a word or two the agent reads before its sentence (never the outcome's enum). */
export function preparedRequestOutcomeWord(outcome: PreparedRequestOutcome): string {
  switch (outcome) {
    case "success": return "done";
    case "refused": return "still open";
    case "unknown": return "may have run";
    case "changed_since_prepared": return "can't be carried out";
    case "declined": return "declined";
    case "expired": return "expired";
    case "withdrawn": return "withdrawn";
  }
}

export function preparedRequestOutcomeSentence(outcome: PreparedRequestOutcome, person: string, code?: string): string {
  switch (outcome) {
    case "success": return `${person} confirmed it, and it ran.`;
    case "refused": return `${person} confirmed it, but the request was refused (${code ?? "refused"}). The card is still open: ${person} can try again or decline it.`;
    case "unknown": return `${person} confirmed it, but Raft didn't hear back in time, so it may have run. It won't run again; check with ${person} before you prepare it again.`;
    case "changed_since_prepared": return "It changed since you prepared it (what it covers, or what its operation allows now), so it can't be confirmed as prepared. Nothing ran; prepare it again if it's still needed.";
    case "declined": return `${person} declined it. Nothing ran.`;
    case "expired": return `Nobody confirmed it within 30 days, so it expired. Nothing ran.`;
    case "withdrawn": return "You withdrew it. Nothing ran.";
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const handleOf = (value: unknown): string | null => {
  if (!isRecord(value)) return null;
  const handle = value.handle;
  return typeof handle === "string" && handle.trim() ? `@${handle.trim().replace(/^@+/, "")}` : null;
};

const isoOf = (value: unknown): string | null => (typeof value === "string" && Number.isFinite(Date.parse(value)) ? value : null);

/** The states of a card that has not ended, as an agent reads them. */
export const AGENT_OPEN_ACTION_CARD_STATES = ["prepared", "frozen", "reconfirm_required"] as const;

export interface AgentActionCardStatus {
  /** In a word or two: `open`, `on hold`, `answered`, `withdrawn`, ... */
  state: string;
  /** One sentence on it: what it waits for, or how it ended. */
  sentence: string;
  /** Whether it can still be acted on. */
  open: boolean;
  /** Whom it waits on, while open. */
  waitsOn: string | null;
  /** When and by whom it ended, once it has. */
  endedAt: string | null;
  endedBy: string | null;
}

/** Whom an open card waits on: the person a question or request card names, anyone in the channel, else a person who can press it. */
function waitsOnOf(type: string, action: Record<string, unknown>): string {
  const addressee = action.addressee;
  if (type === "question:ask" && isRecord(addressee) && addressee.kind === "anyone") return "anyone in the channel";
  return handleOf(addressee) ?? "a person";
}

/**
 * The card's state in words, from its metadata as the agent reads it. A
 * state this version does not know reads as itself, ended.
 */
export function agentActionCardStatus(metadata: unknown, now: number = Date.now()): AgentActionCardStatus | null {
  if (!isRecord(metadata) || metadata.kind !== "action-card") return null;
  const action = isRecord(metadata.action) ? metadata.action : {};
  const type = typeof action.type === "string" ? action.type : "";
  const state = typeof metadata.state === "string" ? metadata.state : "";
  const result = isRecord(metadata.result) ? metadata.result : null;
  const person = handleOf(action.addressee);
  const ended = (word: string, sentence: string, endedAt: unknown, endedBy: string | null): AgentActionCardStatus =>
    ({ state: word, sentence, open: false, waitsOn: null, endedAt: isoOf(endedAt), endedBy });
  // A request card that ended where a person acted says so in its result, whatever state it is served as (declined is served expired).
  if (type === "request:prepare" && result?.kind === "prepared-request" && typeof result.outcome === "string") {
    const outcome = result.outcome as PreparedRequestOutcome;
    return ended(preparedRequestOutcomeWord(outcome), preparedRequestOutcomeSentence(outcome, person ?? "The person"), result.decidedAt, outcome === "changed_since_prepared" ? null : person);
  }
  // A prepared card past the deadline a read serves it with (`expiresAt`: 30 days, or an exempt type's own) has
  // ended for the agent, swept or not: the same word wherever it reads the card.
  const servedDeadline = typeof metadata.expiresAt === "string" ? Date.parse(metadata.expiresAt) : NaN;
  const pastDeadline = state === "prepared" && Number.isFinite(servedDeadline) && now > servedDeadline;
  // A question card's expiry is soft (#triage:#763): past it the card is still open and can still be answered.
  if (pastDeadline && type === "question:ask") {
    const waitsOn = waitsOnOf(type, action);
    return { state: "expired", sentence: `Nobody answered it before it expired (a reply tells you so); ${waitsOn} can still answer it, and the answers would still come to you.`, open: true, waitsOn, endedAt: null, endedBy: null };
  }
  const effective = pastDeadline ? "expired" : state;
  switch (effective) {
    case "prepared": {
      const waitsOn = waitsOnOf(type, action);
      const sentence = type === "question:ask"
        ? `It waits for ${waitsOn} to answer it.`
        : type === "request:prepare"
          ? `It waits for ${waitsOn} to confirm or decline it.`
          : type === "plan:upgrade"
            ? "Its button only opens the upgrade dialog; nothing comes back from it."
            : "It waits for a person to press its button; it then runs with their permissions.";
      return { state: "open", sentence, open: true, waitsOn, endedAt: null, endedBy: null };
    }
    case "frozen":
      return { state: "on hold", sentence: "Its conversation is being moved into a shared channel; nobody can act on it until that finishes.", open: true, waitsOn: "the move of its conversation", endedAt: null, endedBy: null };
    case "reconfirm_required":
      return { state: "needs confirming again", sentence: "Its conversation became a shared channel, so a person has to confirm it again before it can run.", open: true, waitsOn: "a person", endedAt: null, endedBy: null };
    case "executed": {
      if (type === "question:ask") {
        const by = handleOf(result?.answeredBy);
        return ended("answered", `${by ?? "The person"} answered it.`, result?.answeredAt ?? metadata.executedAt, by);
      }
      // Closed when the server left Free (seatRequestService.completeUpgradeRequests): nobody pressed it.
      if (type === "plan:upgrade") return ended("done", "The server moved to a paid plan.", metadata.executedAt, null);
      const name = typeof metadata.executedByUserName === "string" && metadata.executedByUserName.trim() ? `@${metadata.executedByUserName.trim()}` : null;
      return ended("done", `${name ?? "A person"} pressed it, and it ran with their permissions.`, metadata.executedAt, name);
    }
    case "withdrawn":
      return ended("withdrawn", type === "request:prepare" ? preparedRequestOutcomeSentence("withdrawn", person ?? "The person") : "You withdrew it.", metadata.withdrawnAt, "you");
    case "closed": {
      const by = handleOf(metadata.closedBy);
      // A question card closed unanswered; any other card closed instead of pressed, which is a no.
      return ended("closed", type === "question:ask" || type === "channel:invite_external"
        ? `${by ?? "A person"} closed it without answering.`
        : `${by ?? "A person"} closed it without pressing it: a no. Nothing ran.`, metadata.closedAt, by);
    }
    case "expired": {
      if (type === "question:ask") return ended("expired", "Nobody answered it before it expired.", action.expiresAt, null);
      if (type === "request:prepare") return ended(preparedRequestOutcomeWord("expired"), preparedRequestOutcomeSentence("expired", person ?? "The person"), metadata.expiresAt, null);
      return ended("expired", "Nobody acted on it in time, so nothing happened.", metadata.expiresAt ?? action.expiresAt, null);
    }
    case "declined":
      return ended("declined", `${person ?? "The person"} declined it. Nothing ran.`, null, person);
    default:
      return ended(state || "unknown", "", null, null);
  }
}

/** The `action_card` of an agent's message envelope: the state, who ended it or whom it waits on, and whether the reader prepared it. */
export function agentMessageActionCardStatus(metadata: unknown, viewerAgentId: string, sentByViewer = false): AgentMessageActionCardStatus | null {
  const status = agentActionCardStatus(metadata);
  if (!status || !isRecord(metadata)) return null;
  const detail = status.open ? (status.waitsOn ? `waits on ${status.waitsOn}` : null) : status.endedBy;
  return { state: status.state, ...(detail ? { detail } : {}), own: typeof metadata.requesterAgentId === "string" ? metadata.requesterAgentId === viewerAgentId : sentByViewer };
}
