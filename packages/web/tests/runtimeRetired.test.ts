// An agent on a retired runtime (old Kimi CLI, Gemini CLI, Copilot CLI): the
// server refuses its starts and says so in the agent list (`blockedReason:
// runtime_retired`). Every status surface reads it on the error light:
// where there is no room, the action that gets it out ("Change runtime", or
// "Computer update required" when its Computer is too old for the replacement);
// "<runtime> is no longer supported" where there is,
// and the sentence that says where to switch and what is kept.
import assert from "node:assert/strict";
import { test } from "vitest";
import { createIntl, createIntlCache } from "react-intl";

import { mergedMessages } from "../src/i18n/messages";
import { resolveAgentDisplayState } from "../src/store/agentStore";
import { agentBlockedState } from "../src/utils/agentBlockedState";
import { formatAgentDisplayStateText } from "../src/utils/activity";
import { formatRuntimeRetiredDetail, formatRuntimeRetiredText, runtimeRetiredLeadsWithComputerUpdate } from "../src/utils/runtimeRetiredCopy";

const en = createIntl({ locale: "en", messages: mergedMessages("en") }, createIntlCache());
const zh = createIntl({ locale: "zh-CN", messages: mergedMessages("zh-cn") }, createIntlCache());

test("the server's runtime_retired is the retired state on the error light, over any activity and an offline Computer", () => {
  assert.equal(agentBlockedState("runtime_retired"), "runtime_retired");
  assert.equal(agentBlockedState("runtime_retired", "kimi"), "runtime_retired");
  const state = resolveAgentDisplayState(
    { status: "active", blockedReason: "runtime_retired", runtime: "gemini" },
    { activity: "online", activityDetail: "" },
    false,
    undefined,
    true,
  );
  assert.equal(state.blocked, "runtime_retired");
  assert.equal(state.activity, "error");
  assert.equal(state.isOnline, false);
  assert.equal(state.activityText, "Change runtime");
  // The short words, where a surface has no room for the runtime (member list, sidebar): the action.
  assert.equal(formatAgentDisplayStateText(en, state), "Change runtime");
  assert.equal(formatAgentDisplayStateText(zh, state), "更换运行时");
});

test("once the runtime is switched it is no longer retired, before the list is read again", () => {
  assert.equal(agentBlockedState("runtime_retired", "kimi-sdk"), null);
  const state = resolveAgentDisplayState(
    { status: "active", blockedReason: "runtime_retired", runtime: "kimi-sdk" },
    { activity: "online", activityDetail: "" },
    false,
  );
  assert.equal(state.blocked, undefined);
  assert.equal(state.activity, "online");
});

test("the full words name the runtime; the short words are the action, the button's own words", () => {
  assert.equal(formatRuntimeRetiredText(en.formatMessage, "kimi"), "Kimi CLI is no longer supported");
  assert.equal(formatRuntimeRetiredText(en.formatMessage, "copilot", "short"), "Change runtime");
  assert.equal(formatRuntimeRetiredText(zh.formatMessage, "gemini"), "Gemini CLI 已停止支持");
  assert.equal(formatRuntimeRetiredText(zh.formatMessage, "gemini", "short"), "更换运行时");
  // A Computer too old for Kimi Code: the action is its update (the existing words).
  assert.equal(formatRuntimeRetiredText(en.formatMessage, "kimi", "short", true), "Computer update required");
  assert.equal(formatRuntimeRetiredText(zh.formatMessage, "kimi", "short", true), zh.formatMessage({ id: "agent.status.computerTooOld" }));
  // No update-first words for Gemini: still Change runtime.
  assert.equal(formatRuntimeRetiredText(en.formatMessage, "gemini", "short", true), "Change runtime");
  assert.equal(en.formatMessage({ id: "agent.status.runtimeRetired.changeRuntime" }), "Change runtime");
  assert.equal(zh.formatMessage({ id: "agent.status.runtimeRetired.changeRuntime" }), "更换运行时");
});

test("each retired runtime's sentence says where to switch and what is kept", () => {
  assert.equal(
    formatRuntimeRetiredDetail(en.formatMessage, "kimi"),
    "The old Kimi CLI is retired, so this agent can't start. Switch its runtime to Kimi Code in the agent's settings to keep using it. Its workspace and MEMORY.md are kept; the conversation starts fresh.",
  );
  assert.equal(
    formatRuntimeRetiredDetail(en.formatMessage, "gemini"),
    "Gemini CLI is retired, so this agent can't start. Switch it to Antigravity or another runtime in the agent's settings to keep using it. Its workspace and MEMORY.md are kept; the conversation starts fresh.",
  );
  assert.equal(
    formatRuntimeRetiredDetail(en.formatMessage, "copilot"),
    "GitHub Copilot CLI is retired, so this agent can't start. Switch it to another runtime in the agent's settings to keep using it. Its workspace and MEMORY.md are kept; the conversation starts fresh.",
  );
  assert.equal(
    formatRuntimeRetiredDetail(zh.formatMessage, "kimi"),
    "旧版 Kimi CLI 已停止支持，这个 Agent 无法启动。在 Agent 设置里把运行时改成 Kimi Code 即可继续使用。工作区和 MEMORY.md 都保留，会话重新开始。",
  );
  assert.equal(
    formatRuntimeRetiredDetail(zh.formatMessage, "gemini"),
    "Gemini CLI 已停止支持，这个 Agent 无法启动。在 Agent 设置里换成 Antigravity 或其他运行时即可继续使用。工作区和 MEMORY.md 都保留，会话重新开始。",
  );
  assert.equal(
    formatRuntimeRetiredDetail(zh.formatMessage, "copilot"),
    "GitHub Copilot CLI 已停止支持，这个 Agent 无法启动。在 Agent 设置里换成其他运行时即可继续使用。工作区和 MEMORY.md 都保留，会话重新开始。",
  );
  // Every locale now has its own words (the 2026-11-26 sync translated ja); merged messages still resolve them.
  const ja = createIntl({ locale: "ja", messages: mergedMessages("ja") }, createIntlCache());
  assert.equal(formatRuntimeRetiredText(ja.formatMessage, "kimi"), "Kimi CLI はサポートが終了しました");
});

test("a Computer too old for Kimi Code: the sentence leads with updating it; the others have no such sentence", () => {
  assert.equal(runtimeRetiredLeadsWithComputerUpdate("kimi", true), true);
  assert.equal(runtimeRetiredLeadsWithComputerUpdate("kimi", false), false);
  assert.equal(runtimeRetiredLeadsWithComputerUpdate("gemini", true), false);
  assert.equal(
    formatRuntimeRetiredDetail(en.formatMessage, "kimi", true),
    "The old Kimi CLI is retired, so this agent can't start. This Computer is too old to run Kimi Code: update the Computer first, then switch the runtime in the agent's settings. Its workspace and MEMORY.md are kept; the conversation starts fresh.",
  );
  assert.equal(
    formatRuntimeRetiredDetail(zh.formatMessage, "kimi", true),
    "旧版 Kimi CLI 已停止支持，这个 Agent 无法启动。这台计算机的版本太旧，先更新计算机，再在 Agent 设置里把运行时改成 Kimi Code。工作区和 MEMORY.md 都保留，会话重新开始。",
  );
  assert.equal(formatRuntimeRetiredDetail(en.formatMessage, "gemini", true), formatRuntimeRetiredDetail(en.formatMessage, "gemini"));
});
