import assert from "node:assert/strict";
import "./helpers/domSetup";
import { createIntl } from "react-intl";
import { artifactErrorSentence, refusedMentionActors } from "../src/apps/artifacts/artifactApi";
import { formatCommentBoxError } from "../src/apps/artifacts/artifactCommentBoxShapes";
import { draftReason } from "../src/apps/artifacts/artifactReviewDrafts";
import { limitResetRequestErrorMessageId } from "../src/features/computer/limitResetOutcome";
import { providerRequestFailure } from "../src/features/computer/providerConnectFailure";
import { en } from "../src/i18n/messages/en";
import { startRefusalText, stopRefusalText } from "../src/utils/machineOfflineError";

// Refusal P3 slice B4b (#wg-ax:#13): artifacts, agent and runtime panels show
// the server's sentence; they act on listed codes, the status and the data,
// in both body shapes (a sentence beside `code`; the old one, the code as
// `error` and no sentence: a local line).

const intl = createIntl({ locale: "en", messages: en as Record<string, string> });
const refusal = (status: number, data: Record<string, unknown>) => ({ response: { status, data } });

test("a comment's refused mentions come from details.actors, whatever the code", () => {
  const actors = [{ type: "user", id: "u-1" }, { type: "agent", id: "a-1" }];
  assert.deepEqual(refusedMentionActors({ status: 422, code: "MENTION_NOT_VISIBLE", details: { actors } }), actors);
  assert.deepEqual(refusedMentionActors({ status: 422, code: "SOMETHING_NEW", details: { actors } }), actors, "the data, not the unlisted code");
  assert.equal(refusedMentionActors({ status: 422, code: "MENTION_NOT_VISIBLE" }), null, "no details: nothing to mark");
  assert.equal(refusedMentionActors({ status: 422, code: "X", details: { actors: [{ type: "user" }] } }), null);
  assert.equal(refusedMentionActors({ status: 400, code: "TOO_MANY_MENTIONS", details: { limit: 20 } }), null);
});

test("a comment refused for another reason says the server's sentence", () => {
  const sentence = "A comment can mention at most 20 people or agents: mention fewer, or mention the rest in a reply.";
  assert.equal(artifactErrorSentence({ status: 400, code: "TOO_MANY_MENTIONS", details: { limit: 20 }, sentence }), sentence);
  assert.equal(artifactErrorSentence({ status: 400, code: "TOO_MANY_MENTIONS" }), null);
  const names = { names: "", count: 0 };
  assert.equal(formatCommentBoxError({ kind: "said", text: sentence }, intl.formatMessage, names), sentence);
  assert.equal(formatCommentBoxError({ kind: "failed", draft: false }, intl.formatMessage, names), en["artifacts.comments.errorFailed"]);
});

test("a refused Start says the server's sentence, else the generic line", () => {
  const offlineRuntime = "This agent's runtime is retired. Switch its runtime in the agent's settings.";
  assert.equal(startRefusalText(refusal(409, { error: offlineRuntime, code: "runtime_retired" }), intl.formatMessage), offlineRuntime);
  assert.equal(startRefusalText(refusal(409, { error: "runtime_retired" }), intl.formatMessage), en["agent.detail.startAgentFailed"]);
  assert.equal(startRefusalText(refusal(500, { error: "Failed to start agent" }), intl.formatMessage), en["agent.detail.startAgentFailed"]);
});

// #710 group C review: a refused Stop goes through the same filter as Start; a
// raw server error (several lines, too long, a code) is never shown as is.
test("a refused Stop says the server's sentence, else the generic line, never the raw error", () => {
  const sentence = "This agent is busy finishing a migration. Try again in a minute.";
  assert.equal(stopRefusalText(refusal(409, { error: sentence }), intl.formatMessage), sentence);
  const multiLine = "Error: stop failed\n    at AgentRuntime.stop (runtime.ts:42)\n    at process";
  const tooLong = `The daemon refused the stop because ${"the lease was held elsewhere ".repeat(30)}`;
  for (const raw of [multiLine, tooLong, "agent_stop_failed"]) {
    assert.equal(stopRefusalText(refusal(409, { error: raw }), intl.formatMessage), en["agent.detail.stopAgentFailed"], raw.slice(0, 40));
  }
  assert.equal(stopRefusalText(refusal(500, { error: "Failed to stop agent: ECONNRESET" }), intl.formatMessage), en["agent.detail.stopAgentFailed"]);
  assert.equal(stopRefusalText(new Error("network"), intl.formatMessage), en["agent.detail.stopAgentFailed"]);
});

test("a runtime provider request refused: listed codes and the status decide retry, the sentence is carried", () => {
  const busy = "A sign-in is already running on this Computer. Finish or cancel it first.";
  assert.deepEqual(providerRequestFailure(refusal(409, { error: busy, code: "login_in_progress" }), "connect"), { messageId: "machine.runtimeAuth.provider.error.requestFailed", retryable: true, sentence: busy });
  assert.deepEqual(providerRequestFailure(refusal(409, { error: "computer_offline", code: "computer_offline" }), "list"), { messageId: "machine.runtimeAuth.error.computerOffline", retryable: true, sentence: null });
  assert.deepEqual(providerRequestFailure(refusal(504, { error: "computer_timeout" }), "connect"), { messageId: "machine.runtimeAuth.provider.error.connectTimedOut", retryable: true });
  assert.deepEqual(providerRequestFailure(refusal(429, { error: "rate_limited" }), "list"), { messageId: "machine.runtimeAuth.provider.error.rateLimited", retryable: true, sentence: null });
  assert.deepEqual(providerRequestFailure(refusal(400, { error: "That API key was refused by the provider.", code: "invalid_api_key" }), "connect"), { field: "apiKey" });
});

test("a limit reset refused before reaching the Computer: by status, an unlisted code no longer picks the words", () => {
  assert.equal(limitResetRequestErrorMessageId(refusal(409, { error: "Claude limit resets are off.", code: "claude_limit_reset_disabled" })), "machine.runtimeUsage.limitReset.refused");
  assert.equal(limitResetRequestErrorMessageId(refusal(429, {})), "machine.runtimeUsage.limitReset.rateLimited");
  assert.equal(limitResetRequestErrorMessageId(refusal(504, {})), "machine.runtimeUsage.limitReset.unknown");
});

test("a review draft refused: the server's sentence; without one, the local line; a refused mention names who from the data", () => {
  const draft = { body: [{ type: "mention", actor: { type: "user", id: "u-1", displayName: "Lena" } }] } as never;
  const tooMany = "A comment can mention at most 20 people or agents: mention fewer, or mention the rest in a reply.";
  assert.equal(draftReason({ status: "rejected", draftId: null, code: "TOO_MANY_MENTIONS", error: tooMany, details: { limit: 20 } } as never, draft, intl), tooMany);
  assert.equal(draftReason({ status: "rejected", draftId: null, code: "FILE_NOT_FOUND", error: "FILE_NOT_FOUND" } as never, draft, intl), en["artifacts.review.rejected.fileNotFound"]);
  assert.equal(draftReason({ status: "rejected", draftId: null, code: "VERSION_NOT_FOUND", error: "" } as never, draft, intl), en["artifacts.review.rejected.versionNotFound"]);
  const named = draftReason({ status: "rejected", draftId: null, code: "MENTION_NOT_VISIBLE", error: "Someone you mention can't see this artifact.", details: { actors: [{ type: "user", id: "u-1" }] } } as never, draft, intl);
  assert.match(named, /Lena/);
});
