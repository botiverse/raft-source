// DOM nodes never go to node:assert as values (tests/assertionNullCompareGuard.test.ts).
// #oar-raft:#72: model field runtime CLI upgrade hints (v5 unified single-line UX + Layer 1 & Layer 2).
import assert from "node:assert/strict";
import "./helpers/domSetup";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { RuntimeFormV2Field, RuntimeFormV2Sources } from "@botiverse/raft-runtime-form";
import type { RuntimeUpgradeResult } from "@botiverse/raft-shared";
import { useAgentStore } from "../src/store/agentStore";
import { useAuthStore } from "../src/store/authStore";
import { useMachineStore } from "../src/store/machineStore";
import type { Machine } from "../src/store/machineStore";
import { useServerStore } from "../src/store/serverStore";

import { RuntimeFormV2FieldControl } from "../src/components/agent/RuntimeFormV2FieldControl";
import {
  countUpgradeGatedUnavailableModels,
  isUpgradeRelatedUnavailableReason,
  resolveModelUpgradeHint,
  runtimeModelUpgradeFailureCopy,
} from "../src/features/computer/runtimeModelUpgradeHint";
import { RuntimeUpgradeTargetContext } from "../src/features/computer/runtimeUpgradeTarget";
import { checkSuggestedVersionWithServed, setServedSuggestedVersions, useServedSuggestedVersions } from "../src/features/computer/servedSuggestedVersions";
import { checkSuggestedVersion, parseSuggestedVersions } from "@botiverse/oar/suggested-versions";
import api from "../src/api/client";
import type { RuntimeUpgradeTarget } from "../src/features/computer/runtimeUpgradeTarget";
import { RuntimeAuthClient } from "../src/utils/runtimeAuthClient";
import type { RuntimeAuthView } from "../src/utils/runtimeAuthClient";
import { TestIntlProvider } from "./helpers/intl";

afterEach(() => {
  cleanup();
  useServedSuggestedVersions.setState({ manifest: null });
});

const MODEL_FIELD = {
  key: "model",
  kind: "select",
  required: true,
  advanced: false,
  label: "Model",
  hint: "Models Claude Code accepts.",
  optionSourceId: "model",
  allowCustom: true,
  visibleWhen: [],
} as RuntimeFormV2Field;

const OFFERED: RuntimeAuthView = {
  status: { collectedAt: "2026-11-26T10:00:00.000Z", runtimes: { claude: { kind: "logged_in" }, codex: { kind: "logged_in" } } },
  availability: "ok",
  runtimes: ["claude", "codex"],
  logoutRuntimes: ["claude", "codex"],
  canAct: true,
  runtimeUpgrade: true,
  upgradableRuntimes: ["claude", "codex"],
};

function fakeClient(
  view: RuntimeAuthView,
  upgrade: () => Promise<{ result: RuntimeUpgradeResult }> = async () => ({ result: { kind: "upgraded", from: "2.1.280", to: "2.1.321" } }),
) {
  let reads = 0;
  const posts: string[] = [];
  const bodies: unknown[] = [];
  const http = {
    get: async <T,>() => {
      reads += 1;
      return view as T;
    },
    post: async <T,>(url: string, body?: unknown) => {
      posts.push(url);
      bodies.push(body);
      return (await upgrade()) as T;
    },
  };
  const socket = { current: () => null, onReplaced: () => () => {} };
  return { getReads: () => reads, posts, bodies, client: new RuntimeAuthClient(http, socket) };
}

function liveSources(unavailableOptions?: Array<{ value: string; label: string; reason?: string }>): RuntimeFormV2Sources {
  return {
    model: {
      sourceId: "model",
      kind: "select",
      pointer: "/model",
      options: [{ value: "claude-sonnet-4-5", label: "Claude Sonnet 4.5" }],
      defaultValue: "claude-sonnet-4-5",
      ...(unavailableOptions ? { unavailableOptions } : {}),
    } as RuntimeFormV2Sources[string],
  };
}

