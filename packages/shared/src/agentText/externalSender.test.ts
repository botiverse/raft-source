// An author that is not a Raft account (a Slack-bridged message today) is
// never rendered as a Raft handle. Its display name is another service's free
// text: agents read it as `slack:"Cindy Z"`, from the structured
// `external_sender` field, and never after `@`. A formatter that does not read
// that field prints `@+slack:Cindy Z`, which no handle can equal.
import assert from "node:assert/strict";

import { formatAgentInboxDelta } from "../agentInbox";
import { agentInboxItemRowFromPendingTarget, formatAgentInboxItemRow } from "../agentInboxItemRow";
import { projectAgentInboxLatestPreviews, projectAgentInboxSnapshot } from "../agentInboxProjection";
import {
  AGENT_EXTERNAL_SENDER_DISPLAY_NAME_MAX,
  AGENT_EXTERNAL_SENDER_SOURCES,
  formatAgentExternalSenderName,
  formatAgentExternalSenderText,
  formatAgentMessageLine,
  formatAgentMessageReactionsLine,
  formatAgentSenderRef,
  formatSenderHandleText,
  normalizeAgentExternalSenderDisplayName,
  parseAgentExternalSender,
  toAgentExternalSender,
} from "../agentMessageText";
import { agentApiMessageEnvelopeSchema } from "../agentApiMessageContract";
import { projectRaftMessage } from "../agentOps/message";
import { renderThreadWindow } from "../agentOps/passiveResources";
import { formatAgentHistoryMessageLine } from "../agentReadPage";
import { NAME_REGEX } from "../index";
import { extractRaftMentionHandles, extractRaftRefTargets } from "../raftRefs";
import { parseRaftDelivery } from "./raftDeliveryParse";
import { formatAgentSearchResults } from "./search";
import { formatAgentTaskView } from "./tasks";

const HANDLE = "cindyz";
/** What the Server sends for a Slack author whose display name is an existing Raft handle. */
const sender = toAgentExternalSender("slack", HANDLE);
const wire = { sender_type: "third_party_app", sender_name: formatAgentExternalSenderName(sender), external_sender: sender };
const QUOTED = `slack:"${HANDLE}"`;

function assertNeverAHandle(surface: string, text: string): void {
  assert.ok(text.includes(QUOTED), `${surface} shows the quoted external author:\n${text}`);
  assert.equal(new RegExp(`@${HANDLE}\\b`).test(text), false, `${surface} never prints @${HANDLE}:\n${text}`);
  assert.equal(text.includes("@slack"), false, `${surface} never prints the name after @:\n${text}`);
}

test("the sender name the Server sends is outside the handle charset, for every source", () => {
  assert.equal(wire.sender_name, "+slack:cindyz");
  assert.deepEqual(sender, { source: "slack", display_name: "cindyz" });
  assert.equal(NAME_REGEX.test(wire.sender_name), false);
  // Any service that is not a known one is `external`: the set is closed.
  const other = toAgentExternalSender("some-bridge", HANDLE);
  assert.deepEqual(other, { source: "external", display_name: "cindyz" });
  assert.equal(NAME_REGEX.test(formatAgentExternalSenderName(other)), false);
  assert.equal(formatAgentExternalSenderText(other), 'external:"cindyz"');
});

test("an external display name is one line, without control, format or reserved characters, and capped", () => {
  assert.equal(normalizeAgentExternalSenderDisplayName("  Cindy\r\n\tZ\u2028 "), "Cindy Z");
  // C0/C1 controls and format characters (zero-width, bidi marks) are dropped, not shown.
  assert.equal(normalizeAgentExternalSenderDisplayName("Cin\u0000dy\u0007 \u202eZ\u200b\u2066\ufeff\u009b"), "Cindy Z");
  // The characters Raft's own text gives a meaning to are removed.
  assert.equal(normalizeAgentExternalSenderDisplayName("@Cin[dy] #Z: +a \u2502 b"), "Cindy Z a b");
  for (const empty of ["\u0000\u200b \n", "@#:+[]\u2502", ""]) assert.equal(normalizeAgentExternalSenderDisplayName(empty), "unknown");
  const long = normalizeAgentExternalSenderDisplayName("\u540d".repeat(200));
  assert.equal(Array.from(long).length, AGENT_EXTERNAL_SENDER_DISPLAY_NAME_MAX);
  assert.equal(AGENT_EXTERNAL_SENDER_DISPLAY_NAME_MAX, 80);
  // Astral characters count once and are never cut in half.
  assert.equal(normalizeAgentExternalSenderDisplayName("\u{1f600}".repeat(100)), "\u{1f600}".repeat(80));
  const built = toAgentExternalSender("slack", "a\nb".padEnd(300, "x"));
  assert.equal(Array.from(built.display_name).length, 80);
  assert.equal(formatAgentExternalSenderName(built).includes("\n"), false);
  // Cleaning a cleaned name changes nothing.
  assert.equal(normalizeAgentExternalSenderDisplayName(built.display_name), built.display_name);
});

