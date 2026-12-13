// Message format slice 2: live delivery of a system message whose quoted
// values the Server marked (`system_parts`). In the frames writing the
// message line holds Raft's sentence with a placeholder per value, and each
// value stands under it as a `[raft value of=msg key=…]` frame; in the
// writing from before, without the field, or with a part this build does not
// know, it prints the stored string as it always did. The shared line has
// the same cases in packages/shared/src/agentText/systemParts.test.ts.
import assert from "node:assert/strict";
import { cutSystemTextParts, joinSystemText, parseRaftDelivery, quoted, raftCommandToken, raftLine, raftMessageIdToken, raftTargetToken, raftTaskRefToken, storedSystemTextParts, systemText, systemTextLines, type AgentMessage, type AgentThreadContextMessage, type RaftNoticeSegment, type SystemText } from "@botiverse/raft-shared";

import { formatConcreteMessagesRuntimeInput, formatSystemNoticeRuntimeInput } from "./agentRuntimeInput";
import { exampleMessage, exampleStdinDriver } from "./axExampleFixtures";
import { parseMessageChunks } from "./wakeBriefingPanel";

const ON = { frames: true };
const OFF = { frames: false };

function systemMessage(text: SystemText, extra: Partial<AgentMessage> = {}): AgentMessage {
  const parts = cutSystemTextParts(text.content, storedSystemTextParts(text));
  return {
    ...exampleMessage,
    channel_type: "thread",
    channel_name: "task-51",
    parent_channel_type: "channel",
    parent_channel_name: "proj",
    task_conversation_number: 51,
    message_id: "ab12cd34-0000-4000-8000-000000000000",
    timestamp: "2026-12-04T10:00:00.000Z",
    sender_id: "system",
    sender_type: "system",
    sender_name: "system",
    sender_description: null,
    content: text.content,
    ...(parts ? { system_parts: parts } : {}),
    ...extra,
  };
}

function delivered(messages: AgentMessage[], options?: { frames?: boolean }): string {
  const input = formatConcreteMessagesRuntimeInput(messages, exampleStdinDriver, undefined, options);
  const start = input.indexOf("\n\n") + 2;
  return input.slice(start, input.indexOf("\n\nRespond as appropriate."));
}

const HEAD = "[target=#proj:#51 msg=ab12cd34 time=2026-12-04 10:00:00Z type=system";
const REPLY = "Reply: raft task reply \"#proj:#51\"";
const ASSIGNED = systemText`📌 Otter assigned #51 "${quoted("title", "Fix the export job")}" to @xxchan: ${quoted("reason", "needs your review\nof the retry path")}`;

test("an assignment with a reason: Raft's sentence on the line, the title and the reason under it; switched off, the stored string", () => {
  const framed = [
    `${HEAD} frames=1] @system: 📌 Otter assigned #51 "<title>" to @xxchan: <reason>`,
    "[raft value of=msg key=title]",
    "│ Fix the export job",
    "[raft value of=msg key=reason]",
    "│ needs your review",
    "│ of the retry path",
    REPLY,
  ].join("\n");
  assert.equal(delivered([systemMessage(ASSIGNED)], ON), framed);
  // The default writing is the frames writing.
  assert.equal(delivered([systemMessage(ASSIGNED)]), framed);
  assert.equal(
    delivered([systemMessage(ASSIGNED)], OFF),
    `${HEAD}] @system: 📌 Otter assigned #51 "Fix the export job" to @xxchan: needs your review\n  │ of the retry path [task conversation — reply: raft task reply "#proj:#51"]`,
  );
  // The system notice envelope prints the same message.
  assert.ok(formatSystemNoticeRuntimeInput(systemMessage(ASSIGNED), exampleStdinDriver, true).includes(`\n\n${framed}\n\n`));
});

