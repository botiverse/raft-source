// A Raft system app's event on its three print paths (#wg-ax:#81, step 3):
// handed into a turn (live delivery), read back with `raft message check`, and
// on a page of `raft inbox read`. The event is a message-change notice, as the
// Server builds it (buildThirdPartyAgentMessage) and as its `inbox read` entry
// (inboxReadAppEntry).
//
// The writing from before the frames is pinned whole, with and without the
// marks the Server sends (`system_parts`): a reader that does not frame events
// prints the same bytes either way.
//
// In the frames writing the event that came with its marks is printed from
// them by one printer (shared formatAgentSystemAppEventLine): each path prints
// the same string. Hostile text in each field of the notice, on each path, is
// in columnZeroGuard.test.ts (the "framed message-change event" rows).
import assert from "node:assert/strict";
import {
  cutSystemTextParts,
  formatAgentInboxReadText,
  formatAgentMessages,
  formatAgentSystemAppEventLine,
  formatMessageChangeNotice,
  messageChangeNoticeText,
  parseRaftDelivery,
  storedSystemTextParts,
  type AgentMessage,
} from "@botiverse/raft-shared";

import { formatConcreteMessagesRuntimeInput } from "./agentRuntimeInput";
import { exampleStdinDriver } from "./axExampleFixtures";
import { parseMessageChunks } from "./wakeBriefingPanel";

const EVENT_ID = "8a095718-0000-4000-8000-000000000000";
const APP = "system.message-change-notices";
const HASH = "0".repeat(64);
const RESOURCE = "urn:raft:server:s1:agent-inbound";
const ITEM = `app:${APP}/msg/a1b2c3d4-0000-4000-8000-000000000000`;

const SUMMARY = [
  "@alice edited msg=a1b2c3d4 in #ops at 2026-11-27 09:12:00Z. You may have read the earlier text, or may still be shown it.",
  'To read it as it is now: raft message read --target "#ops" --around a1b2c3d4',
  "You acted on it:",
  "- your reply msg=e5f6a7b8 in #ops",
  'Next: check whether these still hold. To correct the reply, say so in a new message: raft message send --target "#ops"',
] as const;

/** The marks the Server sends with the event: its text cut into Raft's first line and each later line of Raft's own. */
const PARTS = [
  { kind: "raft", text: `System notification: ${SUMMARY[0]}` },
  ...SUMMARY.slice(1).map((line) => ({ kind: "raft", line: true, text: `\n${line}` })),
];

const PAYLOAD = {
  readOnLegacyPull: false, currentTurnOnly: false, editWakeSpent: false, wakeForAction: true,
  app_event: { app: "message-change-notices", kind: "message-change", channelId: "c0000000-0000-4000-8000-000000000000", messageId: "a1b2c3d4-0000-4000-8000-000000000000", change: "edited", actionChannelIds: [] },
};

/** The event as it is pushed and as `/events` hands it over. */
function pushed(marks: boolean): AgentMessage {
  return {
    channel_id: "third-party-agent-events:agent-1", channel_name: "third-party-agent-events:agent-1", channel_type: "dm",
    sender_id: APP, sender_type: "third_party_app", sender_name: APP, sender_description: APP,
    message_id: EVENT_ID, timestamp: "2026-11-27T09:12:00.000Z",
    content: `System notification: ${SUMMARY.join("\n")}\n\nevent_id: ${EVENT_ID}\npayload_hash: ${HASH}\nresource: ${RESOURCE}`,
    third_party_event: {
      id: EVENT_ID, kind: "notification", client_id: APP, client_name: APP, system_app: APP, inbox_item_target: ITEM,
      external_event_id: null, payload_hash: HASH, payload: PAYLOAD, expires_at: "2026-11-27T09:22:00.000Z",
      source: { client_id: APP, client_name: APP, oauth_client_id: APP, access_token_id_hash: null, resource: RESOURCE },
    },
    app_event: PAYLOAD.app_event,
    ...(marks ? { system_parts: PARTS } : {}),
  } as unknown as AgentMessage;
}

/** Its `inbox read` entry: the summary, every later line behind the body prefix, and no raw data. */
function readEntry(marks: boolean): AgentMessage {
  const message = pushed(marks);
  const { payload: _payload, payload_hash: _hash, source, ...event } = message.third_party_event!;
  const { resource: _resource, ...keptSource } = source;
  return {
    ...message,
    content: [`System notification: ${SUMMARY[0]}`, ...SUMMARY.slice(1).map((line) => `  │ ${line}`)].join("\n"),
    third_party_event: { ...event, source: keptSource },
  } as unknown as AgentMessage;
}