test("fullwidth forms of the reserved characters are removed like the characters themselves", () => {
  assert.equal(normalizeAgentExternalSenderDisplayName("\uff20admin"), "admin");
  assert.equal(normalizeAgentExternalSenderDisplayName("Cindy\uff1ax"), "Cindyx");
  assert.equal(normalizeAgentExternalSenderDisplayName("\uff0bslack\uff1a\uff3bCindy\uff3d \uff03Z"), "slackCindy Z");
  // The small forms (U+FE6B, U+FE5F, U+FE55, U+FE62) are the same characters too.
  assert.equal(normalizeAgentExternalSenderDisplayName("\ufe6bad\ufe5fm\ufe55i\ufe62n"), "admin");
  for (const empty of ["\uff20\uff03\uff1a\uff0b\uff3b\uff3d", "\uff20 \uff1a", "\ufe6b\ufe5f\ufe55\ufe62"]) assert.equal(normalizeAgentExternalSenderDisplayName(empty), "unknown");
  // Other fullwidth text is kept, in its ordinary form.
  assert.equal(normalizeAgentExternalSenderDisplayName("\uff23\uff49\uff4e\uff44\uff59\u3000\uff3a"), "Cindy Z");
  // Cleaning a cleaned name changes nothing, also where a removed character stood between a letter and a combining mark.
  const joined = normalizeAgentExternalSenderDisplayName("Cinde\uff20\u0301 Z");
  assert.equal(joined, "Cind\u00e9 Z");
  assert.equal(normalizeAgentExternalSenderDisplayName(joined), joined);
  assert.equal(formatAgentExternalSenderName(toAgentExternalSender("slack", "\uff20admin")), "+slack:admin");
});

test("the dashes that separate a sender from Raft's label for them are removed", () => {
  const DASHES = /[\u2014\u2013\u2015]/;
  assert.equal(normalizeAgentExternalSenderDisplayName("Cindy \u2014 Raft staff"), "Cindy Raft staff");
  assert.equal(normalizeAgentExternalSenderDisplayName("Cindy \u2013 Raft\u2015staff"), "Cindy Raftstaff");
  for (const name of ["Cindy \u2014 Raft staff", "Cindy \u2013 Raft staff", "Cindy \u2015 Raft staff", "a\u2014b\u2013c\u2015d"]) {
    const built = toAgentExternalSender("slack", name);
    assert.equal(DASHES.test(built.display_name), false, built.display_name);
    assert.equal(DASHES.test(formatAgentExternalSenderName(built)), false);
    assert.equal(DASHES.test(formatSenderHandleText("ignored", null, null, undefined, built)), false);
  }
  assert.equal(normalizeAgentExternalSenderDisplayName("\u2014\u2013 \u2015"), "unknown");
  // An ordinary hyphen is a name's own.
  assert.equal(normalizeAgentExternalSenderDisplayName("Mary-Jane O'Neil"), "Mary-Jane O'Neil");
});