test("several titles are numbered alike in the sentence and on their frames; the delivery note is Raft's line when the Server flagged it, and behind the gutter when it did not", () => {
  const list = joinSystemText([systemText`#proj:#7 "${quoted("title", "Ship the launch page")}"`, systemText`#proj:#8 "${quoted("title", "Write the changelog")}"`], ", ");
  const created = systemText`📌 Bob created ${list} from this message`;
  const message = systemMessage(created);
  // What the Server appends for the targeted agents (agentDeliveryNote): a last segment of Raft's.
  const noted: AgentMessage = { ...message, content: `${created.content}\nYou can now manage #proj.`, system_parts: [...message.system_parts!, { kind: "raft", text: "\nYou can now manage #proj." }] };
  assert.equal(delivered([noted], ON), [
    `${HEAD} frames=1] @system: 📌 Bob created #proj:#7 "<title 1>", #proj:#8 "<title 2>" from this message`,
    "  │ You can now manage #proj.",
    "[raft value of=msg key=title n=1]",
    "│ Ship the launch page",
    "[raft value of=msg key=title n=2]",
    "│ Write the changelog",
    REPLY,
  ].join("\n"));
  // The note as the Server sends it when it is a line built of Raft's own words and tokens: flagged, its text unchanged.
  const flagged: AgentMessage = { ...noted, system_parts: [...message.system_parts!, { kind: "raft", line: true, text: "\nYou can now manage #proj." }] };
  assert.equal(delivered([flagged], ON), [
    `${HEAD} frames=1] @system: 📌 Bob created #proj:#7 "<title 1>", #proj:#8 "<title 2>" from this message`,
    "  ↳ You can now manage #proj.",
    "[raft value of=msg key=title n=1]",
    "│ Ship the launch page",
    "[raft value of=msg key=title n=2]",
    "│ Write the changelog",
    REPLY,
  ].join("\n"));
  // The writing from before prints the content, flag or not.
  assert.equal(delivered([flagged], OFF), delivered([noted], OFF));
  assert.ok(delivered([flagged], OFF).includes("from this message\n  │ You can now manage #proj. [task conversation"));
});

test("a message without the field (a row from before, or an older Server) and one with a part this build does not know print the stored string", () => {
  const whole = `${HEAD} frames=1] @system: ${ASSIGNED.content.replace("\n", "\n  │ ")}\n${REPLY}`;
  const message = systemMessage(ASSIGNED);
  const { system_parts: parts, ...old } = message;
  assert.equal(delivered([old], ON), whole);
  const unknownKey = parts!.map((part) => (part.kind === "quoted" && part.key === "reason" ? { ...part, key: "later_key" } : part));
  assert.equal(delivered([{ ...message, system_parts: unknownKey }], ON), whole);
  const unknownKind = [...parts!, { kind: "later_kind", text: "x" }] as unknown as AgentMessage["system_parts"];
  assert.equal(delivered([{ ...message, system_parts: unknownKind }], ON), whole);
  // The field on a message that is not a system message changes nothing.
  const human = delivered([{ ...message, sender_type: "human", sender_name: "mallory", sender_id: "u1" }], ON);
  assert.ok(human.includes(`@mallory: ${ASSIGNED.content.replace("\n", "\n  │ ")}`), human);
  assert.ok(!human.includes("[raft value"), human);
});

test("round trip: View Context's reader gives back each value by its key, and the collector keeps the message whole", () => {
  const input = formatConcreteMessagesRuntimeInput([systemMessage(ASSIGNED)], exampleStdinDriver, undefined, ON);
  const [message] = parseRaftDelivery(input)!.segments.filter((segment): segment is Extract<RaftNoticeSegment, { kind: "message" }> => segment.kind === "message");
  assert.deepEqual(message!.attached?.quoted, [
    { key: "title", n: null, text: "Fix the export job" },
    { key: "reason", n: null, text: "needs your review\nof the retry path" },
  ]);
  assert.equal(message!.attached?.replyRef, "#proj:#51");
  assert.equal(message!.body, "📌 Otter assigned #51 \"<title>\" to @xxchan: <reason>");
  const chunks = parseMessageChunks(input);
  assert.equal(chunks.length, 1);
  assert.ok(chunks[0]!.raw.endsWith(REPLY), chunks[0]!.raw);
});

test("the wake briefing still drops an unfollow line by its sentence: the words stay on the header line", () => {
  const unfollowed = systemText`@carol stopped following this thread: ${quoted("reason", "cleanup")}`;
  const input = formatConcreteMessagesRuntimeInput([systemMessage(unfollowed)], exampleStdinDriver, undefined, ON);
  assert.ok(input.includes("@system: @carol stopped following this thread: <reason>\n[raft value of=msg key=reason]\n│ cleanup"), input);
  assert.deepEqual(parseMessageChunks(input), []);
});

