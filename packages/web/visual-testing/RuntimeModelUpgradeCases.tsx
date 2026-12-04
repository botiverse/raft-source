import type { RuntimeFormV2Field, RuntimeFormV2Sources } from "@botiverse/raft-runtime-form";
import type { RuntimeUpgradeResult } from "@botiverse/raft-shared";
import { useEffect, useRef } from "react";
import { RuntimeFormV2FieldControl } from "../src/components/agent/RuntimeFormV2FieldControl";
import { RuntimeUpgradeTargetContext } from "../src/features/computer/runtimeUpgradeTarget";
import type { RuntimeUpgradeTarget } from "../src/features/computer/runtimeUpgradeTarget";
import { RuntimeAuthClient } from "../src/utils/runtimeAuthClient";
import type { RuntimeAuthView } from "../src/utils/runtimeAuthClient";

// #oar-raft:#72: visual preview of all Create/Edit Agent model-field CLI
// upgrade hints (v5 unified single-line UX, Layer 1 disabled models, Layer 2
// OAR suggested-versions, running spinner, failure with/without reason, and
// non-owner guidance).

export const RUNTIME_MODEL_UPGRADE_CASE_ID = "components.agent.runtime-model-upgrade.states";

const MODEL_FIELD = {
  key: "model",
  kind: "select",
  required: true,
  advanced: false,
  label: "Model",
  hint: "Models available on this Computer.",
  optionSourceId: "model",
  allowCustom: true,
  visibleWhen: [],
} as RuntimeFormV2Field;

const OFFERED_VIEW: RuntimeAuthView = {
  status: {
    collectedAt: "2026-11-26T10:00:00.000Z",
    runtimes: { claude: { kind: "logged_in" }, codex: { kind: "logged_in" } },
  },
  availability: "ok",
  runtimes: ["claude", "codex"],
  logoutRuntimes: ["claude", "codex"],
  canAct: true,
  runtimeUpgrade: true,
  upgradableRuntimes: ["claude", "codex"],
};

const SOCKET = { current: () => null, onReplaced: () => () => {} };

function makeClient(
  onUpgrade: () => Promise<{ result: RuntimeUpgradeResult }>,
): RuntimeAuthClient {
  return new RuntimeAuthClient(
    {
      get: async <T,>() => OFFERED_VIEW as T,
      post: async <T,>() => (await onUpgrade()) as T,
    },
    SOCKET,
  );
}

const IDLE_CLIENT = makeClient(async () => ({ result: { kind: "upgraded", from: "2.1.283", to: "2.1.321" } }));
const RUNNING_CLIENT = makeClient(() => new Promise(() => undefined));
const OFFLINE_CLIENT = makeClient(async () => {
  throw Object.assign(new Error("409"), { response: { status: 409, data: { code: "computer_offline" } } });
});
const FAILED_CLIENT = makeClient(async () => {
  throw new Error("Network Error");
});

const OUTDATED_SOURCES: RuntimeFormV2Sources = {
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
};

const LAYER1_SOURCES: RuntimeFormV2Sources = {
  model: {
    sourceId: "model",
    kind: "select",
    pointer: "/model",
    options: [
      { value: "claude-sonnet-4-5", label: "Claude Sonnet 4.5" },
      { value: "claude-opus-4-1", label: "Claude Opus 4.1" },
    ],
    unavailableOptions: [
      { value: "claude-fable-5-2", label: "Claude Fable 5.2", reason: "Update Claude Code to use this model" },
      { value: "claude-fable-5-2-fast", label: "Claude Fable 5.2 Fast", reason: "Requires Claude Code 2.1.321+" },
    ],
    defaultValue: "claude-sonnet-4-5",
  } as RuntimeFormV2Sources[string],
};

const LAYER2_SOURCES: RuntimeFormV2Sources = {
  model: {
    sourceId: "model",
    kind: "select",
    pointer: "/model",
    options: [
      { value: "gpt-6.1-sol", label: "GPT 6.1 Sol" },
      { value: "gpt-6.1-astra", label: "GPT 6.1 Astra" },
    ],
    defaultValue: "gpt-6.1-sol",
  } as RuntimeFormV2Sources[string],
};

const CLAUDE_VALUES = { model: "claude-sonnet-4-5" };
const CODEX_VALUES = { model: "gpt-6.1-sol" };
const EMPTY_RETRYING: readonly string[] = [];

const TARGET_OUTDATED: RuntimeUpgradeTarget = {
  serverId: "s1",
  machineId: "m-outdated",
  runtimeId: "claude",
  runtimeVersion: "1.0.0",
  canManage: true,
  client: IDLE_CLIENT,
};

const TARGET_LAYER1: RuntimeUpgradeTarget = {
  serverId: "s1",
  machineId: "m-layer1",
  runtimeId: "claude",
  runtimeVersion: "2.1.283",
  canManage: true,
  client: IDLE_CLIENT,
};

const TARGET_LAYER2: RuntimeUpgradeTarget = {
  serverId: "s1",
  machineId: "m-layer2",
  runtimeId: "codex",
  runtimeVersion: "0.150.0",
  canManage: true,
  client: IDLE_CLIENT,
};

const TARGET_RUNNING: RuntimeUpgradeTarget = {
  serverId: "s1",
  machineId: "m-running",
  runtimeId: "codex",
  runtimeVersion: "0.150.0",
  canManage: true,
  client: RUNNING_CLIENT,
};

const TARGET_FAILED_REASON: RuntimeUpgradeTarget = {
  serverId: "s1",
  machineId: "m-failed-offline",
  runtimeId: "codex",
  runtimeVersion: "0.150.0",
  canManage: true,
  client: OFFLINE_CLIENT,
};

