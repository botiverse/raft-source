import assert from "node:assert/strict";
import "./helpers/domSetup";
import { act } from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { TooltipProvider } from "@botiverse/raft-ui";
import type { AgentHostedRuntimeSummary, HostedRuntimeModelsView } from "@botiverse/raft-shared";
import { afterEach, test, vi } from "vitest";


// The hosted runtime's Retry-with-model reads its models through the API client.
const fixture = vi.hoisted(() => ({
  api: { get: async () => ({ data: null as unknown }) },
}));
vi.mock("../src/api/client", () => ({ default: fixture.api }));

import { AgentToolStuckNotice } from "../src/components/agent/AgentToolStuckNotice";
import { HostedRuntimeStatus } from "../src/components/agent/HostedRuntimeStatus";
import { AgentRuntimeErrorNotice } from "../src/features/agent/AgentRuntimeErrorNotice";
import { AgentStartErrorNotice } from "../src/features/agent/AgentStartErrorNotice";
import { TestIntlProvider } from "./helpers/intl";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

// The line's minutes come from the live clock, not from a read at render: a
// profile left open keeps counting how long the tool call has been quiet.
test("the stuck line's minutes keep counting while it stays on screen", () => {
  vi.useFakeTimers();
  const toolStuck = {
    toolName: "bash",
    toolDetailKind: "running_command" as const,
    startedAtMs: Date.now() - 6 * 60_000,
    quietSinceMs: Date.now() - 5 * 60_000,
    thresholdMs: 5 * 60_000,
    queuedMessages: 0,
  };
  render(<TestIntlProvider><AgentToolStuckNotice toolStuck={toolStuck} /></TestIntlProvider>);
  assert.match(screen.getByTestId("agent-tool-stuck").textContent ?? "", /\b5 min/);

  act(() => { vi.advanceTimersByTime(2 * 60_000); });
  assert.match(screen.getByTestId("agent-tool-stuck").textContent ?? "", /\b7 min/);
});

// Stop is the status's action: an outline Button right after the stuck line,
// on the same line (no wrap); the line's text shrinks (truncates) instead.
test("Stop current turn is a button right after the stuck line, which does not wrap", () => {
  const toolStuck = {
    toolName: "a_really_long_mcp_server__with_an_even_longer_tool_name_that_runs_forever",
    toolDetailKind: "running_command" as const,
    startedAtMs: Date.now() - 6 * 60_000,
    quietSinceMs: Date.now() - 5 * 60_000,
    thresholdMs: 5 * 60_000,
    queuedMessages: 2,
  };
  let stopped = 0;
  render(<TestIntlProvider><TooltipProvider><AgentToolStuckNotice toolStuck={toolStuck} onStop={() => { stopped += 1; }} /></TooltipProvider></TestIntlProvider>);
  const line = screen.getByTestId("agent-tool-stuck");
  const stop = screen.getByRole("button", { name: "Stop current turn" });
  assert.equal(stop.getAttribute("data-testid"), "agent-tool-stuck-stop");
  assert.ok(!line.classList.contains("flex-wrap"), "structural guard: the stuck line never wraps Stop onto its own line (layout: the visual case)");
  assert.ok(stop.parentElement === line, "Stop is on the stuck line itself");
  assert.ok(stop.previousElementSibling === screen.getByTestId("agent-tool-stuck-text"), "Stop comes right after the text");
  fireEvent.click(stop);
  assert.equal(stopped, 1);
});

// "Retry with {model}" on a hosted agent whose provider refused the picked model:
// the full label is the button's accessible name; only the model's name shortens
// (the layout itself: visual case components.members.agent-status-actions.*).
const LONG_LABEL = "DeepSeek V4 Flash Reasoning Extended Context Preview (2026-11)";

const summary: AgentHostedRuntimeSummary = {
  provider: "antiproton",
  state: "failed",
  providerAgentId: null,
  syncPending: false,
  push: null,
  lastError: { code: "unknown_model", message: "unknown model", httpStatus: 400, at: "2026-11-30T00:00:00.000Z" },
  attemptCount: 1,
  nextAttemptAt: null,
  activatedAt: null,
  retryNeedsModel: true,
};

test("Retry with a long model name: a button whose name is the full label, only the model's name truncating", async () => {
  const view: HostedRuntimeModelsView = { models: [], default: "deepseek-flash", defaultLabel: LONG_LABEL, locked: false };
  fixture.api.get = async () => ({ data: view });
  render(
    <TestIntlProvider><TooltipProvider>
      <HostedRuntimeStatus summary={summary} onRetry={async () => {}} />
    </TooltipProvider></TestIntlProvider>,
  );
  const full = `Retry with Default (${LONG_LABEL})`;
  const retry = await waitFor(() => screen.getByRole("button", { name: full }));
  assert.equal(retry.getAttribute("data-testid"), "agent-hosted-runtime-retry-with-model");
  const modelName = screen.getByTestId("agent-hosted-runtime-retry-model-name");
  assert.ok(retry.contains(modelName));
  assert.equal(modelName.textContent, `Default (${LONG_LABEL})`);
  assert.equal(retry.textContent, full);
});

// #710 group C: the start-failure notice shows the whole reason, wrapping (not
// one truncated line with the rest on hover), and closes with a named button
// (the layout itself: visual case components.members.agent-notices-long-text.*).
const LONG_START_REFUSAL = "This agent can't start on Dev Box yet: the Computer's daemon is older than the Claude Code runtime needs, so update the daemon on Dev Box from its settings and then start the agent again.";