function renderModelField(options: {
  runtimeId: string;
  sources: RuntimeFormV2Sources;
  target: RuntimeUpgradeTarget | null;
  locale?: "en" | "zh-cn";
  onRetrySource?: (sourceId: string) => void;
  retryingSourceIds?: readonly string[];
}) {
  return render(
    <TestIntlProvider locale={options.locale ?? "en"}>
      <RuntimeUpgradeTargetContext.Provider value={options.target}>
        <RuntimeFormV2FieldControl
          runtimeId={options.runtimeId}
          field={MODEL_FIELD}
          sources={options.sources}
          values={{ model: "claude-sonnet-4-5" }}
          onChange={() => {}}
          error={undefined}
          editing={false}
          onRetrySource={options.onRetrySource}
          retryingSourceIds={options.retryingSourceIds ?? []}
        />
      </RuntimeUpgradeTargetContext.Provider>
    </TestIntlProvider>,
  );
}

test("priority resolver orders runtime_outdated (danger) > upgrade-gated unavailable models (muted) > OAR suggested version (muted)", () => {
  assert.deepEqual(
    resolveModelUpgradeHint({
      runtimeId: "claude",
      installedVersion: "2.1.200",
      sourceStatus: { status: "unavailable", reason: "runtime_outdated", retryable: true },
      unavailableOptions: [{ reason: "Update Claude Code to use this model" }],
    }),
    { kind: "runtime_outdated", tone: "danger" },
  );

  assert.deepEqual(
    resolveModelUpgradeHint({
      runtimeId: "claude",
      installedVersion: "2.1.200",
      sourceStatus: null,
      unavailableOptions: [
        { reason: "Update Claude Code to use this model" },
        { reason: "Requires Claude Code v2.1.321" },
        { reason: "Requires Claude Max plan" },
      ],
    }),
    { kind: "unavailable_models", tone: "muted", count: 2 },
  );

  assert.deepEqual(
    resolveModelUpgradeHint({
      runtimeId: "codex",
      installedVersion: "0.150.0",
      sourceStatus: null,
      unavailableOptions: [{ reason: "Needs a paid plan" }],
    }),
    { kind: "suggested_version", tone: "muted", installedVersion: "0.150.0", suggestedMinVersion: "0.177.3" },
  );

  assert.equal(
    resolveModelUpgradeHint({
      runtimeId: "codex",
      installedVersion: "0.177.3",
      sourceStatus: null,
      unavailableOptions: [{ reason: "Needs a paid plan" }],
    }),
    null,
    "at/above OAR suggested floor with only plan-gated disabled models shows no upgrade hint",
  );

  assert.equal(
    resolveModelUpgradeHint({
      runtimeId: "claude",
      installedVersion: "2.1.200",
      sourceStatus: { status: "fallback", reason: "probe_timeout", retryable: true },
      unavailableOptions: undefined,
    }),
    null,
    "non-outdated listing failures keep their own status line",
  );

  assert.equal(isUpgradeRelatedUnavailableReason("Update Claude Code to use this model"), true);
  assert.equal(isUpgradeRelatedUnavailableReason("Needs a paid plan"), false);
  assert.equal(countUpgradeGatedUnavailableModels(undefined), 0);
});

test("State 1 (Layer 1): upgrade-gated disabled models render muted hint with inline Upgrade, run in place, and auto-refresh", async () => {
  let finish!: (answer: { result: RuntimeUpgradeResult }) => void;
  const { client, posts } = fakeClient(OFFERED, () => new Promise((resolve) => { finish = resolve; }));
  const retried: string[] = [];

  renderModelField({
    runtimeId: "claude",
    sources: liveSources([
      { value: "claude-fable-5-2", label: "Claude Fable 5.2", reason: "Update Claude Code to use this model" },
      { value: "claude-fable-5-2-fast", label: "Claude Fable 5.2 Fast", reason: "Requires Claude Code 2.1.321+" },
    ]),
    target: { serverId: "s1", machineId: "m1", runtimeId: "claude", runtimeVersion: "2.1.283", canManage: true, client },
    onRetrySource: (id) => retried.push(id),
  });

  const action = await screen.findByTestId("runtime-upgrade-action");
  const statusEl = screen.getByTestId("runtime-form-v2-model-status");
  assert.equal(statusEl.getAttribute("data-upgrade-hint"), "unavailable_models");
  assert.ok(statusEl.className.includes("text-foreground-muted"), "State 1 uses muted tone, not danger or warning");
  assert.ok(!statusEl.className.includes("border-l"), "v5 unified message line removes left vertical hairline");
  assert.match(statusEl.textContent ?? "", /2 models require upgrading Claude Code\.\s*Upgrade/);

  fireEvent.click(action);
  assert.equal((await screen.findByTestId("runtime-upgrade-running")).textContent, "Upgrading…");
  assert.deepEqual(posts, ["/servers/s1/machines/m1/runtimes/claude/upgrade"]);

  await act(async () => finish({ result: { kind: "upgraded", from: "2.1.283", to: "2.1.321" } }));
  assert.deepEqual(retried, ["model"]);
});

