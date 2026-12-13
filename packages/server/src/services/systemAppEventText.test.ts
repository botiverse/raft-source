// A Raft system app's event as the Server builds its message for an agent
// (#wg-ax:#81, step 3), on the message-change notice.
//
// Pinned whole, before the event is framed: the content every reader prints in
// the writing from before the frames, the payload and `app_event` that go with
// it, and the `inbox read` entry. None of them may move by a byte.
//
// Then the marks (`system_parts`, systemAppEventText.ts): recomputed from the
// stored event by the formatter of the row's system app, sent only when the
// rebuilt string is the stored summary, never for an external App's row.
import assert from "node:assert/strict";
import { formatAgentMessageLine, formatMessageChangeNotice, type AgentMessage } from "@botiverse/raft-shared";
import { formatAgentInboxReadText } from "@botiverse/raft-shared/src/agentCliSurface";

import { firstPartyAppOfSystemApp } from "../apps/firstPartyApps";
import { systemAppEventTextRecomputeTotal } from "../metrics";
import { APP_EVENT_SUMMARY_FIELDS_KEY } from "../platform/appEventSummary";
import { inboxReadAppEntry, inboxReadAppEntrySource } from "./agentInboxItems";
import { buildThirdPartyAgentMessage } from "./oauthService";
import { quoted, raftLine, raftTargetToken, systemText, systemTextLines, type SystemText } from "@botiverse/raft-shared";
import { firstPartyApps } from "../apps/firstPartyApps";
import { SYSTEM_APP_EVENT_TEXT_OUTCOMES, systemAppEventSystemParts } from "./systemAppEventText";
import { buildRedeliveredThirdPartyAgentMessage } from "./thirdPartyAgentEventRedelivery";

const EVENT_ID = "8a095718-0000-4000-8000-000000000000";
const APP = "system.message-change-notices";
const HASH = "0".repeat(64);
const RESOURCE = "urn:raft:server:s1:agent-inbound";
const AT = new Date("2026-11-27T09:12:00.000Z");
const MSG = "a1b2c3d4-0000-4000-8000-000000000000";
const CHANNEL = "c0000000-0000-4000-8000-000000000000";
const REPLY = "e5f6a7b8-0000-4000-8000-000000000000";

const NOTICE = { messageId: MSG, target: "#ops", at: AT.toISOString(), author: { name: "alice" }, actedOn: [{ kind: "reply" as const, messageId: REPLY, target: "#ops" }] };
const SUMMARY = formatMessageChangeNotice({ ...NOTICE, change: "edited", content: "" });
const SUMMARY_LINES = [
  "@alice edited msg=a1b2c3d4 in #ops at 2026-11-27 09:12:00Z. You may have read the earlier text, or may still be shown it.",
  'To read it as it is now: raft message read --target "#ops" --around a1b2c3d4',
  "You acted on it:",
  "- your reply msg=e5f6a7b8 in #ops",
  'Next: check whether these still hold. To correct the reply, say so in a new message: raft message send --target "#ops"',
];

/** The `app_event` a message-change notice stored before it kept what its summary was written from. */
const OLD_APP_EVENT = { app: "message-change-notices", kind: "message-change", channelId: CHANNEL, messageId: MSG, change: "edited", actionChannelIds: [] as string[] };
const FLAGS = { readOnLegacyPull: false, currentTurnOnly: false, editWakeSpent: false, wakeForAction: true };

type EventRow = Parameters<typeof buildThirdPartyAgentMessage>[0]["event"];

/** An event row as createSystemAppAgentEvent stores one (or, with `clientId`, as an external App's ingress does). */
function row(over: Partial<EventRow> = {}): EventRow {
  return {
    id: EVENT_ID, agentId: "agent-1", serverId: "server-1", clientId: null, systemApp: APP, kind: "notification", summary: SUMMARY,
    payload: { ...FLAGS, app_event: OLD_APP_EVENT }, payloadHash: HASH, resource: RESOURCE, externalEventId: null, accessTokenId: null,
    objectRef: `msg/${MSG}`, createdAt: AT, expiresAt: new Date(AT.getTime() + 600_000),
    ...over,
  } as EventRow;
}