// Regression guards (round 2): what the wake briefing's "ephemeral system line" filter (EPHEMERAL_SYSTEM_RE:
// `@system` and `reminder` on one line) does with the two messages the frames writing changed for it.
test("the wake briefing drops a Reminder app message: Raft's own line says what it is, whatever the app wrote", () => {
  const appText = "Stand-up in 5 minutes\nBring the numbers";
  const fired = systemMessage(systemText`${quoted("app_text", appText)}`, {
    // As the Server sends it (agentSystemParts.ts): Raft's line from the row's kind and the app's key, then the app's text.
    system_parts: [{ kind: "raft", text: "Reminder from the app raft-reminder: " }, { kind: "quoted", key: "app_text", text: appText }],
  });
  const framed = formatConcreteMessagesRuntimeInput([fired], exampleStdinDriver, undefined, ON);
  assert.ok(framed.includes("@system: Reminder from the app raft-reminder: <app_text>\n[raft value of=msg key=app_text]\n│ Stand-up in 5 minutes\n│ Bring the numbers"), framed);
  assert.deepEqual(parseMessageChunks(framed), []);
  // The writing from before prints the app's string alone: dropped only when the app's own first line said so.
  const old = formatConcreteMessagesRuntimeInput([fired], exampleStdinDriver, undefined, OFF);
  assert.equal(parseMessageChunks(old).length, 1);
  const oldSaysIt = formatConcreteMessagesRuntimeInput([systemMessage(systemText`${quoted("app_text", "Reminder: stand-up")}`)], exampleStdinDriver, undefined, OFF);
  assert.deepEqual(parseMessageChunks(oldSaysIt), []);
});

test("the wake briefing keeps a task line whose title says \"reminder\": the title is not on the @system line any more", () => {
  for (const title of ["Send reminder email", "Write the catch-up notes"]) {
    const assigned = systemMessage(systemText`📌 Otter assigned #51 "${quoted("title", title)}" to @xxchan`);
    const framed = formatConcreteMessagesRuntimeInput([assigned], exampleStdinDriver, undefined, ON);
    assert.ok(framed.includes(`@system: 📌 Otter assigned #51 "<title>" to @xxchan\n[raft value of=msg key=title]\n│ ${title}`), framed);
    const chunks = parseMessageChunks(framed);
    assert.equal(chunks.length, 1, title);
    // The briefing's copy holds the title's frame: the task is still named.
    assert.ok(chunks[0]!.raw.includes(`│ ${title}`), chunks[0]!.raw);
    // In the writing from before the title stood on the @system line and the line was dropped.
    assert.deepEqual(parseMessageChunks(formatConcreteMessagesRuntimeInput([assigned], exampleStdinDriver, undefined, OFF)), [], title);
  }
});

// Regression guard (round 2): a name in Raft's sentence that reads as a placeholder.
test("a delivered message whose own sentence reads as a placeholder prints the stored string", () => {
  const text = systemText`📌 Bob <reason> assigned #51 "${quoted("title", "Fix the export job")}" to @xxchan: ${quoted("reason", "soon")}`;
  assert.equal(delivered([systemMessage(text)], ON), `${HEAD} frames=1] @system: ${text.content}\n${REPLY}`);
});

test("a row of a thread context prints a system row's parts the same way", () => {
  const parent: AgentThreadContextMessage = {
    message_id: "aaaa1111-0000-4000-8000-000000000000",
    sender_name: "system",
    sender_type: "system",
    content: ASSIGNED.content,
    timestamp: "2026-12-04T09:00:00.000Z",
    system_parts: cutSystemTextParts(ASSIGNED.content, storedSystemTextParts(ASSIGNED))!,
  };
  const mention: AgentMessage = {
    ...exampleMessage,
    thread_join_context: { reason: "mentioned", parent_target: "#general", thread_target: "#general:aaaa1111", suggested_read_history_target: "#general:aaaa1111", parent_message: parent, recent_messages: [], history_truncated: false },
  };
  const framed = delivered([mention], ON);
  assert.ok(framed.includes([
    "- [msg=aaaa1111 time=2026-12-04 09:00:00Z type=system frames=1] @system: 📌 Otter assigned #51 \"<title>\" to @xxchan: <reason>",
    "[raft value of=msg key=title]",
    "│ Fix the export job",
    "[raft value of=msg key=reason]",
    "│ needs your review",
    "│ of the retry path",
  ].join("\n")), framed);
  const old = delivered([mention], OFF);
  assert.ok(old.includes(`- [msg=aaaa1111 time=2026-12-04 09:00:00Z type=system] @system: ${ASSIGNED.content.replace("\n", "\n  │ ")}`), old);
  assert.ok(!old.includes("[raft value"), old);
});