test("State 3 (Layer 2): installed CLI below OAR suggested-versions floor renders muted Chinese hint and inline upgrade", async () => {
  const { client } = fakeClient(OFFERED);
  renderModelField({
    runtimeId: "codex",
    sources: liveSources(),
    target: { serverId: "s1", machineId: "m1", runtimeId: "codex", runtimeVersion: "0.150.0", canManage: true, client },
    locale: "zh-cn",
  });

  await screen.findByTestId("runtime-upgrade-action");
  const statusEl = screen.getByTestId("runtime-form-v2-model-status");
  assert.equal(statusEl.getAttribute("data-upgrade-hint"), "suggested_version");
  assert.ok(statusEl.className.includes("text-foreground-muted"));
  assert.equal(statusEl.textContent, "Codex CLI 版本较旧，可能缺少新模型。升级");
});

test("State 2 (runtime_outdated) uses danger tone, names the runtime tool, and omits space after Chinese full stop", async () => {
  const { client } = fakeClient(OFFERED);
  renderModelField({
    runtimeId: "claude",
    sources: {
      model: {
        sourceId: "model",
        kind: "select",
        pointer: "/model",
        options: [{ value: "claude-sonnet-4-5", label: "Claude Sonnet 4.5" }],
        defaultValue: "claude-sonnet-4-5",
        status: "fallback",
        reason: "runtime_outdated",
        retryable: true,
      } as RuntimeFormV2Sources[string],
    },
    target: { serverId: "s1", machineId: "m1", runtimeId: "claude", runtimeVersion: "1.0.0", canManage: true, client },
    locale: "zh-cn",
  });

  await screen.findByTestId("runtime-upgrade-action");
  const statusEl = screen.getByTestId("runtime-form-v2-model-status");
  assert.equal(statusEl.getAttribute("data-upgrade-hint"), "runtime_outdated");
  assert.ok(statusEl.className.includes("text-danger-strong"), "State 2 uses danger tone");
  assert.ok(!statusEl.className.includes("border-l"));
  assert.equal(statusEl.textContent, "Claude Code 版本太旧，列不出可选模型，先显示标准列表。升级");
});

test("non-owner viewer skips /runtime-auth fetch, hides Upgrade, and sees owner copy without extra CJK space", async () => {
  const { client, getReads } = fakeClient(OFFERED);
  renderModelField({
    runtimeId: "codex",
    sources: liveSources(),
    target: { serverId: "s1", machineId: "m1", runtimeId: "codex", runtimeVersion: "0.150.0", canManage: false, client },
    locale: "zh-cn",
  });

  const line = await screen.findByTestId("runtime-upgrade-no-permission");
  assert.equal(line.textContent, "Codex CLI 版本较旧，可能缺少新模型。Computer 的所有者可以升级。");
  assert.ok(screen.queryByTestId("runtime-upgrade-action") === null);
  assert.equal(getReads(), 0, "viewer without Computer access must not trigger a guaranteed-403 /runtime-auth request");
});