const TARGET_FAILED_GENERIC: RuntimeUpgradeTarget = {
  serverId: "s1",
  machineId: "m-failed-generic",
  runtimeId: "codex",
  runtimeVersion: "0.150.0",
  canManage: true,
  client: FAILED_CLIENT,
};

const TARGET_NO_PERM: RuntimeUpgradeTarget = {
  serverId: "s1",
  machineId: "m-noperm",
  runtimeId: "codex",
  runtimeVersion: "0.150.0",
  canManage: false,
  client: IDLE_CLIENT,
};

const noopChange = () => undefined;
const noopRetry = () => undefined;

function AutoTriggerCard({
  id,
  title,
  runtimeId,
  sources,
  values,
  target,
  autoClickSelector,
}: {
  id: string;
  title: string;
  runtimeId: string;
  sources: RuntimeFormV2Sources;
  values: Record<string, string>;
  target: RuntimeUpgradeTarget;
  autoClickSelector?: string;
}) {
  const hostRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (!autoClickSelector) return;
    const host = hostRef.current;
    if (!host) return;
    let clicked = false;
    const tryClick = () => {
      if (clicked) return true;
      const el = host.querySelector<HTMLElement>(autoClickSelector);
      if (!el) return false;
      clicked = true;
      el.click();
      return true;
    };
    if (tryClick()) return;
    const observer = new MutationObserver(() => {
      if (tryClick()) observer.disconnect();
    });
    observer.observe(host, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, [autoClickSelector]);

  return (
    <section
      ref={hostRef}
      data-upgrade-fixture={id}
      className="rounded-container border border-line-hairline bg-layer-card p-4"
    >
      <div className="mb-3 text-caption font-semibold text-foreground">{title}</div>
      <RuntimeUpgradeTargetContext.Provider value={target}>
        <RuntimeFormV2FieldControl
          runtimeId={runtimeId}
          field={MODEL_FIELD}
          sources={sources}
          values={values}
          onChange={noopChange}
          error={undefined}
          editing={false}
          onRetrySource={noopRetry}
          retryingSourceIds={EMPTY_RETRYING}
        />
      </RuntimeUpgradeTargetContext.Provider>
    </section>
  );
}

export function RuntimeModelUpgradeCase() {
  const params = typeof window !== "undefined" ? new URLSearchParams(window.location.search) : null;
  const narrow = params?.get("narrow") === "1";
  const openDropdown = params?.get("open") === "1";
  if (openDropdown) {
    return (
      <main className="min-h-screen bg-layer-canvas p-4 font-sans text-foreground">
        <div
          data-visual-case={RUNTIME_MODEL_UPGRADE_CASE_ID}
          className="mx-auto flex w-[560px] flex-col gap-4"
        >
          <AutoTriggerCard
            id="state1-unavailable"
            title="State 1 — Open dropdown (disabled models with reason + bottom Refresh list)"
            runtimeId="claude"
            sources={LAYER1_SOURCES}
            values={CLAUDE_VALUES}
            target={TARGET_LAYER1}
            autoClickSelector='[data-testid="runtime-form-v2-model"]'
          />
        </div>
      </main>
    );
  }
  return (
    <main className="min-h-screen bg-layer-canvas p-4 font-sans text-foreground">
      <div
        data-visual-case={RUNTIME_MODEL_UPGRADE_CASE_ID}
        className={narrow ? "mx-auto flex w-[358px] flex-col gap-4" : "mx-auto flex w-[560px] flex-col gap-4"}
      >
        <AutoTriggerCard
          id="state2-outdated"
          title="1. State 2 — CLI too old to list models (danger tone)"
          runtimeId="claude"
          sources={OUTDATED_SOURCES}
          values={CLAUDE_VALUES}
          target={TARGET_OUTDATED}
        />
        <AutoTriggerCard
          id="state1-unavailable"
          title="2. State 1 — Layer 1 upgrade-gated disabled models (muted tone)"
          runtimeId="claude"
          sources={LAYER1_SOURCES}
          values={CLAUDE_VALUES}
          target={TARGET_LAYER1}
        />
        <AutoTriggerCard
          id="state3-suggested"
          title="3. State 3 — Layer 2 below OAR suggested-versions floor (muted tone)"
          runtimeId="codex"
          sources={LAYER2_SOURCES}
          values={CODEX_VALUES}
          target={TARGET_LAYER2}
        />
        <AutoTriggerCard
          id="state-running"
          title="4. Upgrading in place (inline spinner)"
          runtimeId="codex"
          sources={LAYER2_SOURCES}
          values={CODEX_VALUES}
          target={TARGET_RUNNING}
          autoClickSelector='[data-testid="runtime-upgrade-action"]'
        />
        <AutoTriggerCard
          id="state-failed-reason"
          title="5. Failed with specific reason + inline Retry"
          runtimeId="codex"
          sources={LAYER2_SOURCES}
          values={CODEX_VALUES}
          target={TARGET_FAILED_REASON}
          autoClickSelector='[data-testid="runtime-upgrade-action"]'
        />
        <AutoTriggerCard
          id="state-failed-generic"
          title="6. Failed (generic) + inline Retry"
          runtimeId="codex"
          sources={LAYER2_SOURCES}
          values={CODEX_VALUES}
          target={TARGET_FAILED_GENERIC}
          autoClickSelector='[data-testid="runtime-upgrade-action"]'
        />
        <AutoTriggerCard
          id="state-no-permission"
          title="7. Non-owner viewer (no Upgrade action, owner guidance)"
          runtimeId="codex"
          sources={LAYER2_SOURCES}
          values={CODEX_VALUES}
          target={TARGET_NO_PERM}
        />
      </div>
    </main>
  );
}