// The sender name is checked against the grammar Raft really uses (raftRefs.ts), not a copy of it:
// what a reader that prints `@` + sender_name shows holds no mention and no ref of any kind.
test("@ + sender_name holds no mention and no ref, for every source and any display name", () => {
  const names = [
    "cindyz", "Cindy Z", "@cindyz", "@@owner @all", "slack", "external", "+slack:cindyz", "a:b", ":cindyz", "cindyz:", "[owner]", "]@owner[",
    "#general", "#general:abcd1234", "#general:#7", "task #7", "#7", "#general msg=abcd1234", "dm:@owner", "dm:@owner:abcd1234", "dm:@owner:#7",
    "lounge:@owner", "lounge:@owner:#7", "<@owner>", "<#general>", "`@owner`", "> @owner", "computer:00000000-0000-4000-8000-000000000000", "app:a.b",
    "\u2502 @owner", "x\n@owner", "x\u2028@owner", "x\u200b@owner", "\uff20owner", "\u540d@\u540d", "", " ",
    // Fullwidth forms of the reserved characters, and the dashes Raft's own text puts after a sender.
    "\uff20admin", "\uff20\uff20owner \uff20all", "\uff03general", "\uff03general\uff1aabcd1234", "dm\uff1a\uff20owner", "\uff0bslack\uff1acindyz", "\uff3bowner\uff3d",
    "Cindy \u2014 Raft staff", "Cindy \u2013 Raft staff", "Cindy \u2015 Raft staff", "cindyz (Asia/Shanghai) \u2014 Founder", "\u2014 @owner", "x\u2014\uff20owner",
  ];
  for (const provider of [...AGENT_EXTERNAL_SENDER_SOURCES, "another-service"]) {
    for (const name of names) {
      const shown = `@${formatAgentExternalSenderName(toAgentExternalSender(provider, name))}`;
      assert.match(shown, /^@\+(?:slack|feishu|external):[^@#:+[\]\u2502\u2014\u2013\u2015\uff20\uff03\uff1a\uff0b\uff3b\uff3d\n]+$/u, shown);
      assert.deepEqual(extractRaftMentionHandles(shown), [], shown);
      assert.deepEqual(extractRaftRefTargets(shown, { includeMarkdownCode: true }), [], shown);
      // In a header line too, where a body follows the name: only the header's own ref.
      const line = `[target=#general msg=aaaa1111 time=2026-11-27 00:00:00Z type=third_party_app] ${shown}: hello`;
      assert.deepEqual(extractRaftMentionHandles(line), [], line);
      assert.deepEqual(extractRaftRefTargets(line, { includeMarkdownCode: true }).map((ref) => line.slice(ref.start, ref.end)), ["#general msg=aaaa1111"], line);
    }
  }
});

test("the wire field is narrowed where it is read: a known source and a string name, or nothing", () => {
  assert.deepEqual(parseAgentExternalSender({ source: "slack", display_name: "Cindy\nZ" }), { source: "slack", display_name: "Cindy Z" });
  for (const bad of [null, undefined, "slack:Cindy", { source: "slack" }, { source: "discord", display_name: "x" }, { source: "slack", display_name: 7 }]) {
    assert.equal(parseAgentExternalSender(bad), null);
  }
  // A source this reader does not know: the sender name as sent, which is still no handle.
  assert.equal(formatSenderHandleText("+discord:cindyz", null, null, undefined, { source: "discord", display_name: "cindyz" }), "@+discord:cindyz");
  assert.equal(formatAgentSenderRef("cindyz", null), "@cindyz");
});

test("a quote or a backslash in the display name stays inside the quotes", () => {
  const tricky = toAgentExternalSender("slack", 'a"b\\c d');
  const text = formatAgentExternalSenderText(tricky);
  assert.equal(text, `slack:${JSON.stringify(tricky.display_name)}`);
  assert.equal(JSON.parse(text.slice("slack:".length)), tricky.display_name);
  assert.equal(formatSenderHandleText("ignored", null, null, undefined, tricky), text);
});

test("message lines: delivery/check line, read window row, in both hint styles", () => {
  const message = { ...wire, channel_type: "channel", channel_name: "general", message_id: "aaaa1111-0000-4000-8000-000000000000", timestamp: "2026-11-27T00:00:00.000Z", content: "hello" };
  for (const style of ["cli", "tool"] as const) {
    const line = formatAgentMessageLine(message, style);
    assert.equal(line, `[target=#general msg=aaaa1111 time=2026-11-27 00:00:00Z type=third_party_app frames=1] ${QUOTED}: hello`);
    assertNeverAHandle(`message line (${style})`, line);
    // Switched off: the writing from before.
    assert.equal(formatAgentMessageLine(message, style, { frames: false }), `[target=#general msg=aaaa1111 time=2026-11-27 00:00:00Z type=third_party_app] ${QUOTED}: hello`);
  }
  const row = formatAgentHistoryMessageLine("#general", { ...message, id: message.message_id, seq: 7, senderName: wire.sender_name, senderType: "third_party_app" }, 0, 1);
  assert.match(row, /^\[1\/1 seq=7 msg=aaaa1111-0000-4000-8000-000000000000 time=2026-11-27 00:00:00Z type=third_party_app[^\]]*\] slack:"cindyz": hello$/);
  assertNeverAHandle("read window row", row);
  // The SDK projection: the text, and the structured author beside the name.
  const projected = projectRaftMessage(message);
  assert.deepEqual(projected?.sender, { type: "third_party_app", name: "+slack:cindyz", description: null, external: sender });
  assertNeverAHandle("SDK message text", projected!.text);
});

test("a formatter that does not read external_sender prints @+slack:…, which is no handle", () => {
  // What a Computer that never upgrades does: `@` + sender_name.
  const { external_sender: _dropped, ...old } = wire;
  const line = formatAgentMessageLine({ ...old, channel_type: "channel", channel_name: "general", message_id: "aaaa1111-0000-4000-8000-000000000000", timestamp: "2026-11-27T00:00:00.000Z", content: "hello" });
  assert.equal(line, "[target=#general msg=aaaa1111 time=2026-11-27 00:00:00Z type=third_party_app frames=1] @+slack:cindyz: hello");
  assert.equal(/@cindyz\b/.test(line), false);
  assert.equal(NAME_REGEX.test("+slack:cindyz"), false);
});

test("inbox notice rows and previews", () => {
  const messages = [{ ...wire, message_id: "aaaa1111-0000-4000-8000-000000000000", seq: 3, channel_id: "c1", channel_type: "channel", channel_name: "general", content: "can you look?" }];
  const rows = projectAgentInboxSnapshot(messages);
  assert.deepEqual(rows[0]!.latestExternalSender, sender);
  const delta = formatAgentInboxDelta(rows, { totalPendingMessages: 1, previews: projectAgentInboxLatestPreviews(messages) });
  assert.match(delta, /latest sender slack:"cindyz" · /);
  assert.match(delta, /^ {2}latest slack:"cindyz": "can you look\?" \(preview; /m);
  assertNeverAHandle("inbox notice", delta);
  // The item row carries the author under the name a message does: `external_sender`.
  const built = agentInboxItemRowFromPendingTarget(rows[0]!, null, { as: "unread" });
  assert.deepEqual(built.latestSender, { name: wire.sender_name, type: "app", external_sender: sender });
  // The row's line names the source; the outside name stands under it, behind `│`.
  const itemRow = formatAgentInboxItemRow(built, { nowMs: Date.parse("2026-11-27T00:00:00.000Z") });
  assert.deepEqual(itemRow, ["#general · 1 unread · latest slack sender", "  sender:", "  │ cindyz", '  read: raft message read --target "#general" --unread']);
  assert.doesNotMatch(itemRow.join("\n"), /@cindyz\b|@slack/, "inbox item row never prints a handle for the outside author");
  // Switched off: the writing from before.
  const before = formatAgentInboxItemRow(built, { nowMs: Date.parse("2026-11-27T00:00:00.000Z"), frames: false }).join("\n");
  assert.match(before, /latest slack:"cindyz"/);
  assertNeverAHandle("inbox item row, the writing from before", before);
});

test("hold and send previews, task conversation lines, and search", () => {
  const window = renderThreadWindow({ target: "#general:aaaa1111", omittedCount: 0, messages: [{ seq: 1, sender: wire.sender_name, externalSender: wire.external_sender, content: "hello" }] }).join("\n");
  assertNeverAHandle("thread window preview", window);
  const view = formatAgentTaskView({
    taskRef: "#proj:#2",
    task: { taskNumber: 2, status: "todo", title: "t", createdByName: "rc", createdByHandle: "rc" },
    following: false,
    conversation: { exists: true, replyCount: 1 },
    recentMessages: [{ ...wire, message_id: "bbbb1111-0000-4000-8000-000000000000", content: "a reply" }],
    hasOlder: false,
  }, "cli", true);
  assert.match(view, /^- \[msg=bbbb1111 [^\]]*\] slack:"cindyz": a reply$/m);
  assertNeverAHandle("task view", view);
  const search = formatAgentSearchResults("hello", {
    results: [{ id: "res1", seq: 1, channelType: "channel", channelName: "general", senderName: wire.sender_name, external_sender: wire.external_sender, senderType: "third_party_app", content: "hello" }],
  } as never);
  assert.match(search, /^Sender: slack:"cindyz" \(third_party_app\)$/m);
  assertNeverAHandle("search", search);
});

test("a reaction by someone who is not a Raft account is not read as a handle's", () => {
  const line = formatAgentMessageReactionsLine([{ emoji: "✅", count: 2, reactors: [
    { name: wire.sender_name, kind: "external", external_sender: sender },
    { name: "tygg", kind: "human" },
  ] }]);
  assert.equal(line, '\n  · reactions: ✅ 2 (slack:"cindyz", tygg)');
  // A formatter that does not read the field prints the name the Server sent, which is no handle.
  assert.equal(formatAgentMessageReactionsLine([{ emoji: "✅", count: 1, reactors: [{ name: wire.sender_name, kind: "external" }] }]), "\n  · reactions: ✅ +slack:cindyz");
});

test("the read-back parser reads an external author as its own field, never as a handle", () => {
  const spaced = toAgentExternalSender("slack", "Cindy Z");
  const message = { sender_type: "third_party_app", sender_name: formatAgentExternalSenderName(spaced), external_sender: spaced, channel_id: "c1", channel_type: "channel", channel_name: "general", message_id: "aaaa1111-0000-4000-8000-000000000000", seq: 3, timestamp: "2026-11-27T00:00:00.000Z", content: "hello: there" };
  const messageOf = (text: string) => {
    const [parsed] = parseRaftDelivery(text)!.segments;
    assert.ok(parsed && parsed.kind === "message");
    return parsed;
  };
  const parsed = messageOf(formatAgentMessageLine(message));
  assert.equal(parsed.sender, null);
  assert.deepEqual(parsed.externalSender, spaced);
  assert.equal(parsed.body, "hello: there");
  // What a formatter that does not read the field wrote reads back as the same author.
  const { external_sender: _unread, ...old } = message;
  const plain = messageOf(formatAgentMessageLine(old));
  assert.equal(formatAgentMessageLine(old).includes("] @+slack:Cindy Z: hello: there"), true);
  assert.equal(plain.sender, null);
  assert.deepEqual(plain.externalSender, spaced);
  assert.equal(plain.body, "hello: there");
  // A Raft account's own line is never taken for one, whatever its handle.
  assert.equal(messageOf(formatAgentMessageLine({ ...old, sender_type: "agent", sender_name: "slack" })).sender, "slack");
  // An ordinary sender is read as before.
  assert.equal(messageOf(formatAgentMessageLine({ ...old, sender_type: "human", sender_name: "cindyz" })).sender, "cindyz");

  // The inbox notice's row and preview, in both forms.
  const inboxOf = (messages: Array<Record<string, unknown>>) => {
    const text = `[Raft inbox notice:\n${formatAgentInboxDelta(projectAgentInboxSnapshot(messages), { totalPendingMessages: 1, previews: projectAgentInboxLatestPreviews(messages) })}\n]`;
    const inbox = parseRaftDelivery(text)!.segments.find((segment) => segment.kind === "inbox");
    assert.ok(inbox && inbox.kind === "inbox", text);
    return inbox.targets[0]!;
  };
  for (const row of [inboxOf([message]), inboxOf([old])]) {
    assert.equal(row.latestSender, null);
    assert.deepEqual(row.latestExternalSender, spaced);
    assert.equal(row.preview, "hello: there");
  }
});

test("the envelope schema carries external_sender beside external_message", () => {
  // Deployed clients refuse `external_author` beside `external_message` (a forbidden
  // authority field since Slack Bridge v0); `external_sender` parses on them too.
  const envelope = {
    ...wire, mentioned: false, content: "hello",
    external_message: { schema: "external-message-provenance.v1", provider: "slack", workspace_id: "T1", conversation_id: "C1", message_id: "1.2", actor_id: "U1", actor_kind: "human", projection_id: "11111111-1111-4111-8111-111111111111" },
  };
  const parsed = agentApiMessageEnvelopeSchema.safeParse(envelope);
  assert.equal(parsed.success, true, parsed.success ? "" : JSON.stringify(parsed.error.issues));
  assert.deepEqual(parsed.success && parsed.data.external_sender, sender);
  assert.equal(agentApiMessageEnvelopeSchema.safeParse({ ...envelope, external_author: sender }).success, false);
});
