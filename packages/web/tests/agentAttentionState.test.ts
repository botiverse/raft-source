import assert from "node:assert/strict";
import { createIntl } from "react-intl";
import type { AgentRuntimeErrorState, Readiness } from "@botiverse/raft-shared";
import { resolveAgentDisplayState } from "../src/store/agentStore";
import type { AgentActivityState } from "../src/store/agentStore";
import { activityPresence, agentNeedsManualRestart, formatAgentDisplayStateText } from "../src/utils/activity";
import { mergedMessages } from "../src/i18n/messages/index";

// #triage:#655: two Antigravity agents with the same server state (inactive,
// a stored failed start `model_unsupported`, newest activity offline +
// runtime_unavailable) showed different lights in the sidebar: Muse grey,
// Scout orange. Neither wakes on its next message; someone has to change the
// model. Every surface resolves both to the error light with the
// model-unsupported copy. A blocked readiness reads the same way, by its title.

const MODEL_UNSUPPORTED_TEXT = "Antigravity CLI on this Computer no longer offers the model gemini-4-neon. Available: gemini-4-hydrogen, gemini-3.8-flash.";
const MODEL_SENTENCE = "This runtime's account or plan doesn't include \"gemini-4-neon\". Change the model, or sign in with an account that includes it";
const EXPECTED_EN = `Model unavailable: ${MODEL_SENTENCE}`;

function storedModelUnsupported(at: string, launchId: string): AgentRuntimeErrorState {
  return { at, message: MODEL_UNSUPPORTED_TEXT, launchId, actionRequired: true, spawnFailureReason: "model_unsupported" };
}

const muse = {
  status: "inactive" as const,
  runtime: "antigravity",
  model: "gemini-4-neon",
  lastRuntimeError: storedModelUnsupported("2026-11-25T19:25:58.900Z", "456c275d"),
};
const scout = {
  status: "inactive" as const,
  runtime: "antigravity",
  model: "gemini-4-neon",
  lastRuntimeError: storedModelUnsupported("2026-11-26T02:02:07.300Z", "fb620bb9"),
};
// What the server serves both: offline + runtime_unavailable (its stored failed start is not an error activity).
const failedStartActivity = { activity: "offline", activityDetail: MODEL_UNSUPPORTED_TEXT, detailKind: "runtime_unavailable" } as AgentActivityState;

const en = createIntl({ locale: "en", defaultLocale: "en", messages: mergedMessages("en") });
const zh = createIntl({ locale: "zh-cn", defaultLocale: "en", messages: mergedMessages("zh-cn") });

test("Muse and Scout (same stored model_unsupported start failure) both resolve to the error light with the model copy", () => {
  // Muse with the served activity, Scout with none loaded yet: the same state either way.
  for (const [agent, activity] of [[muse, failedStartActivity], [scout, undefined], [muse, undefined], [scout, failedStartActivity]] as const) {
    const state = resolveAgentDisplayState(agent, activity, false);
    assert.equal(state.activity, "error");
    assert.equal(activityPresence(state.activity), "error", "orange dot");
    assert.equal(state.isOnline, false);
    assert.equal(state.attention?.kind, "start_failure");
    assert.equal(state.activityDetailKind, "runtime_unavailable", "what the server serves a failed start");
    assert.equal(formatAgentDisplayStateText(en, state), EXPECTED_EN, "dot tooltip / accessible name, DM header, profile");
    assert.equal(formatAgentDisplayStateText(en, state, { withDetail: false }), "Model unavailable", "status word / column");
    assert.equal(formatAgentDisplayStateText(zh, state, { withDetail: false }), "模型不可用");
    const zhText = formatAgentDisplayStateText(zh, state);
    assert.ok(zhText.startsWith("模型不可用：") && zhText.includes("gemini-4-neon"), `localized: ${zhText}`);
  }
});

test("the live carrier of the same reason is used for the copy (its model wins)", () => {
  const activity = { ...failedStartActivity, spawnFailure: { reason: "model_unsupported", model: "gemini-4-neon-live", autoRestartPaused: true } } as AgentActivityState;
  const state = resolveAgentDisplayState(muse, activity, false);
  assert.equal(state.activity, "error");
  assert.equal(state.activityDetailKind, "runtime_unavailable", "kept: the status badge's start-failure copy reads it");
  assert.match(formatAgentDisplayStateText(en, state), /gemini-4-neon-live/);
});

test("each failed start a person must fix has a short title; the rest read the generic one", () => {
  const withReason = (spawnFailureReason: NonNullable<AgentRuntimeErrorState["spawnFailureReason"]>) =>
    resolveAgentDisplayState({ ...muse, lastRuntimeError: { ...muse.lastRuntimeError, spawnFailureReason } }, undefined, false);
  for (const [reason, enShort, zhShort] of [
    ["runtime_login_required", "Sign-in needed", "需要登录"],
    ["session_needs_reset", "Needs a restart", "需要重启"],
    ["env_var_not_allowed", "Can't reply right now", null],
  ] as const) {
    const state = withReason(reason);
    assert.equal(state.activity, "error", reason);
    assert.equal(formatAgentDisplayStateText(en, state, { withDetail: false }), enShort);
    if (zhShort) assert.equal(formatAgentDisplayStateText(zh, state, { withDetail: false }), zhShort);
    assert.ok(formatAgentDisplayStateText(en, state).startsWith(`${enShort}: `), "the sentence after it");
  }
});