const live = (message: AgentMessage, frames: boolean) => formatConcreteMessagesRuntimeInput([message], exampleStdinDriver, undefined, { frames }).split("\n\n")[1]!;
const check = (message: AgentMessage, frames: boolean) => formatAgentMessages([message] as never, "cli", frames);
const page = (message: AgentMessage, frames: boolean) => formatAgentInboxReadText({
  response: { target: ITEM, kind: "app", entries: [], unreadBefore: 1, remaining: 0, remainingCapped: false, consumed: true, nextCursor: null, related: { target: "#ops" } } as never,
  entries: [message] as never,
}, "cli", frames);

const HEAD = `[target=agent-event:8a095718 msg=8a095718 time=2026-11-27 09:12:00Z type=third_party_app] @${APP} — ${APP}: System notification: `;

/** The writing from before the frames, of the pushed event: one body, then the payload as written. */
const OLD_PUSHED = [
  `${HEAD}${SUMMARY[0]}`,
  ...SUMMARY.slice(1).map((line) => `  │ ${line}`),
  "  │ ",
  `  │ event_id: ${EVENT_ID}`,
  `  │ payload_hash: ${HASH}`,
  `  │ resource: ${RESOURCE}`,
  "payload:",
  "{",
  '  "readOnLegacyPull": false,',
  '  "currentTurnOnly": false,',
  '  "editWakeSpent": false,',
  '  "wakeForAction": true,',
  '  "app_event": {',
  '    "app": "message-change-notices",',
  '    "kind": "message-change",',
  '    "channelId": "c0000000-0000-4000-8000-000000000000",',
  '    "messageId": "a1b2c3d4-0000-4000-8000-000000000000",',
  '    "change": "edited",',
  '    "actionChannelIds": []',
  "  }",
  "}",
].join("\n");

/** The writing from before the frames, of the read page. */
const OLD_PAGE = [
  "About #ops.",
  "",
  `${HEAD}${SUMMARY[0]}`,
  ...SUMMARY.slice(1).map((line) => `  │ ${line}`),
  "",
  'Full data of this event: raft message read --target "agent-event:8a095718"',
].join("\n");

test("the writing from before the frames, whole, on each path: the same bytes with the Server's marks and without them", () => {
  for (const marks of [false, true]) {
    assert.equal(live(pushed(marks), false), OLD_PUSHED, `live delivery, marks ${marks}`);
    assert.equal(check(pushed(marks), false), OLD_PUSHED, `raft message check, marks ${marks}`);
    assert.equal(page(readEntry(marks), false), OLD_PAGE, `raft inbox read, marks ${marks}`);
  }
});

test("an event without marks prints in the frames writing as it does in the writing from before", () => {
  assert.equal(live(pushed(false), true), OLD_PUSHED);
  assert.equal(check(pushed(false), true), OLD_PUSHED);
  assert.equal(page(readEntry(false), true), OLD_PAGE);
});

// ---------------------------------------------------------------------------
// The frames writing: the event printed from its marks, by one printer.
// ---------------------------------------------------------------------------
// Before this build a reader did nothing with the marks: both writers passed "not framed" for an event in their own code (shared
// formatAgentMessageLine's event branch; formatIncomingMessage's `!message.third_party_event`), and `system_parts` was read only
// under a framed header, from a `type=system` sender. The frames writing with marks was then OLD_PUSHED and OLD_PAGE, as it
// still is without them (above) and for a reader of that build.

/** The event in the frames writing: Raft's first line on the header line, each later line of Raft's own behind the lead, the last the command that reads the event whole; no bookkeeping line, no payload. */
const FULL_DATA = '  ↳ Full data of this event: raft message read --target "agent-event:8a095718"';
const FRAMED = [
  `[target=agent-event:8a095718 msg=8a095718 time=2026-11-27 09:12:00Z type=third_party_app frames=1] @${APP}: System notification: ${SUMMARY[0]}`,
  ...SUMMARY.slice(1).map((line) => `  ↳ ${line}`),
  FULL_DATA,
].join("\n");

test("live delivery prints the event from its marks", () => {
  assert.equal(live(pushed(true), true), FRAMED);
  assert.equal(live(pushed(true), true), formatAgentSystemAppEventLine(pushed(true) as never));
});

test("raft message check prints the same event the same", () => {
  assert.equal(check(pushed(true), true), FRAMED);
  assert.equal(check(pushed(true), true), live(pushed(true), true));
});

test("a raft inbox read page prints the same event the same, between its own lines", () => {
  const printed = page(readEntry(true), true);
  // The event's own last line says where its data is: the page does not say it again under it.
  assert.equal(printed, ["About #ops.", "", FRAMED].join("\n"));
  assert.equal(printed.split("\n\n")[1], live(pushed(true), true));
  assert.equal(printed.split("\n\n")[1], check(pushed(true), true));
});

