import assert from "node:assert/strict";
// handoffDeps reaches authStore, which reads localStorage at import: a DOM first.
import "./helpers/domSetup";
import { AxiosError, AxiosHeaders } from "axios";
import api from "../src/api/client";
import { shownMarkExecutedRefusal } from "../src/components/actions/markExecutedRefusal";
import { isPermalinkPreviewMiss } from "../src/components/message/permalinkPreviewMisses";
import { revokeContextViewGrant } from "../src/features/settings/administration/contextViewGrantsApi";
import { isAgentLoungeNotFound } from "../src/store/agentLoungeRequests";

// Refusal P3 slice B4c (#wg-ax:#13): sites that branched on an unlisted code
// now read the status (and listed codes), in both body shapes.

function axiosRefusal(status: number, data: unknown): AxiosError {
  const config = { headers: new AxiosHeaders() };
  return new AxiosError("refused", "ERR_BAD_REQUEST", config, null, { status, statusText: "", data, headers: {}, config });
}

const originalDelete = api.delete;
afterEach(() => { api.delete = originalDelete; });

test("an agent with no lounge: any 404 on the lounge route, whatever the code or shape", () => {
  assert.equal(isAgentLoungeNotFound(axiosRefusal(404, { error: "This agent has no lounge yet", code: "agent_lounge_not_found" })), true);
  assert.equal(isAgentLoungeNotFound(axiosRefusal(404, { error: "Not found", code: "not_found", path: "/api/agents/a/lounge" })), true, "the flag off / an older server");
  assert.equal(isAgentLoungeNotFound(axiosRefusal(404, { error: "agent_lounge_not_found" })), true, "the old shape");
  assert.equal(isAgentLoungeNotFound(axiosRefusal(403, { error: "Not allowed", code: "agent_lounge_not_found" })), false);
});

test("a permalink preview miss: the Server's own 404 (with a code), not history_limited (listed), not a proxy's bare 404", () => {
  assert.equal(isPermalinkPreviewMiss({ response: { status: 404, data: { code: "message_not_found", error: "Message not found" } } }), true);
  assert.equal(isPermalinkPreviewMiss({ response: { status: 404, data: { code: "something_else" } } }), true, "the status, not the unlisted code");
  assert.equal(isPermalinkPreviewMiss({ response: { status: 404, data: { code: "history_limited" } } }), false);
  assert.equal(isPermalinkPreviewMiss({ response: { status: 404, data: "<html>Not Found</html>" } }), false);
});

test("a refused mark-executed for an MCP connection is shown, in the { error, errorCode } shape of a Server before P4 too", () => {
  const sentence = "The agent still can't use this MCP server: authorize it first.";
  assert.deepEqual(shownMarkExecutedRefusal(axiosRefusal(409, { error: sentence, errorCode: "MCP_CONNECTION_NOT_AUTHORIZED" })), { text: sentence });
  assert.deepEqual(shownMarkExecutedRefusal(axiosRefusal(409, { error: sentence, code: "MCP_CONNECTION_RESULT_MISMATCH" })), { text: sentence });
  assert.equal(shownMarkExecutedRefusal(axiosRefusal(409, { error: "Already executed", errorCode: "ALREADY_EXECUTED" })), null, "anything else is swallowed");
});

test("revoking a View Context grant: gone only on context_view_grant_not_found (both shapes), not the route being unavailable", async () => {
  const answers: unknown[] = [
    axiosRefusal(404, { error: "That grant was not found.", code: "context_view_grant_not_found" }),
    axiosRefusal(404, { error: "context_view_grant_not_found" }),
    axiosRefusal(404, { error: "View Context grants are not available here.", code: "context_view_grants_unavailable" }),
  ];
  api.delete = (async () => { throw answers.shift(); }) as typeof api.delete;
  assert.equal(await revokeContextViewGrant("s-1", "g-1" as never), "gone");
  assert.equal(await revokeContextViewGrant("s-1", "g-1" as never), "gone");
  await assert.rejects(revokeContextViewGrant("s-1", "g-1" as never));
});