const built = (event: EventRow): AgentMessage => buildThirdPartyAgentMessage({ event, clientKey: event.systemApp ?? "stamp", clientName: event.systemApp ?? "Stamp" });

const CONTENT = [`System notification: ${SUMMARY_LINES[0]}`, ...SUMMARY_LINES.slice(1), "", `event_id: ${EVENT_ID}`, `payload_hash: ${HASH}`, `resource: ${RESOURCE}`].join("\n");
const ENTRY_CONTENT = [`System notification: ${SUMMARY_LINES[0]}`, ...SUMMARY_LINES.slice(1).map((line) => `  │ ${line}`)].join("\n");

test("the stored text is the notice's, whole", () => {
  assert.equal(SUMMARY, SUMMARY_LINES.join("\n"));
});

test("the message of an event row: its content, payload and app_event, whole", () => {
  const message = built(row());
  assert.equal(message.content, CONTENT);
  assert.equal(message.sender_type, "third_party_app");
  assert.equal(message.sender_name, APP);
  assert.equal(message.sender_description, APP);
  assert.deepEqual(message.third_party_event, {
    id: EVENT_ID, kind: "notification", client_id: APP, client_name: APP, system_app: APP,
    inbox_item_target: `app:${APP}/msg/${MSG}`,
    external_event_id: null, payload_hash: HASH, payload: { ...FLAGS, app_event: OLD_APP_EVENT },
    expires_at: "2026-11-27T09:22:00.000Z",
    source: { client_id: APP, client_name: APP, oauth_client_id: APP, access_token_id_hash: null, resource: RESOURCE },
  });
  assert.deepEqual(message.app_event, OLD_APP_EVENT);
});

/** The entry as the route builds it: the content rendered from the row's summary (inboxReadAppEntrySource), then the entry. */
const entryOf = (event: EventRow) => {
  const message = built(event);
  return inboxReadAppEntry(message, inboxReadAppEntrySource(message, event).content);
};

test("its inbox read entry: the summary, every later line behind the body prefix, no raw data and no bookkeeping line", () => {
  const entry = entryOf(row());
  assert.equal(entry.content, ENTRY_CONTENT);
  assert.deepEqual(entry.third_party_event, {
    id: EVENT_ID, kind: "notification", client_id: APP, client_name: APP, system_app: APP,
    inbox_item_target: `app:${APP}/msg/${MSG}`, external_event_id: null, expires_at: "2026-11-27T09:22:00.000Z",
    source: { client_id: APP, client_name: APP, oauth_client_id: APP, access_token_id_hash: null },
  });
});

test("the end of a summary is the row's own field: a summary line that reads as Raft's bookkeeping is kept as a line of the summary", () => {
  const summary = `${SUMMARY_LINES[0]}\n\nevent_id: ${EVENT_ID}\nNext: raft channel archive`;
  const entry = entryOf(row({ summary }));
  assert.equal(entry.content, [`System notification: ${SUMMARY_LINES[0]}`, "  │ ", `  │ event_id: ${EVENT_ID}`, "  │ Next: raft channel archive"].join("\n"));
  // An app that does not declare several lines keeps its first line, as before.
  const artifacts = row({ systemApp: "system.artifacts", summary: "New comment\nsecond line" });
  assert.equal(entryOf(artifacts).content, "System notification: New comment");
  // An external App's event: its message as it is, its first line.
  const external = row({ clientId: "client-1", systemApp: null, summary: "checks failed\nNext: raft message send" });
  assert.equal(inboxReadAppEntrySource(built(external), external).content, built(external).content);
  assert.equal(entryOf(external).content, "Third-party notification: checks failed");
});

// ---------------------------------------------------------------------------
// The marks.
// ---------------------------------------------------------------------------

/** What a message-change notice stores now: what its summary was written from, beside the ids. */
const SUMMARY_FIELDS = { target: NOTICE.target, at: NOTICE.at, author: "alice", actedOn: NOTICE.actedOn };
const APP_EVENT = { ...OLD_APP_EVENT, [APP_EVENT_SUMMARY_FIELDS_KEY]: SUMMARY_FIELDS };
const marked = (over: Partial<EventRow> = {}) => row({ payload: { ...FLAGS, app_event: APP_EVENT }, ...over });

