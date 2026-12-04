import assert from "node:assert/strict";
import { editOAuthClientDraft, emptyOAuthClientDraft, oauthClientDraftComplete, oauthClientPayload, withOAuthClientSetup } from "../src/components/settings/mcpApps/managedMcpOAuthClient";

test("Connection edits preserve omitted client data and explicitly switch to automatic registration", () => {
  for (const flag of [true, false, undefined]) assert.equal(oauthClientPayload(editOAuthClientDraft(flag)), undefined);
  assert.equal(oauthClientPayload({ ...editOAuthClientDraft(true), mode: "automatic", preserveAutomatic: false }), null);
});

test("registered client payload contains only the selected authentication fields", () => {
  const draft = { ...emptyOAuthClientDraft(), mode: "custom" as const, clientId: "id", clientSecret: "secret" };
  assert.deepEqual(oauthClientPayload(draft), { clientId: "id", tokenEndpointAuthMethod: "none" });
  assert.deepEqual(oauthClientPayload({ ...draft, method: "client_secret_post", scope: " read ", offline: true }), {
    clientId: "id", clientSecret: "secret", tokenEndpointAuthMethod: "client_secret_post", scope: "read", requestOfflineAccess: true,
  });
});

test("a template's setup guidance prefills a new registered client, and the user's edits still win", () => {
  const setup = { consoleUrl: "https://console.example.test/apps", scopes: ["default", "tasks:read"], tokenEndpointAuthMethod: "client_secret_post" as const };
  const registered = withOAuthClientSetup(emptyOAuthClientDraft(false, null, false, "registered"), setup);
  assert.deepEqual([registered.mode, registered.method, registered.scope], ["custom", "client_secret_post", "default tasks:read"]);
  assert.deepEqual(oauthClientPayload({ ...registered, clientId: "id", clientSecret: "secret", scope: "default" }), {
    clientId: "id", clientSecret: "secret", tokenEndpointAuthMethod: "client_secret_post", scope: "default",
  });
  // Only a hand-registered client is prefilled; guidance without those fields leaves the draft as it was.
  const automatic = emptyOAuthClientDraft();
  assert.equal(withOAuthClientSetup(automatic, setup), automatic);
  const kept = editOAuthClientDraft(true);
  assert.equal(withOAuthClientSetup(kept, setup), kept);
  const custom = emptyOAuthClientDraft(false, null, false, "registered");
  assert.deepEqual(withOAuthClientSetup(custom, { consoleUrl: "https://console.example.test/apps" }), custom);
  assert.equal(withOAuthClientSetup(custom, null), custom);
});

test("a registered client is complete with its Client ID, and its secret unless it is a public client", () => {
  assert.equal(oauthClientDraftComplete(emptyOAuthClientDraft()), true);
  const custom = emptyOAuthClientDraft(false, null, false, "registered");
  assert.equal(oauthClientDraftComplete(custom), false);
  assert.equal(oauthClientDraftComplete({ ...custom, clientId: " id " }), true);
  assert.equal(oauthClientDraftComplete({ ...custom, clientId: "id", method: "client_secret_post" }), false);
  assert.equal(oauthClientDraftComplete({ ...custom, clientId: "id", method: "client_secret_post", clientSecret: "secret" }), true);
});
