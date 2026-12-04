import assert from "node:assert/strict";
import { test } from "vitest";

import { editorAllowedScopesToSave } from "../src/lib/oauthScopePresentation";

// #proj-apps:#118: a save of the App editor sends back the scopes it has no control for.
test("editorAllowedScopesToSave keeps scopes the editor doesn't show, once each, after the edited ones", () => {
  assert.deepEqual(
    editorAllowedScopesToSave(["openid", "profile", "identity", "email"], ["openid", "profile", "agent:voice", "agent:action_request:write", "email"]),
    ["openid", "profile", "identity", "email", "agent:voice", "agent:action_request:write"],
  );
});

test("editorAllowedScopesToSave lets the editor remove the scopes it shows", () => {
  assert.deepEqual(
    editorAllowedScopesToSave(["openid", "profile", "identity"], ["openid", "profile", "identity", "email", "app:read", "agent:event:write"]),
    ["openid", "profile", "identity"],
  );
});

test("editorAllowedScopesToSave keeps a scope this web doesn't know yet, and adds nothing for the defaults", () => {
  assert.deepEqual(editorAllowedScopesToSave(["openid"], ["openid", "agent:future:write"]), ["openid", "agent:future:write"]);
  assert.deepEqual(editorAllowedScopesToSave(["openid", "profile"], null), ["openid", "profile"]);
  assert.deepEqual(editorAllowedScopesToSave(["openid", "profile"], []), ["openid", "profile"]);
});
