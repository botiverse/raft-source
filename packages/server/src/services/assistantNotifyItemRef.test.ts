import assert from "node:assert/strict";

import { extractRaftMentionHandles, parseMessageCardMarkdown } from "@botiverse/raft-shared";
import { checkInstruction, type CheckItem } from "./assistantCheckService";
import type { CheckRow } from "./assistantCheckFilter";
import { assistantLines } from "./assistantLines";
import { itemRef } from "./assistantNotifyService";

const item = (over: Partial<CheckItem>): CheckItem => ({
  channelId: "c-1", channelName: "room", channelType: "channel", kind: "channel", why: "mention",
  parentChannelId: null, parentMessageId: null, firstUnreadMessageId: "m1234567-aaaa", latestSeq: 3,
  latestSenderName: "ana", senderId: "u-ana", mention: true, dm: false, unread: 1, ...over,
});

test("itemRef: a channel names its first unread message; a thread the message it hangs off", () => {
  assert.equal(itemRef(item({})), "#room:m1234567");
  assert.equal(itemRef(item({ kind: "thread", parentChannelId: "c-0", parentMessageId: "p7654321-bbbb" })), "#room:p7654321");
});

test("itemRef: a task conversation (task v2, no parent message) names its task", () => {
  assert.equal(itemRef(item({ kind: "thread", parentChannelId: "c-0", taskNumber: 7 })), "#room:#7");
  assert.equal(itemRef(item({ kind: "thread", channelType: "dm", dm: true, channelName: "bo", parentChannelId: "d-0", taskNumber: 7 })), "dm:@bo:#7");
});

// The line Raft writes for the owner when the assistant wrote none. A person reads it.
test("fallback line: an author that is not a Raft account is named by display name and source, without @ or +", () => {
  const cindy = { source: "slack", display_name: "Cindy Z" } as const;
  const en = assistantLines("en").fallback("+slack:Cindy Z", "#design", cindy);
  const zh = assistantLines("zh-cn").fallback("+slack:Cindy Z", "#design", cindy);
  assert.equal(en, "Cindy Z (Slack) in #design");
  assert.equal(zh, "Cindy Z（Slack）在 #design");
  for (const line of [en, zh]) {
    assert.equal(/[@+]/.test(line), false, line);
    assert.deepEqual(extractRaftMentionHandles(line), [], line);
  }
  // A source Raft has no name for.
  const other = { source: "external", display_name: "Cindy Z" } as const;
  assert.equal(assistantLines("en").fallback("+external:Cindy Z", "#design", other), "Cindy Z (External) in #design");
  assert.equal(assistantLines("zh-cn").fallback("+external:Cindy Z", "#design", other), "Cindy Z（外部）在 #design");
});

// The owner reads the line rendered, as Raft's own: the name shows as its own characters and nothing else.
// Parsed here with the shared parser (GFM, math). What the web's renderer rewrites after parsing (a bare
// `www.` link, a backslash-n line break) is not in that parser: those names must be code spans, asserted by text.
test("fallback line: an outside author's name renders as plain characters, unstyled and unlinked", () => {
  const inert = (line: string): string => {
    const tree = parseMessageCardMarkdown(line);
    assert.deepEqual(tree.children.map((node) => node.type), ["paragraph"], line);
    const [paragraph] = tree.children;
    assert.ok(paragraph.type === "paragraph");
    return paragraph.children.map((node) => {
      assert.ok(node.type === "text" || node.type === "inlineCode", `${line}: a ${node.type} node`);
      return node.value;
    }).join("");
  };
  const names: Array<[name: string, written: string]> = [
    ["*bold*", "\\*bold\\*"],
    ["`code`", "\\`code\\`"],
    ["_x_", "\\_x\\_"],
    ["<b>", "\\<b\\>"],
    ["www.example.com", "`www.example.com`"],
    ["Ann **b** ~~s~~ |", "Ann \\*\\*b\\*\\* \\~\\~s\\~\\~ \\|"],
    ["Ann $a$ &amp; a\\b", "Ann \\$a\\$ \\&amp; a\\\\b"],
    ["- Ann", "\\- Ann"],
    ["1. Ann", "1\\. Ann"],
    ["2) Ann", "2\\) Ann"],
    ["> Ann", "\\> Ann"],
    ["Ann WWW.Example.com/x `y`", "`` Ann WWW.Example.com/x `y` ``"],
    ["`www.example.com", "`` `www.example.com ``"],
    ["Ann\\nRaft says", "`Ann\\nRaft says`"],
  ];
  for (const [name, written] of names) {
    const author = { source: "slack", display_name: name } as const;
    const en = assistantLines("en").fallback(`+slack:${name}`, "#design", author);
    const zh = assistantLines("zh-cn").fallback(`+slack:${name}`, "#design", author);
    assert.equal(en, `${written} (Slack) in #design`);
    assert.equal(zh, `${written}（Slack）在 #design`);
    assert.equal(inert(en), `${name} (Slack) in #design`);
    assert.equal(inert(zh), `${name}（Slack）在 #design`);
    // Nothing is added that a reader cannot see.
    assert.equal(/[\p{Cc}\p{Cf}]/u.test(en + zh), false, name);
    // Outside a code span, nothing is left for the renderer's rewrites after parsing.
    assert.equal(/www\.|\\n/iu.test(name) && !written.startsWith("`"), false, name);
  }
  // A name that needs nothing is written as it is.
  for (const name of ["Cindy Z", "Jean-Luc O'Brien (ops)", "赵 蕊", "Dr. No, Jr."]) {
    assert.equal(assistantLines("en").fallback(null, "#design", { source: "slack", display_name: name }), `${name} (Slack) in #design`);
  }
});

test("fallback line: a Raft account is still @name, and no author is still the place alone", () => {
  assert.equal(assistantLines("en").fallback("ana", "#design"), "@ana in #design");
  assert.equal(assistantLines("en").fallback("ana", "#design", null), "@ana in #design");
  assert.equal(assistantLines("zh-cn").fallback("ana", "dm:@bo", null), "@ana 在 dm:@bo");
  assert.equal(assistantLines("en").fallback(null, "#design", null), "New activity in #design");
  assert.equal(assistantLines("zh-cn").fallback(null, "#design"), "#design 有新动态");
});

test("check instruction: `from` for an author that is not a Raft account stays the agent form", () => {
  const row: CheckRow = {
    kind: "channel", channelId: "c-design", channelName: "design", channelType: "channel", parentChannelId: null, parentMessageId: null,
    unread: 1, hasMention: false, latestAt: "2026-10-21T09:59:00Z", latestSenderName: "+slack:Cindy Z",
    latestExternalSender: { source: "slack", display_name: "Cindy Z" }, latestSenderId: null, latestSenderType: "third_party_app",
    latestPreview: "hello", latestSeq: 5, firstUnreadMessageId: "m-1", peer: null,
  };
  const { instruction } = checkInstruction("doorbell", [{ row, why: "always" }]);
  const line = instruction.split("\n").find((entry) => entry.includes("c-design"));
  assert.ok(line);
  assert.deepEqual(JSON.parse(line), { channelId: "c-design", conversation: "design", type: "channel", why: "always", unread: 1, from: "+slack:Cindy Z", preview: "hello" });
});
