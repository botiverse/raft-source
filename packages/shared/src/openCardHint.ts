// Open-card hint (flag `open_card_hint_v0`). An agent's question card is still
// open, and the person it asks writes a message in the card's conversation or
// the card's own thread. The delivery of that message to the agent carries the
// facts below, and every reader prints them as Raft's own lines outside the
// message body: the card, and the exact command that withdraws it as handled
// by this message.
//
// The Server decides (services/openCardHint.ts) and fills every value from its
// own rows: the cards' ids, the message's id, the sender's handle. Nothing is
// read from message text. The field is additive: a Computer that does not
// know it ignores it and prints the message as before.

import { formatHint, RAFT_HINTS, type RaftHintStyle } from "./agentOps/hint";
import { isRaftFrameHandle } from "./agentText/attachedFrames";

/**
 * Daemon capability, on `ready.capabilities`: this Computer prints the
 * `open_card_hint` of a delivered message (agentRuntimeInput.ts). The Server
 * puts the hint on a delivery, and uses up the card's once, only for an asking
 * agent whose Computer declares this: an older Computer drops the field
 * unprinted, and the card's one hint would be spent unseen. Versioned like
 * the other `name@N` tokens.
 */
export const OPEN_CARD_HINT_CAPABILITY = "open-card-hint@1";

/** How many cards a hint names; any others are a count. */
export const OPEN_CARD_HINT_MAX_CARDS = 3;

/** What rides the delivered message as `open_card_hint`. */
export type OpenCardHint = {
  /** The agent's open question cards asked of the sender here, newest first: each card message's short id (8 hex). At most OPEN_CARD_HINT_MAX_CARDS. */
  cards: string[];
  /** The asked person's handle (the sender of this message), without `@`. Absent when they have no live handle. */
  asked?: string;
  /** The short id (8 hex) of the message the hint rides on: what `--handled-by` takes. */
  message: string;
  /** How many more such cards are open here beyond `cards`. Absent: none. */
  more?: number;
};

// A message id as a command holds it: its first 8 hex digits, or all of it.
const MESSAGE_ID_RE = /^(?:[0-9a-f]{8}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * The hint as closed values, or null: ids that are message ids, a handle that
 * is one (else no name is printed), a count that is a small whole number. The
 * value comes off the wire, so anything else prints nothing.
 */
export function parseOpenCardHint(value: unknown): OpenCardHint | null {
  if (!isRecord(value)) return null;
  const { cards, asked, message, more } = value;
  if (typeof message !== "string" || !MESSAGE_ID_RE.test(message)) return null;
  if (!Array.isArray(cards) || cards.length === 0) return null;
  const ids = cards.slice(0, OPEN_CARD_HINT_MAX_CARDS);
  if (!ids.every((card): card is string => typeof card === "string" && MESSAGE_ID_RE.test(card))) return null;
  return {
    cards: ids,
    message,
    ...(typeof asked === "string" && isRaftFrameHandle(`@${asked}`) ? { asked } : {}),
    ...(typeof more === "number" && Number.isInteger(more) && more > 0 && more <= 9999 ? { more } : {}),
  };
}

/**
 * The hint's lines: one per card, each with its whole command, then how many
 * more. `under: "message"` is the line under the message it rides on;
 * `"row"` is under an inbox row, where the message itself is not shown, so it
 * is named by its id. An unreadable hint is no lines.
 */
export function formatOpenCardHintLines(
  value: unknown,
  options: { under?: "message" | "row"; hints?: RaftHintStyle } = {},
): string[] {
  const hint = parseOpenCardHint(value);
  if (!hint) return [];
  const style = options.hints ?? "cli";
  const to = hint.asked ? ` to @${hint.asked}` : "";
  const which = options.under === "row" ? `message ${hint.message}` : "this message";
  const lines = hint.cards.map((card) =>
    `Your question card ${card}${to} is still open. If ${which} answers it: ${formatHint(RAFT_HINTS.actionWithdrawHandledBy({ messageId: card, handledBy: hint.message }), style)}`);
  if (hint.more) {
    lines.push(`${hint.more} more of your question cards${to} ${hint.more === 1 ? "is" : "are"} still open here: ${formatHint(RAFT_HINTS.actionList(), style)}`);
  }
  return lines;
}

/** The hints of several held messages (an inbox row's), oldest first, as lines. */
export function formatOpenCardHintRowLines(values: readonly unknown[] | undefined, hints?: RaftHintStyle): string[] {
  return (values ?? []).flatMap((value) => formatOpenCardHintLines(value, { under: "row", ...(hints ? { hints } : {}) }));
}