test("a stopped agent, a retryable start failure and an agent at work keep their own state", () => {
  assert.equal(resolveAgentDisplayState({ ...muse, status: "stopped" }, undefined, false).activity, "offline", "a person's stop");
  const timeout = { ...muse, lastRuntimeError: { ...muse.lastRuntimeError, spawnFailureReason: "runtime_start_timeout" as const } };
  const retrying = resolveAgentDisplayState(timeout, failedStartActivity, false);
  assert.equal(retrying.activity, "offline", "the server retries it by itself");
  assert.equal(retrying.attention, undefined);
  const working = resolveAgentDisplayState({ ...muse, status: "active" }, { activity: "working", activityDetail: "", detailKind: "none" } as AgentActivityState, false);
  assert.equal(working.activity, "working", "only an offline agent");
  assert.equal(resolveAgentDisplayState({ ...muse, lastRuntimeError: null }, failedStartActivity, false).activity, "offline", "cleared by a good start");
});

test("its Computer offline stays the offline light over a stored failed start", () => {
  const state = resolveAgentDisplayState(muse, failedStartActivity, false, undefined, true);
  assert.equal(state.activity, "offline");
  assert.equal(state.blocked, "computer_offline");
});

function readiness(state: Readiness["state"], code: string | null): Readiness {
  return {
    state,
    primary: code ? { resource: { kind: "model", key: "shared:antigravity" }, code, behaviour: state === "ready" ? "advisory" : state, since: 0 } : null,
    scope: code ? "agent" : null,
    actor: code ? "agent_owner" : null,
    also: [],
  } as unknown as Readiness;
}

test("a blocked readiness is the error light with its title, whatever the activity (known and unknown codes)", () => {
  const online = { activity: "online", activityDetail: "", detailKind: "idle" } as AgentActivityState;
  for (const [code, title] of [["model_unavailable", "Model unavailable"], ["future_unknown_code", "Can't reply right now"], ["runtime_missing", "<runtime> not installed"], [null, "Can't reply right now"]] as const) {
    const agent = { status: "active" as const, runtime: "antigravity", readiness: readiness("blocked", code) };
    for (const activity of [online, undefined, failedStartActivity]) {
      const state = resolveAgentDisplayState(agent, activity, false);
      assert.equal(state.activity, "error", `${code}: orange`);
      assert.equal(state.attention?.kind, "readiness");
      assert.equal(state.likelyOnline, undefined);
      const short = formatAgentDisplayStateText(en, state, { withDetail: false });
      if (code === "runtime_missing") assert.match(short, /Antigravity.* not installed/);
      else assert.equal(short, title, "the badge's title");
      const full = formatAgentDisplayStateText(en, state);
      assert.ok(full.startsWith(`${short}: `) && full.length > short.length + 2, `title, then the sentence: ${full}`);
    }
  }
});

test("a readiness that is not blocked, or a Computer offline, does not turn the light orange", () => {
  const online = { activity: "online", activityDetail: "", detailKind: "idle" } as AgentActivityState;
  for (const r of [readiness("advisory", "model_unavailable"), readiness("waiting", "computer_restarting"), readiness("ready", null)]) {
    const state = resolveAgentDisplayState({ status: "active", readiness: r }, online, false);
    assert.equal(state.activity, "online", `${r.state}: a live session still works`);
    assert.equal(state.attention, undefined);
  }
  const offline = resolveAgentDisplayState({ status: "inactive", readiness: readiness("blocked", "computer_offline") }, { activity: "offline", activityDetail: "", detailKind: "none" } as AgentActivityState, false);
  assert.equal(offline.activity, "offline", "stone");
  assert.equal(offline.attention, undefined);
});

test("Retry keeps the start-failure rules on the error light", () => {
  const base = { activity: "error" as const, activityDetailKind: "runtime_unavailable" as const };
  assert.equal(agentNeedsManualRestart({ ...base, spawnFailureReason: "session_needs_reset", spawnFailurePaused: true }), false, "a restart resumes the same session");
  assert.equal(agentNeedsManualRestart({ ...base, spawnFailureReason: "model_unsupported", spawnFailurePaused: true }), true);
  assert.equal(agentNeedsManualRestart({ activity: "error", activityDetailKind: "runtime_error", runtimeErrorClass: "RateLimitError" }), false);
  assert.equal(agentNeedsManualRestart({ activity: "error", activityDetailKind: "runtime_error" }), true);
});