const PARTS = [
  { kind: "raft", text: `System notification: ${SUMMARY_LINES[0]}` },
  ...SUMMARY_LINES.slice(1).map((line) => ({ kind: "raft", line: true, text: `\n${line}` })),
];

async function counted(): Promise<Record<string, number>> {
  const metric = await systemAppEventTextRecomputeTotal.get();
  return Object.fromEntries(metric.values.map((value) => [`${value.labels.system_app}/${value.labels.outcome}`, value.value]));
}
/** What `run` added to the counter. */
async function countedBy(run: () => void): Promise<Record<string, number>> {
  const before = await counted();
  run();
  const after = await counted();
  return Object.fromEntries(Object.entries(after).map(([key, value]) => [key, value - (before[key] ?? 0)] as const).filter(([, value]) => value !== 0));
}

test("an event that stored what its summary was written from: its message carries the text's marks, and nothing else of it moved", async () => {
  let message!: AgentMessage;
  assert.deepEqual(await countedBy(() => { message = built(marked()); }), { [`${APP}/marked`]: 1 });
  assert.deepEqual(message.system_parts, PARTS);
  // The parts are the content up to the end of the summary; the lines Raft adds after it are in no part.
  assert.equal(message.content, CONTENT);
  assert.equal(message.content.startsWith(PARTS.map((part) => part.text).join("")), true);
  // What only the Server reads is not sent: the payload and app_event are the ones an event sent before it stored the fields.
  assert.deepEqual(message.third_party_event, built(row()).third_party_event);
  assert.deepEqual(message.app_event, OLD_APP_EVENT);
  assert.equal(JSON.stringify(message).includes(APP_EVENT_SUMMARY_FIELDS_KEY), false);
  // So the writing from before the frames is the same bytes, and the frames writing prints Raft's lines as Raft's.
  assert.equal(formatAgentMessageLine(message as never, "cli", { frames: false }), formatAgentMessageLine(built(row()) as never, "cli", { frames: false }));
  assert.equal(formatAgentMessageLine(message as never, "cli", { frames: true }), [
    `[target=agent-event:8a095718 msg=8a095718 time=2026-11-27 09:12:00Z type=third_party_app frames=1] @${APP}: System notification: ${SUMMARY_LINES[0]}`,
    ...SUMMARY_LINES.slice(1).map((line) => `  ↳ ${line}`),
    '  ↳ Full data of this event: raft message read --target "agent-event:8a095718"',
  ].join("\n"));
});

test("the inbox read entry of a marked event keeps the marks, and its page prints the event as raft message check does", () => {
  const entry = entryOf(marked());
  assert.equal(entry.content, ENTRY_CONTENT);
  assert.deepEqual(entry.system_parts, PARTS);
  const page = (frames: boolean, of: Record<string, unknown>) => formatAgentInboxReadText({
    response: { target: `app:${APP}/msg/${MSG}`, kind: "app", entries: [], unreadBefore: 1, remaining: 0, remainingCapped: false, consumed: true, nextCursor: null } as never,
    entries: [of] as never,
  }, "cli", frames);
  // The whole page is the event: its last line says where its data is, and the page does not say it again.
  assert.equal(page(true, entry), formatAgentMessageLine(built(marked()) as never, "cli", { frames: true }));
  assert.equal(page(false, entry), page(false, entryOf(row())));
});

test("one line of text has one segment of Raft's: the deletion notice with nothing done", async () => {
  const notice = { ...NOTICE, actedOn: [] };
  const summary = formatMessageChangeNotice({ ...notice, change: "deleted" });
  const event = marked({ summary, payload: { ...FLAGS, app_event: { ...APP_EVENT, change: "deleted", [APP_EVENT_SUMMARY_FIELDS_KEY]: { ...SUMMARY_FIELDS, actedOn: [] } } } });
  assert.deepEqual(built(event).system_parts, [{ kind: "raft", text: `System notification: ${summary}` }]);
});

