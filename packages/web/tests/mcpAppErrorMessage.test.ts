import assert from "node:assert/strict";
import { createIntl } from "react-intl";
import { mcpAppErrorMessage } from "../src/components/settings/mcpApps/mcpAppApi";
import { reauthStartBody } from "../src/components/settings/mcpApps/useMcpOAuthSignIn";
import { en } from "../src/i18n/messages/en";
import { zhCn } from "../src/i18n/messages/zh-cn";

// mcpAppErrorMessage (components/settings/mcpApps/mcpAppApi.ts): a refused `/api/mcp` request as a
// sentence. Refusal P3 slice B4 (#wg-ax:#13): the managed_mcp_* codes only picked wording, so the
// server's sentence is shown; without one (a code sent as `error`, a 5xx, no answer), a line by status.

const enIntl = createIntl({ locale: "en", defaultLocale: "en", messages: en });

test("a refused request says the server's sentence, whatever the code", () => {
  const sentence = "Members can't connect their own accounts to this app: ask an admin.";
  assert.equal(mcpAppErrorMessage({ response: { status: 403, data: { code: "managed_mcp_members_cannot_connect", error: sentence } } }, enIntl.formatMessage), sentence);
  assert.equal(mcpAppErrorMessage({ response: { status: 409, data: { code: "managed_mcp_something_new", error: "server text for managed_mcp_something_new" } } }, enIntl.formatMessage), "server text for managed_mcp_something_new");
});

test("without a sentence: 429 is too many attempts, anything else the generic line", () => {
  assert.equal(mcpAppErrorMessage({ response: { status: 429, data: {} } }, enIntl.formatMessage), en["settings.mcpApp.error.rateLimited"]);
  assert.equal(mcpAppErrorMessage({ response: { status: 429, data: { error: "managed_mcp_rate_limited" } } }, enIntl.formatMessage), en["settings.mcpApp.error.rateLimited"]);
  assert.equal(mcpAppErrorMessage({ response: { status: 403, data: { error: "managed_mcp_pin_forbidden" } } }, enIntl.formatMessage), en["settings.mcpApp.error.generic"]);
  assert.equal(mcpAppErrorMessage({ response: { status: 500, data: { error: "Failed to save the app" } } }, enIntl.formatMessage), en["settings.mcpApp.error.generic"]);
});

test("listed 503s (unreachable, OAuth busy) and developer-worded codes keep their local line", () => {
  assert.equal(mcpAppErrorMessage({ response: { status: 503, data: { code: "managed_mcp_unreachable", error: "MCP server unreachable" } } }, enIntl.formatMessage), en["settings.mcpApp.error.unreachable"]);
  assert.equal(mcpAppErrorMessage({ response: { status: 503, data: { error: "managed_mcp_oauth_busy" } } }, enIntl.formatMessage), en["settings.mcpApp.error.oauthBusy"], "the old shape too");
  assert.equal(mcpAppErrorMessage({ response: { status: 403, data: { code: "managed_mcp_forbidden", error: "manageIntegrations capability required" } } }, enIntl.formatMessage), en["settings.mcpApp.error.forbidden"]);
});

test("an OAuth sign-in that could not start says why and what to do, in the reader's language", () => {
  const zhIntl = createIntl({ locale: "zh-CN", defaultLocale: "en", messages: zhCn });
  const refused = { response: { status: 400, data: { code: "managed_mcp_oauth_registration_rejected", error: "The sign-in provider refused automatic client registration (invalid_redirect_uri); ...", oauthError: "invalid_redirect_uri" } } };
  assert.equal(
    mcpAppErrorMessage(refused, enIntl.formatMessage),
    "The provider rejected Raft's automatic registration (invalid_redirect_uri). Register an OAuth client with the provider, then sign in with “Use a registered client”.",
  );
  assert.match(mcpAppErrorMessage(refused, zhIntl.formatMessage), /拒绝了 Raft 的自动注册（invalid_redirect_uri）/u);
  // No code, a code off the server's list, or anything that is not a bare code: the line without it.
  for (const oauthError of [undefined, "oauth_error", "<b>x</b>", 42]) {
    assert.equal(
      mcpAppErrorMessage({ response: { status: 400, data: { code: "managed_mcp_oauth_registration_rejected", error: "x", oauthError } } }, enIntl.formatMessage),
      en["settings.mcpApp.error.oauthRegistrationRejectedNoCode"],
    );
  }
  const as = (code: string) => mcpAppErrorMessage({ response: { status: 400, data: { code, error: "server sentence" } } }, enIntl.formatMessage);
  assert.equal(as("managed_mcp_oauth_discovery_failed"), en["settings.mcpApp.error.oauthDiscoveryFailed"]);
  assert.equal(as("managed_mcp_oauth_setup_failed"), en["settings.mcpApp.error.oauthSetupFailed"]);
  assert.equal(as("managed_mcp_oauth_client_registration_unsupported"), en["settings.mcpApp.error.oauthRegistrationUnsupported"]);
  assert.equal(
    mcpAppErrorMessage({ response: { status: 400, data: { code: "managed_mcp_oauth_discovery_failed", error: "x" } } }, zhIntl.formatMessage),
    zhCn["settings.mcpApp.error.oauthDiscoveryFailed"],
  );
});

test("signing in again sends personal only for a member's own Connection", () => {
  assert.deepEqual(reauthStartBody({ id: "c1", ownerKind: "personal" }), { connectionId: "c1", kind: "personal" });
  assert.deepEqual(reauthStartBody({ id: "c2", ownerKind: "shared" }), { connectionId: "c2" });
  assert.deepEqual(reauthStartBody({ id: "c3" }, null), { connectionId: "c3", oauthClient: null });
});