test("failed upgrade appends specific reason when available and offers inline Retry", async () => {
  const offline = Object.assign(new Error("409"), { response: { status: 409, data: { code: "computer_offline" } } });
  let attempts = 0;
  const { client } = fakeClient(OFFERED, async () => {
    attempts += 1;
    if (attempts === 1) throw offline;
    return { result: { kind: "upgraded", from: "0.150.0", to: "0.166.0" } };
  });

  renderModelField({
    runtimeId: "codex",
    sources: liveSources(),
    target: { serverId: "s1", machineId: "m1", runtimeId: "codex", runtimeVersion: "0.150.0", canManage: true, client },
    locale: "zh-cn",
  });

  fireEvent.click(await screen.findByTestId("runtime-upgrade-action"));
  const outcome = await screen.findByTestId("runtime-upgrade-outcome");
  assert.equal(outcome.textContent, "升级没有完成：此 Computer 已离线。重试");

  fireEvent.click(screen.getByTestId("runtime-upgrade-action"));
  assert.match((await screen.findByTestId("runtime-upgrade-outcome")).textContent ?? "", /已将 Codex CLI 从 0\.150\.0 升级到 0\.166\.0/);
  assert.equal(attempts, 2);

  assert.deepEqual(
    runtimeModelUpgradeFailureCopy({ kind: "refused", reason: "computer_timeout" }),
    { id: "agent.runtimeFormV2.upgradeHint.failedTimeout", retryable: true },
  );
  assert.deepEqual(
    runtimeModelUpgradeFailureCopy({ kind: "done", result: { kind: "unsupported", reason: "requires_terminal" } }),
    { id: "agent.runtimeFormV2.upgradeHint.failedRequiresTerminal", retryable: false },
  );
});

test("dropdown localizes upgrade-gated disabled model reasons and uses Computer in Chinese group header", async () => {
  renderModelField({
    runtimeId: "claude",
    sources: liveSources([
      { value: "claude-fable-5-2", label: "Claude Fable 5.2", reason: "Update Claude Code to use this model" },
      { value: "claude-fable-5-2-fast", label: "Claude Fable 5.2 Fast", reason: "Requires Claude Code 2.1.321+" },
      { value: "claude-max-only", label: "Claude Max", reason: "Requires Max plan" },
    ]),
    target: null,
    locale: "zh-cn",
  });

  const input = screen.getByTestId("runtime-form-v2-model");
  fireEvent.focus(input);
  fireEvent.keyDown(input, { key: "ArrowDown" });
  await screen.findByText("这台 Computer 上不可用");
  assert.ok(screen.queryByText("需要更新 Claude Code") !== null);
  assert.ok(screen.queryByText("需要 Claude Code 2.1.321 或更新版本") !== null);
  assert.ok(screen.queryByText("Requires Max plan") !== null, "non-upgrade plan reasons stay verbatim");
});

test("header refresh icon is removed; Refresh list lives inside the dropdown footer and non-upgrade retrying shows inline spinner", async () => {
  const retried: string[] = [];
  const { rerender } = renderModelField({
    runtimeId: "codex",
    sources: liveSources(),
    target: null,
    onRetrySource: (id) => retried.push(id),
  });

  // Closed combobox has no header refresh icon button.
  assert.ok(screen.queryByTestId("runtime-form-v2-refresh-source-model") === null);

  // Open combobox -> bottom footer shows "Refresh list".
  const input = screen.getByTestId("runtime-form-v2-model");
  fireEvent.focus(input);
  fireEvent.keyDown(input, { key: "ArrowDown" });
  const refreshBtn = await screen.findByTestId("runtime-form-v2-refresh-source-model");
  assert.equal(refreshBtn.textContent, "Refresh list");
  fireEvent.click(refreshBtn);
  assert.deepEqual(retried, ["model"]);

  // Non-upgrade retryable failure while retrying replaces Retry link with inline spinner.
  rerender(
    <TestIntlProvider locale="en">
      <RuntimeUpgradeTargetContext.Provider value={null}>
        <RuntimeFormV2FieldControl
          runtimeId="codex"
          field={MODEL_FIELD}
          sources={{
            model: {
              sourceId: "model",
              kind: "select",
              pointer: "/model",
              options: [{ value: "gpt-6.1-sol", label: "GPT 6.1 Sol" }],
              defaultValue: "gpt-6.1-sol",
              status: "fallback",
              reason: "probe_timeout",
              retryable: true,
            } as RuntimeFormV2Sources[string],
          }}
          values={{ model: "gpt-6.1-sol" }}
          onChange={() => {}}
          error={undefined}
          editing={false}
          onRetrySource={(id) => retried.push(id)}
          retryingSourceIds={["model"]}
        />
      </RuntimeUpgradeTargetContext.Provider>
    </TestIntlProvider>,
  );

  assert.equal(screen.getByTestId("runtime-form-v2-model-retrying").textContent, "Retrying…");
  assert.ok(screen.queryByTestId("runtime-form-v2-model-retry") === null);
});

