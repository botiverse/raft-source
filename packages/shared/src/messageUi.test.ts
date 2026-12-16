import assert from "node:assert/strict";
import { test } from "vitest";
import {
  agentMessageUiMarker, isMessageUiKind, isMessageUiMetadata, MESSAGE_UI_LIMITS, MESSAGE_UI_REGISTRY_VERSION, messageUiSourceProblem, messageUiTextProblem,
  type MessageUiMetadata,
} from "./messageUi";

const metadata: MessageUiMetadata = {
  kind: "message-ui",
  version: 1,
  source: "export default function V() { return <div>hi</div>; }",
  sourceHash: "a".repeat(64),
  registryVersion: MESSAGE_UI_REGISTRY_VERSION,
  snapshot: { protocolVersion: 2, stateSeq: 0, root: { id: "n0:r", tag: "div", children: ["hi"] } },
};

test("the stored spelling: kind message-ui, version 1, a 64 hex hash and a snapshot with a root", () => {
  assert.equal(isMessageUiMetadata(metadata), true);
  for (const broken of [
    { ...metadata, kind: "message-card" }, { ...metadata, version: 2 }, { ...metadata, source: "" }, { ...metadata, sourceHash: "abc" },
    { ...metadata, registryVersion: "" }, { ...metadata, snapshot: { protocolVersion: 2, stateSeq: 0 } }, { ...metadata, snapshot: null }, null, "message-ui",
  ]) {
    assert.equal(isMessageUiMetadata(broken), false, JSON.stringify(broken));
  }
  // A version this build can't read is still a view: a client shows its text, never another card.
  assert.equal(isMessageUiKind({ kind: "message-ui", version: 2 }), true);
  assert.equal(isMessageUiKind({ kind: "message-card" }), false);
});

test("the source is text of at most 32 KiB of UTF-8", () => {
  assert.equal(messageUiSourceProblem(metadata.source), null);
  assert.equal(messageUiSourceProblem("x".repeat(MESSAGE_UI_LIMITS.maxSourceBytes)), null);
  assert.match(messageUiSourceProblem("x".repeat(MESSAGE_UI_LIMITS.maxSourceBytes + 1))!.error, /32769 bytes; the limit is 32768/);
  // Counted in bytes, not characters: 3 bytes each.
  assert.match(messageUiSourceProblem("视".repeat(11000))!.error, /33000 bytes/);
  for (const empty of ["", "  \n", undefined, null, 4, {}]) assert.equal(messageUiSourceProblem(empty)?.code, "message_ui_invalid");
  assert.match(messageUiSourceProblem("a\u0000b")!.error, /NUL/);
});

test("the text is required and is the sender's own", () => {
  assert.equal(messageUiTextProblem("Signups fell 18%."), null);
  for (const none of ["", " \n\t", undefined, null]) assert.equal(messageUiTextProblem(none)?.code, "message_ui_text_required");
});

test("what an agent reads of a view names no source and no snapshot", () => {
  assert.deepEqual(agentMessageUiMarker(metadata), { view: "local", shown: "web" });
  assert.deepEqual(agentMessageUiMarker(metadata, { own: true }), { view: "local", shown: "web", own: true });
  assert.equal(agentMessageUiMarker({ kind: "message-card", revision: 1, card: {} }), null);
  assert.equal(agentMessageUiMarker(null), null);
});