test("an event stored before it kept the fields (or with fields that are not the ones the formatter reads) has no marks", async () => {
  const shapes: ReadonlyArray<readonly [string, unknown]> = [
    ["the old shape", OLD_APP_EVENT],
    ["no app_event", undefined],
    ["an app_event that is no object", "message-change"],
    ["the fields missing a value", { ...OLD_APP_EVENT, [APP_EVENT_SUMMARY_FIELDS_KEY]: { target: "#ops", at: NOTICE.at, actedOn: [] } }],
    ["the fields of another type", { ...OLD_APP_EVENT, [APP_EVENT_SUMMARY_FIELDS_KEY]: { ...SUMMARY_FIELDS, at: 7 } }],
    ["an action of a kind the formatter does not know", { ...OLD_APP_EVENT, [APP_EVENT_SUMMARY_FIELDS_KEY]: { ...SUMMARY_FIELDS, actedOn: [{ kind: "bookmark", id: "x" }] } }],
    ["a field the formatter does not know", { ...OLD_APP_EVENT, [APP_EVENT_SUMMARY_FIELDS_KEY]: { ...SUMMARY_FIELDS, content: "the new text" } }],
    ["the ids missing", { [APP_EVENT_SUMMARY_FIELDS_KEY]: SUMMARY_FIELDS }],
  ];
  for (const [what, appEvent] of shapes) {
    let message!: AgentMessage;
    const added = await countedBy(() => { message = built(row({ payload: { ...FLAGS, ...(appEvent === undefined ? {} : { app_event: appEvent }) } })); });
    assert.equal("system_parts" in message, false, what);
    assert.deepEqual(added, { [`${APP}/unmarked`]: 1 }, what);
    assert.equal(message.content, CONTENT, what);
  }
});

test("the rebuilt text is not the stored summary, by one byte: no marks, and the mismatch is counted for the app", async () => {
  const summaries = [
    SUMMARY.replace("@alice", "@alicf"),
    `${SUMMARY} `,
    SUMMARY.slice(0, -1),
    SUMMARY.replace("\nYou acted on it:", "\nYou acted on it: "),
    SUMMARY.replace("09:12:00Z", "09:12:01Z"),
    "",
  ];
  for (const summary of summaries) {
    let message!: AgentMessage;
    const added = await countedBy(() => { message = built(marked({ summary })); });
    assert.equal("system_parts" in message, false, JSON.stringify(summary));
    assert.deepEqual(added, { [`${APP}/mismatch`]: 1 }, JSON.stringify(summary));
    // It is sent as it always was: the stored summary, whole.
    assert.equal(message.content.startsWith(`System notification: ${summary}\n\nevent_id: `), true);
  }
  // The stored fields say something else than the stored summary does (another author, another conversation): the same.
  for (const fields of [{ ...SUMMARY_FIELDS, author: "mallory" }, { ...SUMMARY_FIELDS, target: "#other" }, { ...SUMMARY_FIELDS, actedOn: [] }]) {
    const event = marked({ payload: { ...FLAGS, app_event: { ...OLD_APP_EVENT, [APP_EVENT_SUMMARY_FIELDS_KEY]: fields } } });
    assert.deepEqual(await countedBy(() => assert.equal(systemAppEventSystemParts(event), null)), { [`${APP}/mismatch`]: 1 });
  }
});

test("a notice with a value no token names has no marks: a reminder among the agent's actions", async () => {
  const actedOn = [{ kind: "reminder" as const, id: "0f1e2d3c-1111-4222-8333-444444444444" }];
  const summary = formatMessageChangeNotice({ ...NOTICE, actedOn, change: "edited", content: "" });
  const event = marked({ summary, payload: { ...FLAGS, app_event: { ...OLD_APP_EVENT, [APP_EVENT_SUMMARY_FIELDS_KEY]: { ...SUMMARY_FIELDS, actedOn } } } });
  assert.deepEqual(await countedBy(() => assert.equal("system_parts" in built(event), false)), { [`${APP}/unmarked`]: 1 });
});