test("runtimeModelUpgradeFailureCopy marks broken outcome non-retryable with reinstall copy", () => {
  assert.deepEqual(
    runtimeModelUpgradeFailureCopy({ kind: "done", result: { kind: "broken", exitCode: null } }),
    { id: "agent.runtimeFormV2.upgradeHint.failedBroken", retryable: false },
  );
});

test("#proj-runtime:#150: RuntimeFormV2FieldControl marks Antigravity options with Needs v1.25.8, shows inline Upgrade computer CTA, and guards Built-in edit mode", async () => {
  const machine: Machine = {
    id: "m1",
    name: "Mac mini",
    status: "online",
    runtimes: ["antigravity", "builtin"],
    isComputer: true,
    controlledByCurrentUser: true,
    computerAttachedByCurrentUser: true,
    computerVersion: "1.25.7",
    daemonVersion: "1.25.7",
    remoteUpgradeSupported: true,
    computerUpgradeAvailable: true,
    computerBroadcastPolicy: {
      eligibility: "eligible",
      targetVersion: "1.54.0",
      targetRole: "post_K",
      migrationClass: "seamless",
      policyRevision: "rev-1",
      reasonCode: "eligible",
    },
    owner: { id: "user-olive", name: "olive", displayName: "Olive" },
    lastHeartbeat: "2026-12-04T07:00:00Z",
    createdAt: "2026-01-01T00:00:00Z",
  };
  useServerStore.setState({ current: { id: "s1", slug: "team", name: "Team", role: "member" } } as never);
  useAuthStore.setState({ user: { id: "user-olive" } } as never);
  useMachineStore.setState({
    machines: [machine],
    latestComputerVersion: "1.54.0",
    loadStatus: "loaded",
    computerUpgradeSubmitting: {},
    computerUpgradeAccepted: {},
  } as never);
  useAgentStore.setState({ agents: [] } as never);

  const agySources: RuntimeFormV2Sources = {
    model: {
      sourceId: "model",
      kind: "select",
      pointer: "/model",
      status: "live",
      options: [
        { value: "claude-opus-4-6-thinking", label: "Claude Opus 4.6" },
        { value: "gemini-3-pro", label: "Gemini 3 Pro" },
      ],
      defaultValue: "",
    } as RuntimeFormV2Sources[string],
  };

  // 1. Antigravity on Computer 1.25.7 -> option meta "Needs v1.25.8" + advisory picker line + Upgrade computer -> named confirm.
  render(
    <TestIntlProvider locale="en">
      <RuntimeUpgradeTargetContext.Provider
        value={{ serverId: "s1", machineId: "m1", runtimeId: "antigravity", computerVersion: "1.25.7", canManage: true }}
      >
        <RuntimeFormV2FieldControl
          runtimeId="antigravity"
          field={MODEL_FIELD}
          sources={agySources}
          values={{ model: "claude-opus-4-6-thinking" }}
          onChange={() => {}}
          error={undefined}
          editing={false}
          retryingSourceIds={[]}
        />
      </RuntimeUpgradeTargetContext.Provider>
    </TestIntlProvider>,
  );

  const upgradeAction = await waitFor(() => screen.getByTestId("runtime-form-v2-model-computer-upgrade"));
  assert.equal(upgradeAction.textContent, "Upgrade computer");
  assert.ok(
    screen.getByTestId("runtime-form-v2-model-computer-version-notice").textContent?.includes(
      "Picking a model needs Raft Computer v1.25.8 or later; Mac mini has v1.25.7. Until it's upgraded, Antigravity CLI uses its default model.",
    ),
  );
  fireEvent.click(upgradeAction);
  assert.ok(screen.getByText("Upgrade Mac mini to v1.54.0?"));
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  const input = screen.getByTestId("runtime-form-v2-model");
  fireEvent.focus(input);
  fireEvent.keyDown(input, { key: "ArrowDown" });
  const needsMeta = await waitFor(() => screen.getAllByText("Needs v1.25.8"));
  assert.ok(needsMeta.length >= 2, "every explicit Antigravity option shows Needs v1.25.8");
  cleanup();

  // 2. Computer 1.25.8 -> no notice.
  render(
    <TestIntlProvider locale="en">
      <RuntimeUpgradeTargetContext.Provider
        value={{ serverId: "s1", machineId: "m1", runtimeId: "antigravity", computerVersion: "1.25.8", canManage: true }}
      >
        <RuntimeFormV2FieldControl
          runtimeId="antigravity"
          field={MODEL_FIELD}
          sources={agySources}
          values={{ model: "claude-opus-4-6-thinking" }}
          onChange={() => {}}
          error={undefined}
          editing={false}
          retryingSourceIds={[]}
        />
      </RuntimeUpgradeTargetContext.Provider>
    </TestIntlProvider>,
  );
  assert.ok(screen.queryByTestId("runtime-form-v2-model-computer-version-notice") === null);
  cleanup();

  // 3. Built-in edit mode: missing server-listed MiniMax-M4 shows blocked picker line; OpenRouter / unprefixed supported model do NOT.
  useMachineStore.setState({ machines: [{ ...machine, computerVersion: "1.52.0", daemonVersion: "1.52.0" }] } as never);
  const builtInSources: RuntimeFormV2Sources = {
    model: {
      sourceId: "model",
      kind: "select",
      pointer: "/model",
      status: "live",
      options: [{ value: "minimax/MiniMax-M2.5", label: "MiniMax M2.5" }],
      defaultValue: "minimax/MiniMax-M2.5",
    } as RuntimeFormV2Sources[string],
  };
  const builtInTarget = { serverId: "s1", machineId: "m1", runtimeId: "builtin", computerVersion: "1.52.0", canManage: true };

  render(
    <TestIntlProvider locale="en">
      <RuntimeUpgradeTargetContext.Provider value={builtInTarget}>
        <RuntimeFormV2FieldControl
          runtimeId="builtin"
          field={MODEL_FIELD}
          sources={builtInSources}
          values={{ providerId: "minimax", model: "minimax/MiniMax-M4" }}
          onChange={() => {}}
          error={undefined}
          editing
          retryingSourceIds={[]}
        />
      </RuntimeUpgradeTargetContext.Provider>
    </TestIntlProvider>,
  );
  const builtInUpgrade = await waitFor(() => screen.getByTestId("runtime-form-v2-model-computer-upgrade"));
  assert.equal(builtInUpgrade.textContent, "Upgrade computer");
  assert.ok(
    screen.getByTestId("runtime-form-v2-model-computer-version-notice").textContent?.includes(
      "minimax/MiniMax-M4 needs a newer Raft Computer; Mac mini has v1.52.0. The agent won't start on it until it's upgraded.",
    ),
  );
  cleanup();

  for (const vals of [
    { providerId: "openrouter", model: "minimax/MiniMax-M4" },
    { providerId: "minimax", model: "MiniMax-M2.5" },
  ]) {
    render(
      <TestIntlProvider locale="en">
        <RuntimeUpgradeTargetContext.Provider value={builtInTarget}>
          <RuntimeFormV2FieldControl
            runtimeId="builtin"
            field={MODEL_FIELD}
            sources={builtInSources}
            values={vals}
            onChange={() => {}}
            error={undefined}
            editing
            retryingSourceIds={[]}
          />
        </RuntimeUpgradeTargetContext.Provider>
      </TestIntlProvider>,
    );
    assert.ok(screen.queryByTestId("runtime-form-v2-model-computer-version-notice") === null, JSON.stringify(vals));
    cleanup();
  }
  useMachineStore.setState({ machines: [], latestComputerVersion: null } as never);
});