test("the three paths print one string for every notice the Server sends with marks, and Raft's lines are the stored text's lines", () => {
  const MSG = "a1b2c3d4-0000-4000-8000-000000000000";
  const reply = { kind: "reply" as const, messageId: "e5f6a7b8-0000-4000-8000-000000000000", target: "#ops:3f2a1c9e" };
  const notices = [
    { change: "edited" as const, content: "", actedOn: [] },
    { change: "deleted" as const, actedOn: [] },
    { change: "deleted" as const, actedOn: [reply, { kind: "task" as const, ref: "#ops:#12" }, { kind: "forward" as const, messageId: "0a1b2c3d-0000-4000-8000-000000000000", target: "dm:@bob" }] },
    { change: "edited" as const, content: "", target: "#ops:#12", actedOn: [{ ...reply, target: "#ops:#12" }] },
  ].map((over) => ({ messageId: MSG, target: "#ops", at: "2026-11-27T09:12:00.000Z", author: { name: "alice" }, ...over }));
  for (const notice of notices) {
    const summary = formatMessageChangeNotice(notice);
    const text = messageChangeNoticeText(notice)!;
    assert.equal(text.content, summary);
    const [first, ...rest] = cutSystemTextParts(text.content, storedSystemTextParts(text)) ?? [{ kind: "raft" as const, text: text.content }];
    const parts = [{ kind: "raft", text: `System notification: ${first!.text}` }, ...rest];
    const lines = summary.split("\n");
    const message = { ...pushed(false), content: `System notification: ${summary}\n\nevent_id: ${EVENT_ID}\npayload_hash: ${HASH}\nresource: ${RESOURCE}`, system_parts: parts } as unknown as AgentMessage;
    const entry = { ...readEntry(false), content: [`System notification: ${lines[0]}`, ...lines.slice(1).map((line) => `  │ ${line}`)].join("\n"), system_parts: parts } as unknown as AgentMessage;
    const expected = [`[target=agent-event:8a095718 msg=8a095718 time=2026-11-27 09:12:00Z type=third_party_app frames=1] @${APP}: System notification: ${lines[0]}`, ...lines.slice(1).map((line) => `  ↳ ${line}`), FULL_DATA].join("\n");
    assert.equal(live(message, true), expected);
    assert.equal(check(message, true), expected);
    assert.equal(page(entry, true).split("\n\n")[1], expected);
  }
});

test("a re-delivered event (a note before its text) and an event whose content is not the marked text print from their content", () => {
  const redelivered = { ...pushed(true), content: `This event was created at 2026-11-27 09:12:00Z and is delivered late.\n\n${pushed(true).content}` } as AgentMessage;
  const changed = { ...pushed(true), content: pushed(true).content.replace("@alice", "@alicf") } as AgentMessage;
  for (const message of [redelivered, changed]) {
    const { system_parts: _marks, ...unmarked } = message as AgentMessage & { system_parts?: unknown };
    assert.equal(live(message, true), live(unmarked as AgentMessage, true));
    assert.equal(check(message, true), check(unmarked as AgentMessage, true));
    assert.equal(live(message, true).includes("frames=1"), false);
    assert.ok(live(message, true).includes(`  │ payload_hash: ${HASH}`));
  }
});

test("the framed event is one message to the readers of a delivery: its later lines its body, nothing of it a frame", () => {
  const input = formatConcreteMessagesRuntimeInput([pushed(true)], exampleStdinDriver, undefined, { frames: true });
  const messages = parseRaftDelivery(input)!.segments.filter((segment) => segment.kind === "message");
  assert.equal(messages.length, 1);
  assert.equal((messages[0] as { body: string }).body, [`System notification: ${SUMMARY[0]}`, ...SUMMARY.slice(1), FULL_DATA.slice(4)].join("\n"));
  const chunks = parseMessageChunks(input);
  assert.equal(chunks.length, 1);
  assert.equal(chunks[0]!.raw, FRAMED);
});

test("a page of two framed events says where each one's data is on its own last line; a page with an event without marks keeps the page's line", () => {
  const second = { ...readEntry(true), message_id: "9b1a6829-0000-4000-8000-000000000000", third_party_event: { ...readEntry(true).third_party_event!, id: "9b1a6829-0000-4000-8000-000000000000" } } as AgentMessage;
  const pageOf = (entries: AgentMessage[]) => formatAgentInboxReadText({
    response: { target: ITEM, kind: "app", entries: [], unreadBefore: 2, remaining: 0, remainingCapped: false, consumed: true, nextCursor: null } as never,
    entries: entries as never,
  }, "cli", true);
  assert.equal(pageOf([readEntry(true), second]), [FRAMED, FRAMED.replaceAll("8a095718", "9b1a6829")].join("\n"));
  assert.equal(pageOf([readEntry(true), readEntry(false)]).split("\n").at(-1), 'Full data of one event: raft message read --target "agent-event:<id>"');
});