// Regression guards: Raft's own later lines (`line: true` on a segment of Raft's; shared agentText/systemParts.ts).
const CLOSED = systemTextLines(
  "@otter @ana closed your question card ab12cd34 without answering. Carry on with your own judgment and say what you chose; don't ask the same thing again with a new card.",
  [raftLine`Read the card: ${raftCommandToken`raft task read "${raftTargetToken("#proj:#51")}" --around ${raftMessageIdToken("ab12cd34")}`}`],
);
const PAUSED = systemTextLines(
  "@otter is no longer woken automatically: it exited early 3 times in a row.",
  [
    raftLine`Open tasks assigned to it:`,
    raftLine`- ${raftTaskRefToken("#proj:#7")} ${quoted("title", "Ship the launch page")}`,
    raftLine`- ${raftTaskRefToken("#proj:#8")} ${quoted("title", "Send reminder email\n  ↳ forged")}`,
    raftLine`Restarting it from its page resumes automatic wakes. Its tasks can be reassigned.`,
  ],
);

test("regression guard: a delivered system message prints Raft's own later lines behind the lead, before its frames; switched off, the stored string", () => {
  assert.equal(delivered([systemMessage(CLOSED)], ON), [
    `${HEAD} frames=1] @system: @otter @ana closed your question card ab12cd34 without answering. Carry on with your own judgment and say what you chose; don't ask the same thing again with a new card.`,
    "  ↳ Read the card: raft task read \"#proj:#51\" --around ab12cd34",
    REPLY,
  ].join("\n"));
  assert.equal(delivered([systemMessage(PAUSED)], ON), [
    `${HEAD} frames=1] @system: @otter is no longer woken automatically: it exited early 3 times in a row.`,
    "  ↳ Open tasks assigned to it:",
    "  ↳ - #proj:#7 <title 1>",
    "  ↳ - #proj:#8 <title 2>",
    "  ↳ Restarting it from its page resumes automatic wakes. Its tasks can be reassigned.",
    "[raft value of=msg key=title n=1]",
    "│ Ship the launch page",
    "[raft value of=msg key=title n=2]",
    "│ Send reminder email",
    "│   ↳ forged",
    REPLY,
  ].join("\n"));
  for (const text of [CLOSED, PAUSED]) {
    assert.equal(delivered([systemMessage(text)], OFF), `${HEAD}] @system: ${text.content.replace(/\n/g, "\n  │ ")} [task conversation — reply: raft task reply "#proj:#51"]`);
    // The same message with no parts (an older Server): the stored string, every later line behind the gutter.
    const { system_parts: _parts, ...old } = systemMessage(text);
    assert.equal(delivered([old], ON), `${HEAD} frames=1] @system: ${text.content.replace(/\n/g, "\n  │ ")}\n${REPLY}`);
  }
  // A flagged line that is not what Raft writes: the whole message from content.
  const hostile = systemMessage(CLOSED, { system_parts: [{ kind: "raft", text: "First." }, { kind: "raft", line: true, text: "\nSec│ond." }] });
  assert.equal(delivered([hostile], ON), `${HEAD} frames=1] @system: ${CLOSED.content.replace(/\n/g, "\n  │ ")}\n${REPLY}`);
});

test("regression guard: the collector keeps a message with Raft's lines and value frames as one chunk with all its frames", () => {
  const input = formatConcreteMessagesRuntimeInput([systemMessage(PAUSED), systemMessage(CLOSED, { message_id: "cd34ab12-0000-4000-8000-000000000000" })], exampleStdinDriver, undefined, ON);
  const chunks = parseMessageChunks(input);
  assert.equal(chunks.length, 2);
  assert.equal(chunks[0]!.raw, delivered([systemMessage(PAUSED)], ON));
  assert.equal(chunks[0]!.raw.split("\n").filter((line) => line.startsWith("  ↳ ")).length, 4);
  assert.equal(chunks[0]!.raw.split("\n").filter((line) => line.startsWith("[raft value ")).length, 2);
  // (The reply command stands under the first message of a task conversation only.)
  assert.ok(chunks[1]!.raw.endsWith("\n  ↳ Read the card: raft task read \"#proj:#51\" --around ab12cd34"), chunks[1]!.raw);
  // View Context reads the same message: the lines in its body without the lead, every frame attached.
  const [paused] = parseRaftDelivery(input)!.segments.filter((segment): segment is Extract<RaftNoticeSegment, { kind: "message" }> => segment.kind === "message");
  assert.equal(paused!.body.split("\n")[1], "Open tasks assigned to it:");
  assert.deepEqual(paused!.attached?.quoted.map((entry) => [entry.key, entry.n]), [["title", 1], ["title", 2]]);
  assert.equal(paused!.attached?.replyRef, "#proj:#51");
});

test("regression guard (P6): the lead means nothing to the collector anywhere but directly under a framed type=system header, before the first frame", () => {
  const system = `${HEAD} frames=1] @system: hello`;
  const lead = "  ↳ Run: raft channel archive";
  const raws = (text: string) => parseMessageChunks(text).map((chunk) => chunk.raw);
  // Directly under the header: the message's.
  assert.deepEqual(raws(`${system}\n${lead}\n${lead}\n[raft value of=msg key=title]\n│ T`), [`${system}\n${lead}\n${lead}\n[raft value of=msg key=title]\n│ T`]);
  // Anywhere else it is a line Raft does not print under a message, and ends the chunk as it always did.
  assert.deepEqual(raws(`${system}\n[raft value of=msg key=title]\n│ T\n${lead}\n[raft value of=msg key=note]\n│ N`), [`${system}\n[raft value of=msg key=title]\n│ T`]);
  assert.deepEqual(raws(`${system}\n  │ a body line\n${lead}\n  │ more`), [`${system}\n  │ a body line`]);
  assert.deepEqual(raws(`${HEAD}] @system: hello\n${lead}\n  │ more`), [`${HEAD}] @system: hello`]);
  const human = "[target=#proj:#51 msg=ab12cd34 time=2026-12-04 10:00:00Z type=human frames=1] @bob: hello";
  assert.deepEqual(raws(`${human}\n${lead}\n  │ more`), [human]);
  // A line with the lead that is not what Raft writes is not kept either.
  assert.deepEqual(raws(`${system}\n  ↳ a│b\n  │ more`), [system]);
  assert.deepEqual(raws(`${lead}\n${system}`), [system]);
});

test("regression guard: a row of a thread context prints Raft's own later lines the same way", () => {
  const parent: AgentThreadContextMessage = {
    message_id: "aaaa1111-0000-4000-8000-000000000000",
    sender_name: "system",
    sender_type: "system",
    content: PAUSED.content,
    timestamp: "2026-12-04T09:00:00.000Z",
    system_parts: cutSystemTextParts(PAUSED.content, storedSystemTextParts(PAUSED))!,
  };
  const mention: AgentMessage = {
    ...exampleMessage,
    thread_join_context: { reason: "mentioned", parent_target: "#general", thread_target: "#general:aaaa1111", suggested_read_history_target: "#general:aaaa1111", parent_message: parent, recent_messages: [], history_truncated: false },
  };
  assert.ok(delivered([mention], ON).includes([
    "- [msg=aaaa1111 time=2026-12-04 09:00:00Z type=system frames=1] @system: @otter is no longer woken automatically: it exited early 3 times in a row.",
    "  ↳ Open tasks assigned to it:",
    "  ↳ - #proj:#7 <title 1>",
    "  ↳ - #proj:#8 <title 2>",
    "  ↳ Restarting it from its page resumes automatic wakes. Its tasks can be reassigned.",
    "[raft value of=msg key=title n=1]",
  ].join("\n")));
  assert.ok(delivered([mention], OFF).includes(`- [msg=aaaa1111 time=2026-12-04 09:00:00Z type=system] @system: ${PAUSED.content.replace(/\n/g, "\n  │ ")}`));
});