// Live OAR suggested versions (docs/contracts/suggested-runtime-versions.md):
// the machine list's `suggestedRuntimeVersions` when served, the bundled
// manifest (codex 0.177.3, claude 2.1.321 in OAR 0.149.0) otherwise.
const SERVED = {
  schemaVersion: 1,
  updatedAt: "2026-12-10",
  runtimes: { codex: { version: "0.180.0", reason: "Supports GPT-6.4" } },
};

test("Layer 2 uses the served suggested versions when present and the bundled manifest otherwise", () => {
  const hint = (served: unknown, runtimeId: string, installedVersion: string) => {
    setServedSuggestedVersions(served);
    return resolveModelUpgradeHint({
      runtimeId,
      installedVersion,
      sourceStatus: null,
      unavailableOptions: undefined,
      servedSuggestedVersions: useServedSuggestedVersions.getState().manifest,
    });
  };
  // Bundled: 0.177.3 is at the floor, no hint.
  assert.equal(hint(null, "codex", "0.177.3"), null);
  // Served: the floor moved to 0.180.0.
  assert.deepEqual(hint(SERVED, "codex", "0.177.3"), {
    kind: "suggested_version",
    tone: "muted",
    installedVersion: "0.177.3",
    suggestedMinVersion: "0.180.0",
  });
  // A runtime the served copy doesn't list keeps the bundled floor.
  assert.deepEqual(hint(SERVED, "claude", "2.1.200"), {
    kind: "suggested_version",
    tone: "muted",
    installedVersion: "2.1.200",
    suggestedMinVersion: "2.1.321",
  });
  // A served entry below this build's bundled floor (web shipped a newer OAR
  // than its server) is ignored: the higher bundled floor and its reason win.
  const lower = { schemaVersion: 1, updatedAt: "2026-12-10", runtimes: { codex: { version: "0.150.0", reason: "Old" } } };
  assert.deepEqual(hint(lower, "codex", "0.160.0"), {
    kind: "suggested_version",
    tone: "muted",
    installedVersion: "0.160.0",
    suggestedMinVersion: "0.177.3",
  });
  assert.equal(
    checkSuggestedVersionWithServed("codex", "0.160.0", useServedSuggestedVersions.getState().manifest)?.reason,
    checkSuggestedVersion("codex", "0.160.0")?.reason,
  );
  assert.equal(checkSuggestedVersionWithServed("codex", "0.168.0", parseSuggestedVersions(SERVED))?.reason, "Supports GPT-6.4");
  // A malformed served value is dropped and the bundled copy used again.
  assert.equal(hint({ schemaVersion: 99, runtimes: {} }, "codex", "0.177.3"), null);
  assert.equal(useServedSuggestedVersions.getState().manifest, null);
  assert.equal(hint("not a manifest", "codex", "0.177.3"), null);
});

