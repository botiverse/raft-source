import assert from "node:assert/strict";
import { appPrivacyReadsLines, appPrivacyRequestLines, appPrivacySeesLines } from "../src/features/apps/appPrivacyLines";
import { en } from "../src/i18n/messages/en";
import { zhCn } from "../src/i18n/messages/zh-cn";

// The installed detail's "What it can see in Raft" card (App detail v6): each
// approved login scope and data group as one line a person reads; nothing
// this build doesn't know is dropped.

test("login scopes read as the design's lines in a fixed order: openid has none, the agent-messaging scopes are one", () => {
  const lines = appPrivacySeesLines(["agent:notification:write", "openid", "profile", "identity", "agent:event:write", "agent:read", "profile"]);
  // Name and avatar, which server, agents' names and avatars (not their conversations), then what else.
  assert.deepEqual(lines.map((line) => line.id), [
    "apps.detail.privacy.scope.profile",
    "apps.detail.privacy.scope.identity",
    "apps.detail.privacy.scope.agentRead",
    "apps.detail.privacy.scope.agentMessaging",
  ]);
  // Signed in and nothing more: no line (every line already implies it).
  assert.deepEqual(appPrivacySeesLines(["openid"]), []);
});

test("every catalogued scope has a line of its own: agent:action_request:write is not a raw name", () => {
  const lines = appPrivacySeesLines(["agent:action_request:write", "app:read", "email", "agent:voice", "agent_computer:read", "agent:read"]);
  assert.deepEqual(lines.map(({ id, name, note }) => ({ id, name, note })), [
    { id: "apps.detail.privacy.scope.email", name: undefined, note: undefined },
    { id: "apps.detail.privacy.scope.agentRead", name: undefined, note: undefined },
    { id: "apps.detail.privacy.scope.agentComputerRead", name: undefined, note: undefined },
    // A bare ✓ on "Installed apps" would read as "it can use my Apps": the line says it can't (#wg-apps-ux:#22).
    { id: "apps.detail.privacy.scope.appRead", name: undefined, note: "apps.detail.privacy.scope.appRead.note" },
    { id: "apps.detail.privacy.scope.agentActionRequest", name: undefined, note: undefined },
    { id: "apps.detail.privacy.scope.agentVoice", name: undefined, note: undefined },
  ]);
});

test("an update's added login scopes come after the approved ones, marked as awaiting approval", () => {
  const lines = appPrivacySeesLines(["openid", "profile"], { requestedScopes: ["openid", "profile", "email", "calendar:read"] });
  assert.deepEqual(lines.map(({ id, name, awaitingApproval }) => ({ id, name, awaitingApproval })), [
    { id: "apps.detail.privacy.scope.profile", name: undefined, awaitingApproval: undefined },
    { id: "apps.detail.privacy.scope.email", name: undefined, awaitingApproval: true },
    { id: "apps.detail.privacy.other", name: "calendar:read", awaitingApproval: true },
  ]);
});

test("a scope or a group this build has no line for keeps its raw name, last", () => {
  const sees = appPrivacySeesLines(["calendar:read", "profile"]);
  assert.deepEqual(sees.map(({ id, name }) => ({ id, name })), [
    { id: "apps.detail.privacy.scope.profile", name: undefined },
    { id: "apps.detail.privacy.other", name: "calendar:read" },
  ]);
  const reads = appPrivacyReadsLines(["billing", "server"]);
  assert.deepEqual(reads.map(({ id, name }) => ({ id, name })), [
    { id: "apps.detail.privacy.group.server", name: undefined },
    { id: "apps.detail.privacy.other", name: "billing" },
  ]);
});

test("approved groups in the server's order; an update's added groups after them, marked as awaiting approval", () => {
  const lines = appPrivacyReadsLines(["computer", "server"], { requestedGroups: ["agent_reminder_write", "server", "agent", "computer"] });
  assert.deepEqual(lines.map(({ id, awaitingApproval }) => ({ id, awaitingApproval })), [
    { id: "apps.detail.privacy.group.server", awaitingApproval: undefined },
    { id: "apps.detail.privacy.group.computer", awaitingApproval: undefined },
    { id: "apps.detail.privacy.group.agent", awaitingApproval: true },
    { id: "apps.detail.privacy.group.agentReminderWrite", awaitingApproval: true },
  ]);
  // Nothing waiting: only what is approved; nothing approved: no lines.
  assert.deepEqual(appPrivacyReadsLines(["agent"], null).map((line) => line.id), ["apps.detail.privacy.group.agent"]);
  assert.deepEqual(appPrivacyReadsLines([]), []);
});

test("a login request's lines keep its order; each unknown scope is a line of its own, once (#wg-apps-ux:#22)", () => {
  const lines = appPrivacyRequestLines(["x:one", "app:read", "openid", "x:two", "profile", "agent:notification:write", "x:one", "agent:event:write"]);
  assert.deepEqual(lines.map(({ id, name }) => ({ id, name })), [
    { id: "apps.detail.privacy.other", name: "x:one" },
    { id: "apps.detail.privacy.scope.appRead", name: undefined },
    { id: "apps.detail.privacy.other", name: "x:two" },
    { id: "apps.detail.privacy.scope.profile", name: undefined },
    // The two agent-messaging scopes say one thing: one line, where the first of them is.
    { id: "apps.detail.privacy.scope.agentMessaging", name: undefined },
  ]);
});

test("either agent-messaging scope alone brings the one line, and it names both events and notifications (#wg-apps-ux:#22)", () => {
  for (const scopes of [["agent:event:write"], ["agent:notification:write"], ["agent:notification:write", "agent:event:write"]]) {
    assert.deepEqual(appPrivacyRequestLines(scopes).map((line) => line.id), ["apps.detail.privacy.scope.agentMessaging"]);
    assert.deepEqual(appPrivacySeesLines(scopes).map((line) => line.id), ["apps.detail.privacy.scope.agentMessaging"]);
  }
  assert.match(en["apps.detail.privacy.scope.agentMessaging"], /events/);
  assert.match(en["apps.detail.privacy.scope.agentMessaging"], /notifications/);
  assert.match(zhCn["apps.detail.privacy.scope.agentMessaging"], /事件/);
  assert.match(zhCn["apps.detail.privacy.scope.agentMessaging"], /通知/);
});