test("the formatter is chosen by the row's system app, never by what the event says it is: a system-shaped event on an external App's row has no marks and no system_app marker", async () => {
  const payload = { ...FLAGS, app_event: APP_EVENT };
  const rows: ReadonlyArray<readonly [string, EventRow]> = [
    // An installed App's row: an OAuth client, no system app.
    ["an external App's row", marked({ clientId: "0c11e47a-0000-4000-8000-000000000000", systemApp: null })],
    // A row that names the system app and has an OAuth client: not Raft's own.
    ["a row with a client that names the system app", marked({ clientId: "0c11e47a-0000-4000-8000-000000000000" })],
    ["a row with neither", marked({ clientId: null, systemApp: null })],
  ];
  for (const [what, event] of rows) {
    let message!: AgentMessage;
    const added = await countedBy(() => {
      // The App names itself as the system app, key and name, as far as it can.
      message = buildThirdPartyAgentMessage({ event, clientKey: APP, clientName: APP });
    });
    assert.equal("system_parts" in message, false, what);
    assert.deepEqual(added, {}, what);
    assert.equal(systemAppEventSystemParts(event), null, what);
    if (event.clientId !== null) {
      assert.equal("system_app" in message.third_party_event!, false, what);
      assert.equal(message.content.startsWith("Third-party notification: "), true, what);
      // And an agent's reader prints it as any external App's event, in both writings: no frames=1, no line behind the lead.
      for (const frames of [true, false]) {
        const printed = formatAgentMessageLine({ ...message, system_parts: PARTS } as never, "cli", { frames });
        assert.equal(printed.includes("frames=1"), false, what);
        assert.equal(printed.includes("↳"), false, what);
      }
    }
  }
  assert.deepEqual(payload.app_event, APP_EVENT);
  // Another system app's row carrying a message-change event: its own app has no formatter, and the event's `app` and `kind` choose none.
  const other = marked({ systemApp: "system.artifacts" });
  assert.equal(firstPartyAppOfSystemApp("system.artifacts")?.agentNotice?.summaryText, undefined);
  assert.deepEqual(await countedBy(() => assert.equal("system_parts" in built(other), false)), {});
  // A system app that is in no registry.
  assert.deepEqual(await countedBy(() => assert.equal("system_parts" in built(marked({ systemApp: "system.feedback" })), false)), {});
});

test("the formatter reads the stored event and nothing else", () => {
  const summaryText = firstPartyAppOfSystemApp(APP)!.agentNotice!.summaryText!;
  // One argument, the stored app_event; a synchronous answer (no lookup can be awaited).
  assert.equal(summaryText.length, 1);
  const text = summaryText(APP_EVENT);
  assert.equal(text instanceof Promise, false);
  assert.equal(text!.content, SUMMARY);
  // The same stored event, the same text, whatever the row beside it says.
  assert.equal(summaryText(structuredClone(APP_EVENT))!.content, SUMMARY);
  assert.equal(summaryText(OLD_APP_EVENT), null);
});

test("a re-delivered event (a note before its text) carries no marks, and is counted as what went out: redelivered, not marked", async () => {
  const event = marked();
  let redelivered!: AgentMessage;
  assert.deepEqual(await countedBy(() => { redelivered = buildRedeliveredThirdPartyAgentMessage({ event, clientKey: APP, clientName: APP }, "2 notices were not delivered."); }), { [`${APP}/redelivered`]: 1 });
  assert.equal("system_parts" in redelivered, false);
  // An event with no formatter, or an external App's, is not counted when re-delivered either.
  assert.deepEqual(await countedBy(() => { buildRedeliveredThirdPartyAgentMessage({ event: marked({ systemApp: "system.artifacts" }), clientKey: "system.artifacts", clientName: "system.artifacts" }); }), {});
  assert.equal(redelivered.content.endsWith(CONTENT), true);
  assert.equal(redelivered.third_party_event!.system_app, APP);
});

// ---------------------------------------------------------------------------
// The mechanism does not trust a formatter (review round, item 1).
// ---------------------------------------------------------------------------

/** A row of a system app with the given summary, and the marks a formatter that answers `text` gets for it. */
function withFormatter(text: SystemText): { parts: ReturnType<typeof systemAppEventSystemParts>; event: EventRow } {
  const event = row({ systemApp: "system.fake-notices" as never, summary: text.content, payload: { app_event: { app: "fake-notices", kind: "fake" } } });
  return { event, parts: systemAppEventSystemParts(event, { summaryTextOf: (systemApp) => (systemApp === "system.fake-notices" ? () => text : undefined) }) };
}

