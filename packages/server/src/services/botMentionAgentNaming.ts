/**
 * `@机器人 Kirby 帮我看下` wakes only Kirby (#botiverse-raft-IM-bridge:#81; AppFather proposal 15260459 option 1,
 * agreed with yezizp). A provider whose bot @ wakes the bound channel's Agents (Feishu) hands the worker the text
 * right after each @ of its bot; this reads which Agent, if any, that text names. A bare @ of the bot keeps waking
 * every Agent of the channel.
 *
 * The rule, exactly:
 * - Only the text right after an @ of the bot counts (up to the next provider @ or the end of the body), not a
 *   name anywhere in the message: "@机器人 问问 Kirby 的意见" names no one and wakes every Agent.
 * - Before the name: any spaces and the separators `,，:：、`, and one optional `@` or `＠` (`@机器人 @Kirby` too).
 * - A name is an Agent's handle or its display name. Both sides are compared NFKC-normalized, lowercased
 *   (`en-US`, so `kirby` / `KIRBY` / full-width `Ｋｉｒｂｙ` match `Kirby`), with each run of spaces as one space
 *   (a display name `Code Reviewer` matches `code   reviewer`).
 * - After the name, a boundary: the end, or any character that does not continue a Latin word. A name ending in a
 *   letter, digit, `_` or `-` of the Latin script is not followed by another such character (`Kirby2` does not name
 *   `Kirby`); a name ending otherwise (Chinese, Japanese, Korean) needs nothing after it, since those scripts write
 *   no space (`小助手帮我看下` names `小助手`).
 * - The longest name that matches wins (`Code Reviewer 看下` is `Code Reviewer`, not an Agent called `Code`).
 * - Ambiguous: two different Agents share that longest name (two display names, or one's handle is the other's
 *   display name). Then no single Agent is meant: every Agent wakes, as for a bare @, and the result says so.
 * - Several @s of the bot: each is read; the named Agents are woken together. If any is ambiguous, every Agent.
 */

export interface BotMentionAgentCandidate {
  id: string;
  /** The Agent's handle (agents.name). */
  name: string;
  displayName: string | null;
}

export type BotMentionAgentNaming =
  /** No @ of the bot names an Agent: every Agent of the channel, as today. */
  | { kind: "none" }
  /**
   * Only these Agents. `consumed[i]`: how many characters of `textsAfterBotMention[i]` the name took (separators,
   * `@` and the name; 0 where that @ named no one), so the typed-`@name` scan does not read the same place again
   * (`@机器人 @Code Reviewer` is Code Reviewer, not also an Agent called Code; peng #18186).
   */
  | { kind: "named"; agentIds: string[]; consumed: number[] }
  /** A name read after the bot @ belongs to more than one Agent: every Agent of the channel. */
  | { kind: "ambiguous" };

// Applied after NFKC, so a full-width `＠` / `，` / `：` is the ASCII one by then.
const LEADING = /^[\s,:、]*(?:@\s*)?/u;
const LATIN_WORD_CHAR = /[\p{Script=Latin}\p{Nd}_-]/u;

/** NFKC, lowercased, each run of whitespace one space (not trimmed). */
export function normalizeBotMentionName(value: string): string {
  return value.normalize("NFKC").toLocaleLowerCase("en-US").replace(/\s+/gu, " ");
}

function lastChar(value: string): string {
  const chars = Array.from(value);
  return chars[chars.length - 1] ?? "";
}

function charAt(value: string, index: number): string {
  const code = value.codePointAt(index);
  return code === undefined ? "" : String.fromCodePoint(code);
}

/** Which Agents the text after one bot @ names: their ids at the longest matching name (empty: none), and its length. */
function namedAfter(text: string, names: ReadonlyArray<{ id: string; normalized: string }>): { ids: string[]; length: number } {
  const after = normalizeBotMentionName(text).replace(LEADING, "");
  let longest = 0;
  let ids = new Set<string>();
  for (const { id, normalized } of names) {
    if (normalized.length === 0 || normalized.length < longest || !after.startsWith(normalized)) continue;
    const next = charAt(after, normalized.length);
    if (next && LATIN_WORD_CHAR.test(lastChar(normalized)) && LATIN_WORD_CHAR.test(next)) continue;
    if (normalized.length > longest) {
      longest = normalized.length;
      ids = new Set();
    }
    ids.add(id);
  }
  return { ids: [...ids], length: longest };
}

/** The characters of `text` whose normalized form, leading separators dropped, holds `normalizedLength` characters. */
function rawLengthOf(text: string, normalizedLength: number): number {
  let raw = 0;
  for (const char of text) {
    raw += char.length;
    if (normalizeBotMentionName(text.slice(0, raw)).replace(LEADING, "").length >= normalizedLength) return raw;
  }
  return text.length;
}

export function agentsNamedAfterBotMention(
  textsAfterBotMention: readonly string[],
  agents: readonly BotMentionAgentCandidate[],
): BotMentionAgentNaming {
  const names = agents.flatMap((agent) => [agent.name, agent.displayName ?? ""]
    .map((name) => ({ id: agent.id, normalized: normalizeBotMentionName(name).trim() }))
    .filter((entry) => entry.normalized.length > 0));
  const named = new Set<string>();
  const consumed: number[] = [];
  for (const text of textsAfterBotMention) {
    const { ids, length } = namedAfter(text, names);
    if (ids.length > 1) return { kind: "ambiguous" };
    if (ids.length === 1) named.add(ids[0]!);
    consumed.push(ids.length === 1 ? rawLengthOf(text, length) : 0);
  }
  return named.size > 0 ? { kind: "named", agentIds: [...named], consumed } : { kind: "none" };
}
