import assert from "node:assert/strict";
import { describeSlackIngressOutcome } from "./slackIngressOutcomeDetail";

const envelope = (event: Record<string, unknown>) => ({ type: "event_callback", event_id: "Ev_TEST", event });

test("a receipt's detail names type, subtype, actor kind and rule, never text or identifiers", () => {
  const echo = envelope({ type: "message", subtype: "message_changed", channel: "C_SECRET", ts: "1673464745.004500",
    message: { type: "message", subtype: "thread_broadcast", user: "U_SECRET", text: "secret body", ts: "1673464745.620769" } });
  const detail = describeSlackIngressOutcome(echo, "changed_message_unchanged");
  assert.deepEqual(detail, { schema: "slack-ingress-outcome.v1", rule: "changed_message_unchanged", eventType: "message",
    subtype: "message_changed", innerSubtype: "thread_broadcast", actorKind: "person" });
  assert.doesNotMatch(JSON.stringify(detail), /SECRET|secret|1673464745/u);
});

test("actor kind is what the payload claims", () => {
  const kind = (event: Record<string, unknown>) => describeSlackIngressOutcome(envelope(event), "unsupported_event").actorKind;
  assert.equal(kind({ type: "message", subtype: "bot_message", bot_id: "B1", text: "x" }), "bot");
  assert.equal(kind({ type: "message", subtype: "message_changed",
    message: { subtype: "tombstone", user: "USLACKBOT", text: "This message was deleted." } }), "bot");
  assert.equal(kind({ type: "message", subtype: "message_deleted", previous_message: { user: "U1", text: "x" } }), "person");
  assert.equal(kind({ type: "message", subtype: "channel_topic" }), "unknown");
  assert.equal(kind({ type: "pin_added", user: "U1" }), "person");
});

test("provider strings that are not Slack enum values are not copied", () => {
  const detail = describeSlackIngressOutcome(envelope({ type: "message", subtype: "Hello there, a person's words" }), "message_subtype_unsupported");
  assert.equal(detail.subtype, "unrecognized");
  assert.deepEqual(describeSlackIngressOutcome(undefined, "payload_unreadable"), { schema: "slack-ingress-outcome.v1",
    rule: "payload_unreadable", eventType: null, subtype: null, innerSubtype: null, actorKind: "unknown" });
});
