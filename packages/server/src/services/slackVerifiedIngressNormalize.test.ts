import assert from "node:assert/strict";
import { isSlackMetadataOnlyChange, parseVerifiedSlackMessage, parseVerifiedSlackReaction,
  readVerifiedSlackMessage } from "./slackVerifiedIngressNormalize";

const event = (body: Record<string, unknown>) => ({ type: "event_callback", api_app_id: "A_RECEIVER",
  team_id: "T_TEST", event_id: "Ev_TEST", event: { type: "message", channel: "C_TEST", ...body } });

test("message time retains Slack milliseconds while its identity keeps the full timestamp", () => {
  const parsed = parseVerifiedSlackMessage(event({ user: "U_HUMAN", ts: "1785931200.123456", text: "hello" }));
  assert.equal(parsed?.createdAt, new Date(1785931200123).toISOString());
  assert.equal(parsed?.providerMessageId, "1785931200.123456");
});

test("an edit containing files is retained for recovery instead of silently ignoring its file set", () => {
  const edited = event({ subtype: "message_changed", event_ts: "1785931205.000999", message: {
    user: "U_HUMAN", ts: "1785931200.123456", text: "edited", edited: { ts: "1785931205.000999" },
    files: [{ id: "F_NEW" }],
  } });
  assert.equal(parseVerifiedSlackMessage(edited), null);
});

test("parses text, thread and file inputs without using the recipient App as author", () => {
  const human = parseVerifiedSlackMessage(event({ user: "U_HUMAN", ts: "1785931200.000100",
    thread_ts: "1785931100.000001", text: "hello <!subteam^SAGENT123|@build-bot>" }));
  assert.ok(human);
  assert.equal(human.providerThreadId, "1785931100.000001");
  assert.deepEqual(human.providerAgentMentions, [{ providerUsergroupId: "SAGENT123", handle: "build-bot" }]);
  assert.equal(human.author.api_app_id, undefined);
  const root = parseVerifiedSlackMessage(event({ user: "U_HUMAN", ts: "1785931200.000100",
    thread_ts: "1785931200.000100", text: "root", files: [] }));
  assert.ok(root);
  assert.equal(root.providerThreadId, null);
  const bot = parseVerifiedSlackMessage(event({ subtype: "bot_message", bot_id: "B_FOREIGN", app_id: "A_FOREIGN",
    ts: "1785931201.000101", files: [{ id: "F_ONE" }] }));
  assert.ok(bot);
  assert.equal(bot.content, "[Attachment]");
  assert.deepEqual(bot.providerFileIds, ["F_ONE"]);
});

test("a text-only edit keeps the original message and thread", () => {
  const result = parseVerifiedSlackMessage(event({ subtype: "message_changed", event_ts: "1785931205.000999",
    message: { user: "U_HUMAN", ts: "1785931200.000100", thread_ts: "1785931100.000001", text: "new text",
      edited: { ts: "1785931205.000999" } } }));
  assert.ok(result);
  assert.equal(result.providerMessageId, "1785931200.000100");
  assert.equal(result.providerThreadId, "1785931100.000001");
  assert.equal(result.providerEditedTs, "1785931205.000999");
  assert.deepEqual(result.providerFileIds, []);
});

test("malformed or unsupported events return no normalized message instead of dropping custody", () => {
  for (const body of [ { subtype: "message_deleted", ts: "1785931200.000100" },
    { subtype: "file_share", ts: "1785931200.000100", text: "missing file" },
    { ts: "bad", text: "body" }, { ts: "1785931200.000100", thread_ts: "bad", text: "body" },
    { ts: "1785931200.000100", files: [{ id: "F_ONE" }, { id: "F_ONE" }] },
    { subtype: "message_changed", message: { ts: "1785931200.000100", text: "edited" } },
  ]) assert.equal(parseVerifiedSlackMessage(event(body)), null);
});

test("parses added and removed reactions with the original event clock", () => {
  const reaction = (type: string, extra: Record<string, unknown> = {}) => ({ type: "event_callback", event: {
    type, user: "U_HUMAN", reaction: "thumbsup", event_ts: "1785931205.001234",
    item: { type: "message", channel: "C_TEST", ts: "1785931200.000100" }, ...extra,
  } });
  const added = parseVerifiedSlackReaction(reaction("reaction_added"));
  assert.deepEqual(added, { kind: "reaction", operation: "add", providerMessageId: "1785931200.000100",
    externalActorId: "U_HUMAN", providerReactionKey: "thumbsup",
    eventOccurredAt: new Date(1785931205001).toISOString(), eventSequence: 1785931205001234 });
  assert.equal(parseVerifiedSlackReaction(reaction("reaction_removed"))?.operation, "remove");
  for (const extra of [ { item: { type: "file", channel: "C_TEST", ts: "1785931200.000100" } },
    { item: { type: "message", ts: "1785931200.000100" } }, { user: "" }, { reaction: "bad emoji" },
    { event_ts: "bad" }, { event_ts: "9999999999.999999" } ]) {
    assert.equal(parseVerifiedSlackReaction(reaction("reaction_added", extra)), null);
  }
});

