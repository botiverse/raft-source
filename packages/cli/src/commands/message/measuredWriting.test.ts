// A read page is printed in the writing the Server measured it in
// (`measured_writing`), so the page on screen is the page that was fitted to
// the budget, whichever of the Server and this CLI is the newer:
//   - this CLI against a Server that names the frames writing: frames;
//   - this CLI against an older or rolled-back Server (no field): the
//     writing from before, although this CLI's own default is frames.
// (A CLI from before the frames writing declares nothing, is measured in the
// writing from before and gets no field: the Server's tests.)
import assert from "node:assert/strict";
import { test } from "vitest";

import { AGENT_READ_PAGE_BUDGET, agentReadTextSize, fitAgentReadPage, formatAgentHistoryMessageLine, RAFT_MESSAGE_FRAMES_WRITING } from "@botiverse/raft-shared";

import { formatInboxRead } from "../inbox/_format";
import { formatHistory, formatMessages } from "./_format";

const uuid = (n: number) => `${String(n).padStart(8, "0")}-1111-4222-8333-444455556666`;
/** A row the two writings print differently: a described sender, an attachment, a task. */
function row(n: number, lines: number) {
  return {
    id: uuid(n),
    message_id: uuid(n),
    seq: 1000 + n,
    channel_type: "channel",
    channel_name: "eng",
    timestamp: "2026-11-27T11:39:29.000Z",
    sender_type: "agent",
    sender_name: "cody",
    sender_description: "Writes the release notes and keeps the changelog honest",
    content: Array.from({ length: lines }, (_, index) => `line ${index} of message ${n}`).join("\n"),
    attachments: [{ id: uuid(900 + n), filename: `report-${n}.pdf` }],
    source_tasks: [{ number: n + 1, status: "todo" }],
  };
}

/** The rows a Server keeps for a page it measures in `frames` (oldest first, as `--after` does). */
function serverPage(frames: boolean) {
  const rows = Array.from({ length: 40 }, (_, n) => row(n, 28));
  const sizes = rows.map((message, index) => agentReadTextSize(formatAgentHistoryMessageLine("#eng", message as never, index, rows.length, { frames })));
  const fit = fitAgentReadPage(sizes, { kind: "oldest" });
  assert.ok(fit.end - fit.start > 1 && fit.end - fit.start < rows.length, "the budget cuts the page");
  return rows.slice(fit.start, fit.end);
}

/** The rows of a printed window: everything after its header lines. */
function printedRows(text: string): { bytes: number; lines: number } {
  const body = text.slice(text.indexOf("[1/"));
  return agentReadTextSize(body);
}

test("this CLI's default is the frames writing", () => {
  assert.equal(RAFT_MESSAGE_FRAMES_WRITING, true);
});

test("message read against an older or rolled-back Server (no measured_writing): the page is printed in the writing from before and stays within the budget it was measured to", () => {
  const messages = serverPage(false);
  const text = formatHistory("#eng", { messages, has_older: false, has_newer: true, cut_for_size: "newer" } as never, { after: 999 });
  assert.doesNotMatch(text, /frames=1|\[raft /);
  assert.match(text, /@cody — Writes the release notes and keeps the changelog honest: line 0 of message 0\n/);
  const printed = printedRows(text);
  assert.ok(printed.bytes <= AGENT_READ_PAGE_BUDGET.maxBytes && printed.lines <= AGENT_READ_PAGE_BUDGET.maxLines, JSON.stringify(printed));
  // What the rule prevents: the same page in this CLI's default writing is over the budget.
  const inFrames = printedRows(formatHistory("#eng", { messages, has_older: false, has_newer: true, cut_for_size: "newer", measured_writing: "frames" } as never, { after: 999 }));
  assert.ok(inFrames.bytes > AGENT_READ_PAGE_BUDGET.maxBytes, JSON.stringify(inFrames));
  // --unread prints its window by the same rule.
  const unread = formatHistory("#eng", { messages, has_older: false, has_newer: true, last_read_seq: 999, unread_after_seq: 999, read_through_seq: 1000 + messages.length - 1 } as never, { unread: true });
  assert.doesNotMatch(unread, /frames=1|\[raft /);
});

test("message read against a Server that measured in frames (measured_writing: frames): the page is printed in frames and stays within the budget", () => {
  const messages = serverPage(true);
  const text = formatHistory("#eng", { messages, has_older: false, has_newer: true, cut_for_size: "newer", measured_writing: "frames" } as never, { after: 999 });
  assert.match(text, /frames=1\] @cody: line 0 of message 0\n/);
  assert.match(text, /\n\[raft about who=@cody by=self\]\n│ Writes the release notes/);
  const printed = printedRows(text);
  assert.ok(printed.bytes <= AGENT_READ_PAGE_BUDGET.maxBytes && printed.lines <= AGENT_READ_PAGE_BUDGET.maxLines, JSON.stringify(printed));
  const unread = formatHistory("#eng", { messages, has_older: false, has_newer: true, last_read_seq: 999, unread_after_seq: 999, read_through_seq: 1000 + messages.length - 1, measured_writing: "frames" } as never, { unread: true });
  assert.match(unread, /frames=1\] @cody: /);
});

test("a measured_writing this CLI does not know is the writing from before", () => {
  const text = formatHistory("#eng", { messages: [row(0, 1)], has_older: false, has_newer: false, measured_writing: "frames-2" } as never);
  assert.doesNotMatch(text, /frames=1/);
});

test("message resolve prints in the writing it is told (the one its response names); message check keeps the writers' switch", () => {
  assert.doesNotMatch(formatMessages([row(0, 1)] as never, false), /frames=1/);
  assert.match(formatMessages([row(0, 1)] as never, true), /frames=1\] @cody: /);
  assert.match(formatMessages([row(0, 1)] as never), /frames=1\] @cody: /);
});

test("inbox read of a conversation: the page is printed in the writing its response names; no field is the writing from before", () => {
  const base = { target: "#eng", kind: "conversation", entries: [], unreadBefore: 2, remaining: 0, remainingCapped: false, consumed: true, nextCursor: null };
  const entries = [row(0, 1), row(1, 1)];
  assert.doesNotMatch(formatInboxRead({ response: base, entries } as never), /frames=1|\[raft /);
  assert.match(formatInboxRead({ response: { ...base, measured_writing: "frames" }, entries } as never), /frames=1\] @cody: /);
});