test("Layer 2 renders from the served copy, and Upgrade still asks the Computer for no particular version", async () => {
  useServedSuggestedVersions.setState({ manifest: null });
  setServedSuggestedVersions(SERVED);
  const { client, posts, bodies } = fakeClient(OFFERED, async () => ({ result: { kind: "upgraded", from: "0.166.0", to: "0.181.0" } }));
  renderModelField({
    runtimeId: "codex",
    sources: liveSources(),
    target: { serverId: "s1", machineId: "m1", runtimeId: "codex", runtimeVersion: "0.166.0", canManage: true, client },
  });

  const action = await screen.findByTestId("runtime-upgrade-action");
  assert.equal(screen.getByTestId("runtime-form-v2-model-status").getAttribute("data-upgrade-hint"), "suggested_version");
  fireEvent.click(action);
  await waitFor(() => assert.equal(posts.length, 1));
  assert.deepEqual(posts, ["/servers/s1/machines/m1/runtimes/codex/upgrade"]);
  // The served version (0.180.0) is never part of the upgrade request.
  assert.doesNotMatch(JSON.stringify(bodies), /0\.180\.0|Supports GPT/u);
});

test("loadMachines keeps the machine list's suggestedRuntimeVersions, and forgets it when a response has none", async () => {
  const responses: unknown[] = [
    { machines: [], latestDaemonVersion: null, latestComputerVersion: null, latestComputerReleaseNotes: null, suggestedRuntimeVersions: SERVED },
    { machines: [], latestDaemonVersion: null, latestComputerVersion: null, latestComputerReleaseNotes: null },
  ];
  const urls: string[] = [];
  const get = vi.spyOn(api, "get").mockImplementation(async (url: string) => {
    urls.push(url);
    return { data: responses.shift() } as never;
  });
  try {
    useServerStore.setState({ current: { id: "server-svv" }, serverEpoch: 901 } as never);
    await useMachineStore.getState().loadMachines();
    assert.deepEqual(urls, ["/servers/server-svv/machines"]);
    assert.equal(useServedSuggestedVersions.getState().manifest?.runtimes.codex?.version, "0.180.0");

    useServerStore.setState({ serverEpoch: 902 } as never);
    await useMachineStore.getState().loadMachines();
    assert.equal(urls.length, 2);
    assert.equal(useServedSuggestedVersions.getState().manifest, null);
  } finally {
    get.mockRestore();
  }
});
