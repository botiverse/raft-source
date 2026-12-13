import assert from "node:assert/strict";
import { test } from "vitest";

import { AGENT_SCREEN_MAX_BYTES, agentScreenByteLength, fitAgentScreen, safeParseAgentScreenMessage, safeParseAgentScreenReadResponse, type AgentScreenWire } from "./agentScreen";

// docs/contracts/agent-screen.md: the wire carries the windows, strict and
// capped in bytes; a screen over the cap loses lines from the middle of its
// heaviest windows, each saying how many and where, and nothing else.

const win = (id: string, lines: string[], extra: Partial<AgentScreenWire["windows"][number]> = {}) => ({
  id, app: "notes", title: id, holding: "", onScreen: true, focused: false, changedAt: 3, tokens: 10, lines, ...extra,
});

const screenOf = (windows: AgentScreenWire["windows"]): AgentScreenWire => ({
  step: 7, budget: 64_000, promptTokens: 9_000, windows, capturedAt: "2026-12-01T02:00:00.000Z",
});

test("a screen within the cap is left as it is", () => {
  const screen = screenOf([win("w1", ["a", "b"])]);
  assert.equal(fitAgentScreen(screen), screen);
});

test("over the cap, lines go from the middle of the heaviest window, its first and last lines stay, and the cut says how many and where", () => {
  const big = Array.from({ length: 400 }, (_, i) => `line ${i} ${"中".repeat(40)}`);
  const small = ["keep me", "and me"];
  const screen = screenOf([win("w1", small), win("w2", big, { focused: true })]);
  const cap = 8 * 1024;
  const fitted = fitAgentScreen(screen, cap);
  assert.ok(agentScreenByteLength(fitted) <= cap);
  assert.deepEqual(fitted.windows[0], screen.windows[0]);
  const cutWin = fitted.windows[1]!;
  assert.ok(cutWin.cut);
  assert.equal(cutWin.lines.length + cutWin.cut.lines, big.length);
  assert.equal(cutWin.lines[0], big[0]);
  assert.equal(cutWin.lines.at(-1), big.at(-1));
  // What is kept is the head up to `at` and the tail after the cut, in order.
  assert.deepEqual(cutWin.lines, [...big.slice(0, cutWin.cut.at), ...big.slice(cutWin.cut.at + cutWin.cut.lines)]);
  assert.equal(cutWin.focused, true);
  assert.equal(fitted.step, screen.step);
  // The fitted screen passes the wire.
  assert.equal(safeParseAgentScreenMessage({ agentId: "a-1", sessionId: "s-1", screen: fitted }).success, true);
  assert.equal(screen.windows[1]!.lines.length, big.length, "the input is not changed");
});

test("the wire: strict, capped in bytes, with a time and its session", () => {
  const screen = screenOf([win("w1", ["ok"])]);
  const parsed = safeParseAgentScreenMessage({ type: "agent:screen", agentId: "a-1", sessionId: "s-1", screen });
  assert.deepEqual(parsed, { success: true, agentId: "a-1", sessionId: "s-1", screen });
  assert.equal(safeParseAgentScreenMessage({ agentId: "a-1", sessionId: "s-1", screen: { ...screen, extra: 1 } }).success, false);
  assert.equal(safeParseAgentScreenMessage({ agentId: "a-1", sessionId: "s-1", screen: { ...screen, windows: [{ ...win("w1", []), extra: 1 }] } }).success, false);
  // How many windows past the cap were left out: a positive count, or absent.
  assert.equal(safeParseAgentScreenMessage({ agentId: "a-1", sessionId: "s-1", screen: { ...screen, windowsLeftOut: 6 } }).success, true);
  assert.equal(safeParseAgentScreenMessage({ agentId: "a-1", sessionId: "s-1", screen: { ...screen, windowsLeftOut: 0 } }).success, false);
  // The v1 text shape is not a screen.
  assert.equal(safeParseAgentScreenMessage({ agentId: "a-1", sessionId: "s-1", screen: { text: "ok", truncatedBytes: 0, capturedAt: screen.capturedAt } }).success, false);
  const lines = Array.from({ length: 80 }, () => "é".repeat(2_000));
  assert.equal(safeParseAgentScreenMessage({ agentId: "a-1", sessionId: "s-1", screen: screenOf([win("w1", lines)]) }).success, false);
  assert.ok(agentScreenByteLength(screenOf([win("w1", lines)])) > AGENT_SCREEN_MAX_BYTES);
  assert.equal(safeParseAgentScreenMessage({ agentId: "bad id", sessionId: "s-1", screen }).success, false);
  // A frame that does not say its session (or says an empty or non-string one) is not kept.
  assert.equal(safeParseAgentScreenMessage({ agentId: "a-1", screen }).success, false);
  assert.equal(safeParseAgentScreenMessage({ agentId: "a-1", sessionId: "", screen }).success, false);
  assert.equal(safeParseAgentScreenMessage({ agentId: "a-1", sessionId: null, screen }).success, false);
  assert.equal(safeParseAgentScreenMessage(null).success, false);
});

test("a read reply in another shape, as from a server one release apart, is not a screen", () => {
  const screen = screenOf([win("w1", ["ok"])]);
  const known = { status: "known", screen, receivedAt: "2026-12-01T02:00:01.000Z" };
  assert.deepEqual(safeParseAgentScreenReadResponse(known), known);
  assert.deepEqual(safeParseAgentScreenReadResponse({ status: "none" }), { status: "none" });
  // The v1 reply: the screen as text, no `screen`.
  assert.equal(safeParseAgentScreenReadResponse({ status: "known", text: "── chat ──", truncatedBytes: 0, capturedAt: screen.capturedAt, receivedAt: screen.capturedAt }), null);
  assert.equal(safeParseAgentScreenReadResponse({ status: "known", screen: { ...screen, windows: undefined }, receivedAt: known.receivedAt }), null);
  assert.equal(safeParseAgentScreenReadResponse({ status: "known", screen }), null);
  assert.equal(safeParseAgentScreenReadResponse({ status: "later" }), null);
  assert.equal(safeParseAgentScreenReadResponse(null), null);
  assert.equal(safeParseAgentScreenReadResponse("<html>"), null);
});
