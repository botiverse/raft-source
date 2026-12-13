import assert from "node:assert/strict";
import { test } from "vitest";

import { agentsNamedAfterBotMention, type BotMentionAgentCandidate } from "./botMentionAgentNaming";

/** Which Agents, without the consumed lengths (checked on their own below). */
function naming(texts: readonly string[], agents: readonly BotMentionAgentCandidate[]) {
  const result = agentsNamedAfterBotMention(texts, agents);
  return result.kind === "named" ? { kind: result.kind, agentIds: result.agentIds } : result;
}

// `@机器人 Kirby 帮我看下` wakes only Kirby (#botiverse-raft-IM-bridge:#81). Each input is the text right after a bot @.

const KIRBY: BotMentionAgentCandidate = { id: "kirby", name: "Kirby", displayName: null };
const HELPER: BotMentionAgentCandidate = { id: "helper", name: "helper-bot", displayName: "小助手" };
const REVIEWER: BotMentionAgentCandidate = { id: "reviewer", name: "rev", displayName: "Code Reviewer" };
const CODE: BotMentionAgentCandidate = { id: "code", name: "Code", displayName: null };
const AGENTS = [KIRBY, HELPER, REVIEWER, CODE];

const named = (...agentIds: string[]) => ({ kind: "named", agentIds });

test("a handle right after the bot @, in any case or width, with or without separators or a typed @", () => {
  for (const text of [
    " Kirby 帮我看下", "Kirby", " kirby 看下", " KIRBY", " Ｋｉｒｂｙ 看看", "，Kirby 看下", "：Kirby", " , Kirby",
    " @Kirby 看下", " ＠Kirby 看下", " @ Kirby", "　Kirby", " Kirby, please look", " Kirby。", " Kirby帮我看下",
  ]) {
    assert.deepEqual(naming([text], AGENTS), named("kirby"), JSON.stringify(text));
  }
});

test("a display name: Chinese with nothing after it, and one with spaces however they are typed", () => {
  assert.deepEqual(naming([" 小助手帮我看下"], AGENTS), named("helper"));
  assert.deepEqual(naming([" 小助手 看下"], AGENTS), named("helper"));
  assert.deepEqual(naming([" helper-bot 看下"], AGENTS), named("helper"), "its handle too");
  assert.deepEqual(naming([" code   reviewer 看下"], AGENTS), named("reviewer"));
  assert.deepEqual(naming([" Code Reviewer"], AGENTS), named("reviewer"), "the longest name wins over `Code`");
  assert.deepEqual(naming([" Code review this"], AGENTS), named("code"));
});

test("no Agent named: a Latin name running on, a name later in the text, nothing after the @, an unknown name", () => {
  for (const text of [
    "", " ", " Kirby2 看下", " Kirbyx", " Kirby_bot", " please ask Kirby", " 帮我问问 Kirby", " 看下", " Codex 看下",
  ]) {
    assert.deepEqual(naming([text], AGENTS), { kind: "none" }, JSON.stringify(text));
  }
  assert.deepEqual(naming([], AGENTS), { kind: "none" }, "no bot @ at all");
  assert.deepEqual(naming([" Kirby"], []), { kind: "none" }, "no Agents in the channel");
});

test("ambiguous: two Agents with the same display name, or one's handle the other's display name, wakes every Agent", () => {
  const twin = { id: "twin", name: "other", displayName: "Kirby" };
  assert.deepEqual(naming([" Kirby 看下"], [...AGENTS, twin]), { kind: "ambiguous" });
  const sameDisplay = [HELPER, { id: "helper2", name: "helper-two", displayName: "小助手" }];
  assert.deepEqual(naming([" 小助手 看下"], sameDisplay), { kind: "ambiguous" });
  assert.deepEqual(naming([" kirby"], [KIRBY, { id: "k2", name: "KIRBY-x", displayName: "kirby" }]),
    { kind: "ambiguous" }, "case-folded collision");
  // A shorter collision does not make a longer unique name ambiguous.
  assert.deepEqual(naming([" Code Reviewer"], [...AGENTS, { id: "code2", name: "code2", displayName: "code" }]),
    named("reviewer"));
});

test("several bot @s: the Agents named after each; one ambiguous makes it every Agent; empty display names are ignored", () => {
  assert.deepEqual(naming([" Kirby 看下 ", " 小助手 也看下"], AGENTS), named("kirby", "helper"));
  assert.deepEqual(naming([" Kirby ", " 大家看下"], AGENTS), named("kirby"));
  assert.deepEqual(naming([" Kirby", " Kirby"], AGENTS), named("kirby"), "once");
  const twin = { id: "twin", name: "other", displayName: "小助手" };
  assert.deepEqual(naming([" Kirby", " 小助手"], [...AGENTS, twin]), { kind: "ambiguous" });
  assert.deepEqual(naming([" 看下"], [{ id: "blank", name: "Blank", displayName: "  " }]), { kind: "none" });
});

test("how much of each text the name took, so the typed-@ scan does not read it again (peng #18186)", () => {
  const consumed = (texts: string[]) => {
    const result = agentsNamedAfterBotMention(texts, AGENTS);
    return result.kind === "named" ? result.consumed : null;
  };
  assert.deepEqual(consumed([" @Code Reviewer 请看"]), [" @Code Reviewer".length]);
  assert.deepEqual(consumed([" ，Kirby帮我看下"]), [" ，Kirby".length]);
  assert.deepEqual(consumed([" code   reviewer 看"]), [" code   reviewer".length]);
  assert.deepEqual(consumed([" Ｋｉｒｂｙ 看"]), [" Ｋｉｒｂｙ".length]);
  assert.deepEqual(consumed([" 大家看下", " 小助手 看"]), [0, " 小助手".length]);
  assert.equal(consumed([" 看下"]), null);
});