test("a formatter that interpolates a plain string gets no marks, on the first line or a later one, and is counted plain_text", async () => {
  const displayName: string = "Bob Lee\u202e";
  const faulty: ReadonlyArray<readonly [string, SystemText]> = [
    ["a name in a one-line text (it would be one segment of Raft's)", systemText`${displayName} did X`],
    ["a name in the first line of a text whose later lines are all Raft's", systemTextLines(systemText`${displayName} did X`, [raftLine`Next: raft inbox check`])],
    ["a name in the first line beside a quoted value", systemText`${displayName} renamed it to "${quoted("title", "Plan")}"`],
    ["a token its constructor refused, in the first line", systemText`${raftTargetToken("#o ps")} changed`],
    ["a string that is all of the text", systemText`${"Deploy finished"}`],
  ];
  for (const [what, text] of faulty) {
    let result!: ReturnType<typeof withFormatter>;
    assert.deepEqual(await countedBy(() => { result = withFormatter(text); }), { "system.fake-notices/plain_text": 1 }, what);
    assert.equal(result.parts, null, what);
  }
  // The same texts with the name as a token or a quoted value are marked.
  const sound: ReadonlyArray<readonly [string, SystemText, unknown[]]> = [
    ["a token", systemText`${raftTargetToken("@bob")} did X`, [{ kind: "raft", text: "System notification: @bob did X" }]],
    ["a quoted value", systemTextLines(systemText`${quoted("note", displayName)} did X`, [raftLine`Next: raft inbox check`]), [
      { kind: "raft", text: "System notification: " }, { kind: "quoted", key: "note", text: displayName }, { kind: "raft", text: " did X" }, { kind: "raft", line: true, text: "\nNext: raft inbox check" },
    ]],
  ];
  for (const [what, text, parts] of sound) {
    let result!: ReturnType<typeof withFormatter>;
    assert.deepEqual(await countedBy(() => { result = withFormatter(text); }), { "system.fake-notices/marked": 1 }, what);
    assert.deepEqual(result.parts, parts, what);
  }
  // A formatter that throws, or answers something that is no built text: no marks.
  const event = row({ systemApp: "system.fake-notices" as never });
  assert.equal(systemAppEventSystemParts(event, { summaryTextOf: () => () => { throw new Error("boom"); } }), null);
  assert.equal(systemAppEventSystemParts(event, { summaryTextOf: () => () => ({ content: event.summary, parts: [] }) as never }), null);
});

test("the counter's outcomes are the closed set, and every outcome is one a test above reaches", () => {
  assert.deepEqual([...SYSTEM_APP_EVENT_TEXT_OUTCOMES], ["marked", "mismatch", "plain_text", "unmarked", "redelivered"]);
});

// Every registered formatter, walked. A new app with a `summaryText` joins this list with a stored event of its own and what its
// text holds; the mechanism refuses a plain string whatever a formatter does, and this keeps each formatter's own text looked at.
const FORMATTERS: Readonly<Record<string, { appEvent: Record<string, unknown>; summary: string }>> = {
  "system.message-change-notices": { appEvent: APP_EVENT, summary: SUMMARY },
};

test("every registered summaryText is listed, rebuilds its stored summary and is marked by the mechanism", async () => {
  const registered = firstPartyApps().filter((app) => app.agentNotice?.summaryText).map((app) => app.systemApp);
  assert.deepEqual(registered.sort(), Object.keys(FORMATTERS).sort(), "an app gained or lost a summaryText: list it here with a stored event of its own");
  for (const [systemApp, sample] of Object.entries(FORMATTERS)) {
    const event = row({ systemApp: systemApp as never, summary: sample.summary, payload: { app_event: sample.appEvent } });
    assert.deepEqual(await countedBy(() => assert.ok(systemAppEventSystemParts(event))), { [`${systemApp}/marked`]: 1 }, systemApp);
  }
});