// Shapes of Slack deliveries for one "Also send to channel" thread reply and
// its neighbours: Slack's documented thread_broadcast example
// (docs.slack.dev/reference/events/message/thread_broadcast) and the key sets
// of live captures (jido_connect test/fixtures/slack/captured @7a61aa6:
// message_thread_broadcast, message_changed_broadcast_root,
// message_changed_thread_parent, message_changed_tombstone,
// message_changed_unfurl). Ids and text are synthetic.
const ROOT = { type: "message", user: "U_PARENT", text: "original", ts: "1673464730.703009", thread_ts: "1673464730.703009",
  reply_count: 1, reply_users_count: 1, latest_reply: "1673464745.620769", reply_users: ["U_HUMAN"], is_locked: false };
const BROADCAST = { type: "message", subtype: "thread_broadcast", text: "broadcasting this reply", user: "U_HUMAN",
  ts: "1673464745.620769", thread_ts: "1673464730.703009", root: ROOT, blocks: [], client_msg_id: "c-1" };
const slackThreadBroadcast = event({ ...BROADCAST, event_ts: "1673464745.620769", channel_type: "channel" });
const slackBroadcastEcho = event({ subtype: "message_changed", hidden: true, ts: "1673464745.004500",
  event_ts: "1673464745.004500", message: BROADCAST, previous_message: BROADCAST });
const PARENT = { ...ROOT, blocks: [], client_msg_id: "c-0", reply_count: 2 };
const parentReplyCount = event({ subtype: "message_changed", hidden: true, ts: "1673464900.005500", event_ts: "1673464900.005500",
  message: PARENT, previous_message: { ...PARENT, last_read: "1673464800.000001", subscribed: true } });
const slackTombstone = event({ subtype: "message_changed", hidden: true, ts: "1673465000.000200", event_ts: "1673465000.000200",
  message: { type: "message", subtype: "tombstone", hidden: true, user: "USLACKBOT", text: "This message was deleted.",
    ts: ROOT.ts, thread_ts: ROOT.ts, reply_count: 1 }, previous_message: ROOT });
const unfurled = event({ subtype: "message_changed", hidden: true, ts: "1673465100.000100", event_ts: "1673465100.000100",
  message: { type: "message", user: "U_HUMAN", text: "see <https://example.test>", ts: "1673465099.336459",
    attachments: [{ id: 1, is_msg_unfurl: true }] },
  previous_message: { type: "message", user: "U_HUMAN", text: "see <https://example.test>", ts: "1673465099.336459" } });

test("an 'Also send to channel' reply is the person's thread reply", () => {
  const reply = parseVerifiedSlackMessage(slackThreadBroadcast);
  assert.ok(reply);
  assert.equal(reply.providerMessageId, "1673464745.620769");
  assert.equal(reply.providerThreadId, "1673464730.703009");
  assert.equal(reply.providerEditedTs, null);
  assert.equal(reply.content, "broadcasting this reply");
  assert.equal(reply.author.user, "U_HUMAN");
  const { thread_ts: _thread, ...rootless } = BROADCAST;
  assert.deepEqual(readVerifiedSlackMessage(event(rootless)), { failure: "thread_ts_invalid" },
    "a broadcast names the thread it replies in");
});

test("Slack's own message_changed callbacks are metadata-only; a person's edit is not", () => {
  for (const body of [slackBroadcastEcho, parentReplyCount, unfurled]) assert.equal(isSlackMetadataOnlyChange(body), true);
  // Before this classification the echo failed shape validation and was quarantined.
  assert.deepEqual(readVerifiedSlackMessage({ ...slackBroadcastEcho, event: { ...slackBroadcastEcho.event,
    message: { ...BROADCAST, subtype: "me_message" } } }), { failure: "message_subtype_unsupported" });
  const edited = { ...BROADCAST, text: "fixed typo", edited: { user: "U_HUMAN", ts: "1673464999.000001" } };
  const personEdit = event({ subtype: "message_changed", hidden: true, ts: "1673464999.000002", message: edited, previous_message: BROADCAST });
  assert.equal(isSlackMetadataOnlyChange(personEdit), false);
  const parsedEdit = parseVerifiedSlackMessage(personEdit);
  assert.equal(parsedEdit?.providerEditedTs, "1673464999.000001", "an edit of a broadcast reply edits that reply");
  assert.equal(parsedEdit?.content, "fixed typo");
  for (const changed of [{ text: "changed" }, { files: [{ id: "F_NEW" }] }, { subtype: undefined }]) {
    assert.equal(isSlackMetadataOnlyChange({ ...slackBroadcastEcho, event: { ...slackBroadcastEcho.event,
      message: { ...BROADCAST, ...changed } } }), false, JSON.stringify(changed));
  }
  assert.equal(isSlackMetadataOnlyChange({ ...slackBroadcastEcho, event: { ...slackBroadcastEcho.event, previous_message: undefined } }), false,
    "without the previous message nothing proves the change is metadata");
  assert.equal(isSlackMetadataOnlyChange(slackThreadBroadcast), false);
});

test("shape failures name the check that refused the message", () => {
  assert.deepEqual(readVerifiedSlackMessage(slackTombstone), { failure: "message_subtype_unsupported" });
  assert.deepEqual(readVerifiedSlackMessage(event({ subtype: "message_changed", event_ts: "1785931205.000999", message: {
    user: "U_HUMAN", ts: "1785931200.123456", text: "edited", edited: { ts: "1785931205.000999" }, files: [{ id: "F_NEW" }] } })),
  { failure: "edit_with_files" });
  assert.deepEqual(readVerifiedSlackMessage(event({ user: "U_HUMAN", ts: "1785931200.123456" })), { failure: "body_empty" });
});