test("the start-failure notice shows the whole reason, not truncated, and closes with a button named Close", () => {
  let closed = 0;
  render(
    <TestIntlProvider><TooltipProvider>
      <AgentStartErrorNotice message={LONG_START_REFUSAL} onClose={() => { closed += 1; }} />
    </TooltipProvider></TestIntlProvider>,
  );
  const notice = screen.getByTestId("agent-start-error");
  const text = screen.getByText(LONG_START_REFUSAL);
  assert.equal(text.textContent, LONG_START_REFUSAL, "the whole reason is on screen");
  for (let element: HTMLElement | null = text; element && element !== notice.parentElement; element = element.parentElement) {
    assert.ok(!/\b(truncate|line-clamp-\d+)\b/.test(element.className), `nothing cuts the reason off: ${element.className}`);
  }
  const close = screen.getByRole("button", { name: "Close" });
  assert.ok(notice.contains(close));
  fireEvent.click(close);
  assert.equal(closed, 1);
  assert.equal(notice.getAttribute("data-slot"), "panel-notice", "the same raft-ui PanelNotice as the other errors under the head");
  const lead = notice.firstElementChild;
  assert.ok(lead?.tagName.toLowerCase() === "svg" && lead.classList.contains("lucide-triangle-alert"), "the warning icon leads the text");
  assert.equal(notice.getAttribute("role"), "status", "a refusal just now is announced, politely");
});

// #proj-mobile:217ddb05 (huxijin): a manager's runtime error shows its
// reason whole, never clamped to two lines, with Copy and View logs in
// PanelNoticeActions (raft-ui puts them under the text below 480px).
test("the runtime error notice shows the whole reason, not clamped, with its actions in PanelNoticeActions", () => {
  render(
    <TestIntlProvider><TooltipProvider>
      <AgentRuntimeErrorNotice
        errorText={LONG_START_REFUSAL}
        canViewDetails
        runtimeErrorKind={null}
        agentTitle="Otter"
        getDiagnosticInfo={() => "agent: otter"}
        showAskAdmin={false}
        onViewLogs={() => {}}
      />
    </TooltipProvider></TestIntlProvider>,
  );
  const notice = screen.getByTestId("agent-runtime-error-banner");
  const text = screen.getByText(LONG_START_REFUSAL);
  for (let element: HTMLElement | null = text; element && element !== notice.parentElement; element = element.parentElement) {
    assert.ok(!/\b(truncate|line-clamp-\d+)\b/.test(element.className), `nothing cuts the reason off: ${element.className}`);
  }
  const logs = screen.getByRole("button", { name: "View logs" });
  assert.ok(logs.closest("[data-slot='panel-notice-actions']"), "View logs is in PanelNoticeActions");
  // The copy action is icon-only: it declares its inset, so alone it stays on
  // the first line and under the text its icon box lands on the text's start.
  const copyRoot = screen.getByRole("button", { name: "Copy info" }).closest("[data-slot='copyable-code-root']");
  assert.equal(copyRoot?.parentElement?.getAttribute("data-slot"), "panel-notice-actions", "the copy action is a direct child of the actions");
  assert.ok(copyRoot?.hasAttribute("data-icon-inset"), "the copy action declares its icon inset");
});

test("a manager's runtime error with a code shows its detail whole too", () => {
  const detail = `${LONG_START_REFUSAL} Request id 0f3c2a; the provider said the model is not available to this key.`;
  render(
    <TestIntlProvider><TooltipProvider>
      <AgentRuntimeErrorNotice
        errorText="raw"
        canViewDetails
        runtimeErrorKind={null}
        runtimeErrorCode="model_unavailable"
        errorDetail={detail}
        agentTitle="Otter"
        getDiagnosticInfo={() => "agent: otter"}
        showAskAdmin={false}
      />
    </TooltipProvider></TestIntlProvider>,
  );
  const notice = screen.getByTestId("agent-runtime-error-banner");
  const detailLine = screen.getByTestId("agent-runtime-error-detail");
  assert.equal(detailLine.textContent, detail, "the whole detail is on screen");
  for (let element: HTMLElement | null = detailLine; element && element !== notice.parentElement; element = element.parentElement) {
    assert.ok(!/\b(truncate|line-clamp-\d+)\b/.test(element.className), `nothing cuts the detail off: ${element.className}`);
  }
});

// #710 group C: the out-of-credit banner's actions are in raft-ui's BannerAction,
// which puts them under the text when it doesn't fit beside them (under 480px
// always), so the text keeps the banner's width.
test("the out-of-credit banner has one action, View model settings, in BannerAction, and no diagnostic copy", () => {
  let opened = 0;
  render(
    <TestIntlProvider><TooltipProvider>
      <AgentRuntimeErrorNotice
        errorText="Model service balance too low"
        canViewDetails
        runtimeErrorKind="billingExhausted"
        agentTitle="Otter"
        getDiagnosticInfo={() => "agent: otter"}
        onOpenModelSettings={() => { opened += 1; }}
        showAskAdmin
      />
    </TooltipProvider></TestIntlProvider>,
  );
  const banner = screen.getByTestId("agent-runtime-error-banner");
  const settings = screen.getByRole("button", { name: "View model settings" });
  const action = settings.closest("[data-slot='banner-action']");
  assert.ok(action && banner.contains(action), "View model settings is in BannerAction");
  assert.ok(screen.queryByRole("button", { name: "Copy info" }) === null, "no diagnostic copy: out of credit is not a fault to diagnose");
  assert.ok(!screen.getByTestId("agent-billing-banner").contains(settings), "the body text holds no action");
  fireEvent.click(settings);
  assert.equal(opened, 1);
  assert.equal(banner.getAttribute("data-slot"), "banner", "a raft-ui Banner");
  assert.equal(banner.getAttribute("role"), null, "not a live region: the stored error is not announced each time the profile opens");
});
