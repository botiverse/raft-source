import assert from "node:assert/strict";
import { createIntl } from "react-intl";
import type { McpAppStatusReason } from "@botiverse/raft-shared";
import {
  MCP_APP_REASON_COPY,
  MCP_APP_REASON_STEP_LABEL,
  MCP_APP_STATUS_REASONS,
  mcpAgentConnectionReason,
  mcpAppReasonCopy,
  mcpAppReasonStep,
  mcpAppStatusReason,
} from "../src/features/apps/mcpAppStatusReason";
import { mergedMessages } from "../src/i18n/messages";

// The one table of what an MCP App's status reason says and what a person can do about it (#wg-apps-ux:#51), used by
// the Apps list's card, the App's details and an Agent's Apps tab.

const en = createIntl({ locale: "en", messages: mergedMessages("en") });
const zh = createIntl({ locale: "zh-CN", messages: mergedMessages("zh-cn") });

// reason, en, zh-cn, an App manager's step on the card (a member has none there: they act from the App's details).
const TABLE: Array<[McpAppStatusReason, string, string, string | null]> = [
  ["sign_in_expired", "Sign-in expired", "登录已过期", "Sign in again"],
  ["needs_sign_in", "Not signed in", "未登录", "Sign in"],
  ["needs_api_key", "Needs an API key", "需要 API 密钥", "Add key"],
  ["unreachable", "Can't reach this app", "连不上这个应用", null],
  ["disabled", "Turned off", "已关闭", null],
];

test("every reason the server sends has its words, in en and zh-cn, and its steps", () => {
  assert.deepEqual([...MCP_APP_STATUS_REASONS].sort(), TABLE.map(([reason]) => reason).sort());
  assert.deepEqual(Object.keys(MCP_APP_REASON_COPY).sort(), [...MCP_APP_STATUS_REASONS].sort());
  for (const [reason, english, chinese, managerStep] of TABLE) {
    assert.equal(mcpAppStatusReason(reason), reason);
    const copy = mcpAppReasonCopy(reason);
    assert.ok(copy, reason);
    assert.equal(en.formatMessage({ id: copy.status }), english);
    assert.equal(zh.formatMessage({ id: copy.status }), chinese);
    const manager = mcpAppReasonStep(reason, { canManage: true });
    assert.equal(manager === null ? null : en.formatMessage({ id: MCP_APP_REASON_STEP_LABEL[manager] }), managerStep, reason);
    assert.equal(mcpAppReasonStep(reason, { canManage: false }), null);
  }
  assert.deepEqual(
    Object.values(MCP_APP_REASON_STEP_LABEL).map((id) => zh.formatMessage({ id })),
    ["重新登录", "登录", "填写密钥"],
  );
});

test("the mark, and which reasons are about an account rather than the server", () => {
  assert.deepEqual(MCP_APP_STATUS_REASONS.filter((reason) => MCP_APP_REASON_COPY[reason].mark), ["unreachable", "sign_in_expired", "needs_sign_in", "needs_api_key"]);
  assert.deepEqual(MCP_APP_STATUS_REASONS.filter((reason) => MCP_APP_REASON_COPY[reason].needsAccount), ["sign_in_expired", "needs_sign_in", "needs_api_key"]);
});

test("null, absent and a reason this web has no words for all read as none, without throwing", () => {
  for (const value of [null, undefined, "", "quota_exceeded", "toString", "__proto__", 42, {}]) {
    const reason = mcpAppStatusReason(value);
    assert.equal(reason, null, String(value));
    assert.equal(mcpAppReasonCopy(reason), null);
    assert.equal(mcpAppReasonStep(reason, { canManage: true }), null);
  }
});

test("an Agent's MCP App state reads as the same reason", () => {
  assert.equal(mcpAgentConnectionReason("authorization_expired", "oauth"), "sign_in_expired");
  assert.equal(mcpAgentConnectionReason("login_required", "oauth"), "needs_sign_in");
  assert.equal(mcpAgentConnectionReason("login_required", "headers"), "needs_api_key");
  assert.equal(mcpAgentConnectionReason("disabled", "oauth"), "disabled");
  assert.equal(mcpAgentConnectionReason("ready", "oauth"), null);
  for (const rowState of ["default", "pinned", "no_connection", "off"]) assert.equal(mcpAgentConnectionReason(rowState, "oauth"), null);
});
