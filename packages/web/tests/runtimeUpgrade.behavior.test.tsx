// DOM nodes never go to node:assert as values (tests/assertionNullCompareGuard.test.ts).
// Upgrade on the web (docs/contracts/runtime-auth.md §6d). Offered only where the server's runtime-auth read says so
// for that runtime (`runtimeUpgrade` and the Computer's `upgradableRuntimes`: a viewer who may
// act, a Computer that runs that runtime's updater):
// - the runtime's card on the Computer page, where the Computer's update check found a newer version (or it reported
//   no check: an older Computer or server); "1.5.11 · Latest" or "Couldn't check for updates" and no Upgrade otherwise;
// - the agent form's model-source line for a CLI too old to list the options (`runtime_outdated`), in place of
//   "Update it there.";
// - the runtime picker's notice for `version_unsupported` (live once OAR reports it).
// A press runs it once, says "Upgrading…" meanwhile, then one plain sentence per outcome.
import assert from "node:assert/strict";
import "./helpers/domSetup";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { IntlProvider } from "react-intl";
import type { RuntimeAuthStatus, RuntimeUpdateCheck, RuntimeUpgradeResult } from "@botiverse/raft-shared";

import { mergedMessages } from "../src/i18n/messages";
import { TestIntlProvider } from "./helpers/intl";
import MachineRuntimeChips from "../src/components/machine/MachineRuntimeChips";
import { MuseTrainingNotice } from "../src/components/machine/MuseTrainingNotice";
import { museTrainingNoticeMessageId } from "../src/components/machine/museTrainingNoticeCopy";
import RuntimeSignInNotice from "../src/components/machine/RuntimeSignInNotice";
import { RuntimeUsageSurface } from "../src/components/machine/RuntimeUsageSurface";
import type { SurfaceAuth } from "../src/components/machine/RuntimeUsageSurface";
import { RuntimeFormV2SourceStatusLine } from "../src/components/agent/RuntimeFormV2SourceStatusLine";
import { RuntimeUpgradeTargetContext } from "../src/features/computer/runtimeUpgradeTarget";
import { runtimeUpgradeCopy } from "../src/features/computer/runtimeUpgradeOutcomeCopy";
import type { RuntimeUpgradeState } from "../src/features/computer/runtimeUpgradeOutcomeCopy";
import { RuntimeAuthClient, runtimeUpdateOf, runtimeUpgradeOffered } from "../src/utils/runtimeAuthClient";
import type { RuntimeAuthView } from "../src/utils/runtimeAuthClient";

afterEach(() => cleanup());

const SIGNED_IN: RuntimeAuthView = {
  status: { collectedAt: "2026-11-16T10:00:00.000Z", runtimes: { claude: { kind: "logged_in" } } },
  availability: "ok",
  runtimes: ["claude", "codex"],
  logoutRuntimes: ["claude", "codex"],
  canAct: true,
};
const OFFERED: RuntimeAuthView = { ...SIGNED_IN, runtimeUpgrade: true, upgradableRuntimes: ["claude"] };

function fakeClient(view: RuntimeAuthView, upgrade: () => Promise<{ result: RuntimeUpgradeResult }>) {
  const posts: string[] = [];
  const http = {
    get: async <T,>() => view as T,
    post: async <T,>(url: string) => {
      posts.push(url);
      return (await upgrade()) as T;
    },
  };
  const socket = { current: () => null, onReplaced: () => () => {} };
  return { posts, client: new RuntimeAuthClient(http, socket) };
}

test("offered only with the server's say-so, to a viewer who may act, for a runtime the Computer can upgrade", () => {
  assert.equal(runtimeUpgradeOffered(OFFERED, "claude"), true);
  assert.equal(runtimeUpgradeOffered(OFFERED, "codex"), false, "the Computer did not report codex upgradable");
  assert.equal(runtimeUpgradeOffered(SIGNED_IN, "claude"), false, "not offered by the server (an older Computer or server)");
  assert.equal(runtimeUpgradeOffered({ ...OFFERED, canAct: false }, "claude"), false);
  assert.equal(runtimeUpgradeOffered(null, "claude"), false);
});

function card(upgrade: SurfaceAuth["upgrade"], options: { update?: RuntimeUpdateCheck | null; status?: RuntimeAuthStatus; runtimeVersion?: string } = {}) {
  const auth: SurfaceAuth = {
    runtime: "claude",
    status: options.status ?? { kind: "logged_in" },
    view: OFFERED,
    onSignIn: () => {},
    onSignOut: () => {},
    onConnectProvider: () => {},
    onSignOutProvider: () => {},
    upgrade,
    update: options.update ?? null,
  };
  render(
    <TestIntlProvider>
      <RuntimeUsageSurface
        runtimeId="claude"
        runtimeVersion={options.runtimeVersion}
        provider={null}
        result={null}
        loading={false}
        loadError={false}
        check={{ state: "idle", due: true, answerFlash: 0, onCheck: () => {}, onRetryRead: () => {} }}
        auth={auth}
        runtimeName="Claude Code"
        limitReset={null}
        note={null}
      />
    </TestIntlProvider>,
  );
}

const CHECKED_AT = "2026-11-18T10:00:00.000Z";

test("the card offers Upgrade only where the Computer's update check found a newer version", () => {
  card({ state: { kind: "idle" }, onUpgrade: () => {} }, { runtimeVersion: "1.5.10", update: { kind: "ok", installed: "1.5.10", latest: "1.5.11", updateAvailable: true, checkedAt: CHECKED_AT } });
  assert.equal(screen.getByTestId("runtime-update-check").textContent, "1.5.10 → 1.5.11 available");
  assert.ok(screen.queryByTestId("runtime-upgrade-action") !== null);
  cleanup();

  card({ state: { kind: "idle" }, onUpgrade: () => {} }, { runtimeVersion: "1.5.11", update: { kind: "ok", installed: "1.5.11", latest: "1.5.11", updateAvailable: false, checkedAt: CHECKED_AT } });
  assert.equal(screen.getByTestId("runtime-update-check").textContent, "1.5.11 · Latest");
  assert.ok(screen.queryByTestId("runtime-upgrade-action") === null, "nothing newer: no button to press just to ask");
  cleanup();

  card({ state: { kind: "idle" }, onUpgrade: () => {} }, { runtimeVersion: "1.5.10", update: { kind: "unavailable", reason: "lookup_failed", checkedAt: CHECKED_AT } });
  assert.equal(screen.getByTestId("runtime-update-check").textContent, "1.5.10 · Couldn't check for updates");
  assert.ok(screen.queryByTestId("runtime-upgrade-action") === null);
  cleanup();

  // An older Computer or server reports no check: the bare version and Upgrade, as before.
  card({ state: { kind: "idle" }, onUpgrade: () => {} }, { runtimeVersion: "1.5.10" });
  assert.ok(screen.queryByTestId("runtime-update-check") === null);
  assert.equal(screen.getByTestId("runtime-version-claude").textContent, "1.5.10");
  assert.ok(screen.queryByTestId("runtime-upgrade-action") !== null);
  cleanup();

  // A CLI too old to sign in keeps Upgrade whatever the check said; an Upgrade's outcome stays once the check says latest.
  card({ state: { kind: "idle" }, onUpgrade: () => {} }, { status: { kind: "unavailable", reason: "version_unsupported" }, update: { kind: "unavailable", reason: "package_manager", checkedAt: CHECKED_AT } });
  assert.ok(screen.queryByTestId("runtime-upgrade-action") !== null);
  cleanup();
  card({ state: { kind: "done", result: { kind: "upgraded", from: "1.5.10", to: "1.5.11" } }, onUpgrade: () => {} }, { update: { kind: "ok", installed: "1.5.11", latest: "1.5.11", updateAvailable: false, checkedAt: CHECKED_AT } });
  assert.ok(screen.queryByTestId("runtime-upgrade-action") === null);
  assert.equal(screen.getByTestId("runtime-upgrade-outcome").textContent, "Upgraded Claude Code from 1.5.10 to 1.5.11.");
});

test("the update check is read only for a runtime Upgrade is offered for, and only while it is under a day old", () => {
  const now = Date.parse(CHECKED_AT) + 60_000;
  const update: RuntimeUpdateCheck = { kind: "ok", installed: "2.0.5", latest: "2.0.5", updateAvailable: false, checkedAt: CHECKED_AT };
  const view: RuntimeAuthView = { ...OFFERED, runtimeUpdates: { claude: update, codex: update } };
  assert.deepEqual(runtimeUpdateOf(view, "claude", now), update);
  assert.equal(runtimeUpdateOf(view, "codex", now), null, "codex is not offered");
  assert.equal(runtimeUpdateOf(OFFERED, "claude", now), null, "no check reported");
  assert.equal(runtimeUpdateOf({ ...view, canAct: false }, "claude", now), null);
  const dayMs = 24 * 60 * 60_000;
  assert.deepEqual(runtimeUpdateOf(view, "claude", Date.parse(CHECKED_AT) + dayMs), update);
  assert.equal(runtimeUpdateOf(view, "claude", Date.parse(CHECKED_AT) + dayMs + 1), null, "a stale \"Latest\" counts as no answer: Upgrade as before");
});

test("updates managed outside Raft are said so, not as a failed check, and offer no Upgrade", () => {
  for (const reason of ["package_manager", "updates_disabled", "unmanaged_installation", "unsupported_installation"] as const) {
    card({ state: { kind: "idle" }, onUpgrade: () => {} }, { runtimeVersion: "2.0.5", update: { kind: "unavailable", reason, checkedAt: CHECKED_AT } });
    assert.equal(screen.getByTestId("runtime-update-check").textContent, "2.0.5 · Updates are managed outside Raft", reason);
    assert.ok(screen.queryByTestId("runtime-upgrade-action") === null, reason);
    cleanup();
  }
  card({ state: { kind: "idle" }, onUpgrade: () => {} }, { update: { kind: "unavailable", reason: "version_unreadable", checkedAt: CHECKED_AT } });
  assert.equal(screen.getByTestId("runtime-update-check").textContent, "Couldn't check for updates");
  cleanup();

  // OAR 0.149 read the release source of a copy managed elsewhere: a newer one is named, with how to get it, still without Upgrade.
  card({ state: { kind: "idle" }, onUpgrade: () => {} }, { runtimeVersion: "2.0.5", update: { kind: "unavailable", reason: "package_manager", installed: "2.0.5", latest: "2.0.7", checkedAt: CHECKED_AT } });
  assert.equal(screen.getByTestId("runtime-update-check").textContent, "2.0.5 → 2.0.7 available · Update it the way you installed it");
  assert.ok(screen.queryByTestId("runtime-upgrade-action") === null);
  cleanup();
  // Never an update for a latest that is not newer.
  card({ state: { kind: "idle" }, onUpgrade: () => {} }, { runtimeVersion: "2.0.7", update: { kind: "unavailable", reason: "package_manager", installed: "2.0.7", latest: "2.0.5", checkedAt: CHECKED_AT } });
  assert.equal(screen.getByTestId("runtime-update-check").textContent, "2.0.7 · Updates are managed outside Raft");
});

test("with no update check reported (an older Computer), the card offers Upgrade for an upgradable runtime that is signed in, and says what happened", () => {
  let pressed = 0;
  card({ state: { kind: "idle" }, onUpgrade: () => { pressed += 1; } });
  fireEvent.click(screen.getByTestId("runtime-upgrade-action"));
  assert.equal(pressed, 1);
  cleanup();

  card({ state: { kind: "done", result: { kind: "current", version: "2.0.5" } }, onUpgrade: () => {} });
  assert.equal(screen.getByTestId("runtime-upgrade-outcome").textContent, "Claude Code 2.0.5 is already the latest version.");
  cleanup();

  card({ state: { kind: "done", result: { kind: "failed", exitCode: null, reason: "timed_out" } }, onUpgrade: () => {} });
  assert.equal(screen.getByTestId("runtime-upgrade-outcome").textContent, "Claude Code's updater took too long and was stopped. Try again, or update it on the Computer.");
  cleanup();

  card({ state: { kind: "done", result: { kind: "failed", exitCode: 1, reason: "permission_denied" } }, onUpgrade: () => {} });
  assert.equal(screen.getByTestId("runtime-upgrade-outcome").textContent, "The Computer's account can't write where Claude Code is installed. Update it on the Computer (it may need admin rights).");
  cleanup();

  card(null);
  assert.ok(screen.queryByTestId("runtime-upgrade-action") === null, "no Upgrade where it is not offered");
});

const OUTDATED = { status: "unavailable" as const, reason: "runtime_outdated", retryable: true };

function sourceLine(client: RuntimeAuthClient, onRetrySource?: (sourceId: string) => void) {
  render(
    <TestIntlProvider>
      <RuntimeUpgradeTargetContext.Provider value={{ serverId: "s1", machineId: "m1", runtimeId: "claude", client }}>
        <RuntimeFormV2SourceStatusLine status={OUTDATED} sourceId="models" testId="model" retrying={false} onRetrySource={onRetrySource} />
      </RuntimeUpgradeTargetContext.Provider>
    </TestIntlProvider>,
  );
}

test("the agent form's runtime_outdated line keeps \"Update it there.\" where Upgrade is not offered", async () => {
  const { client, posts } = fakeClient({ ...OFFERED, upgradableRuntimes: [] }, async () => assert.fail("never upgrades on its own"));
  sourceLine(client);
  await act(async () => {});
  assert.match(screen.getByTestId("model-status").textContent ?? "", /too old to list the options\. Update it there\./);
  assert.ok(screen.queryByTestId("runtime-upgrade-action") === null);
  assert.deepEqual(posts, []);
});

test("the agent form's runtime_outdated line offers inline Upgrade, runs it once while busy, and refreshes the model list on success", async () => {
  let finish!: (answer: { result: RuntimeUpgradeResult }) => void;
  const { client, posts } = fakeClient(OFFERED, () => new Promise((resolve) => { finish = resolve; }));
  const retried: string[] = [];
  sourceLine(client, (sourceId) => retried.push(sourceId));
  const button = await screen.findByTestId("runtime-upgrade-action");
  const line = screen.getByTestId("model-status").textContent ?? "";
  assert.match(line, /Claude Code on this Computer is too old to list models\./);
  assert.doesNotMatch(line, /Update it there/, "the inline Upgrade replaces the guidance");
  assert.ok(screen.queryByTestId("model-retry") === null, "single inline action in v5 unified message line");

  fireEvent.click(button);
  assert.equal((await screen.findByTestId("runtime-upgrade-running")).textContent, "Upgrading…");
  assert.ok(screen.queryByTestId("runtime-upgrade-action") === null, "running spinner replaces the action so it cannot be clicked twice");
  assert.deepEqual(posts, ["/servers/s1/machines/m1/runtimes/claude/upgrade"]);

  await act(async () => finish({ result: { kind: "upgraded", from: "2.0.1", to: "2.0.5" } }));
  assert.deepEqual(retried, ["models"], "succeeding triggers one automatic list refresh");
  assert.equal((await screen.findByTestId("runtime-upgrade-outcome")).textContent, "Upgraded Claude Code from 2.0.1 to 2.0.5.");
});

test("a request that fails without the server's answer says upgrade didn't finish with Retry, never that it may still finish", async () => {
  const { client } = fakeClient(OFFERED, async () => { throw new Error("Network Error"); });
  sourceLine(client);
  fireEvent.click(await screen.findByTestId("runtime-upgrade-action"));
  const outcome = await screen.findByTestId("runtime-upgrade-outcome");
  assert.match(outcome.textContent ?? "", /Upgrade didn't finish\.\s*Retry/);
  assert.doesNotMatch(outcome.textContent ?? "", /may still finish/);
});

test("a Computer too old for Upgrade appends the specific reason and omits Retry", async () => {
  const refused = Object.assign(new Error("409"), { response: { status: 409, data: { code: "computer_upgrade_required" } } });
  const { client } = fakeClient(OFFERED, async () => { throw refused; });
  sourceLine(client);
  fireEvent.click(await screen.findByTestId("runtime-upgrade-action"));
  assert.equal(
    (await screen.findByTestId("runtime-upgrade-outcome")).textContent,
    "Upgrade didn't finish: this Computer is too old; update the Computer first.",
  );
  assert.ok(screen.queryByTestId("runtime-upgrade-action") === null, "updating the Computer cannot be fixed by retrying inline");
});

test("the picker's too-old notice offers Upgrade for an upgradable runtime in place of its guidance", async () => {
  const tooOld: RuntimeAuthView = { ...OFFERED, status: { collectedAt: "2026-11-16T10:00:00.000Z", runtimes: { claude: { kind: "unavailable", reason: "version_unsupported" } } } };
  const { client } = fakeClient(tooOld, async () => ({ result: { kind: "current", version: "2.0.5" } }));
  render(
    <TestIntlProvider>
      <RuntimeSignInNotice serverId="s1" machineId="m1" machineName="studio" runtimeId="claude" enabled client={client} />
    </TestIntlProvider>,
  );
  await screen.findByTestId("runtime-upgrade-action");
  const notice = screen.getByTestId("runtime-picker-cli-unavailable").textContent ?? "";
  assert.match(notice, /Claude Code on studio is too old to sign in from here\./);
  assert.doesNotMatch(notice, /Rescan runtimes/);
});

test("one plain sentence per outcome", () => {
  const cases: Array<[RuntimeUpgradeState, string, "success" | "warning"]> = [
    [{ kind: "done", result: { kind: "upgraded", from: "1.0.0", to: "1.1.0" } }, "machine.runtimeUpgrade.upgradedFromTo", "success"],
    [{ kind: "done", result: { kind: "upgraded" } }, "machine.runtimeUpgrade.upgraded", "success"],
    [{ kind: "done", result: { kind: "current", version: "1.1.0" } }, "machine.runtimeUpgrade.currentVersion", "success"],
    [{ kind: "done", result: { kind: "unchanged", version: "1.0.0" } }, "machine.runtimeUpgrade.unchanged", "warning"],
    [{ kind: "done", result: { kind: "failed", exitCode: 1 } }, "machine.runtimeUpgrade.failed", "warning"],
    [{ kind: "done", result: { kind: "failed", exitCode: null, reason: "timed_out" } }, "machine.runtimeUpgrade.failed.timedOut", "warning"],
    [{ kind: "done", result: { kind: "failed", exitCode: 1, reason: "permission_denied" } }, "machine.runtimeUpgrade.failed.permissionDenied", "warning"],
    [{ kind: "done", result: { kind: "failed", exitCode: 1, reason: "unknown" } }, "machine.runtimeUpgrade.failed", "warning"],
    [{ kind: "done", result: { kind: "broken", exitCode: null } }, "machine.runtimeUpgrade.broken", "warning"],
    [{ kind: "done", result: { kind: "unsupported", reason: "unsupported_installation" } }, "machine.runtimeUpgrade.unsupportedInstallation", "warning"],
    [{ kind: "done", result: { kind: "unsupported", reason: "requires_terminal" } }, "machine.runtimeUpgrade.requiresTerminal", "warning"],
    [{ kind: "done", result: { kind: "not_installed" } }, "machine.runtimeAuth.error.notInstalled", "warning"],
    [{ kind: "done", result: { kind: "error", code: "in_progress" } }, "machine.runtimeUpgrade.inProgress", "warning"],
    [{ kind: "refused", reason: "computer_upgrade_required" }, "machine.runtimeUpgrade.computerTooOld", "warning"],
    [{ kind: "refused", reason: "computer_timeout" }, "machine.runtimeUpgrade.timeout", "warning"],
    [{ kind: "refused", reason: "failed" }, "machine.runtimeUpgrade.error", "warning"],
  ];
  for (const [state, id, tone] of cases) {
    const copy = runtimeUpgradeCopy(state);
    assert.equal(copy?.id, id);
    assert.equal(copy?.tone, tone, id);
  }
  assert.equal(runtimeUpgradeCopy({ kind: "running" }), null, "nothing is said while it runs");
});

test("a broken outcome tells the person to reinstall and stays visible on the card, form, and picker even after rescan drops upgradableRuntimes", async () => {
  // 1. Computer page card: orange reinstall guidance, no Upgrade link.
  card({ state: { kind: "done", result: { kind: "broken", exitCode: null } }, onUpgrade: () => {} });
  assert.equal(
    screen.getByTestId("runtime-upgrade-outcome").textContent,
    "Claude Code's updater failed and Claude Code can no longer run. Reinstall Claude Code on this Computer.",
  );
  assert.ok(screen.queryByTestId("runtime-upgrade-action") === null, "reinstall cannot be fixed by pressing Upgrade again");
  cleanup();

  // 2. Agent form: stays visible after client.invalidate() refreshes view with upgradableRuntimes: [].
  let currentView: RuntimeAuthView = OFFERED;
  const http = {
    get: async <T,>() => currentView as T,
    post: async <T,>() => {
      currentView = {
        ...OFFERED,
        upgradableRuntimes: [],
        status: { collectedAt: "2026-11-16T10:05:00.000Z", runtimes: { claude: { kind: "unavailable", reason: "not_installed" } } },
      };
      return { result: { kind: "broken", exitCode: null } } as T;
    },
  };
  const socket = { current: () => null, onReplaced: () => () => {} };
  const client = new RuntimeAuthClient(http, socket);
  sourceLine(client);
  fireEvent.click(await screen.findByTestId("runtime-upgrade-action"));
  const formOutcome = await screen.findByTestId("runtime-upgrade-outcome");
  assert.equal(
    formOutcome.textContent,
    "Upgrade didn't finish and Claude Code can no longer run; reinstall Claude Code on this Computer.",
  );
  assert.ok(screen.queryByTestId("runtime-upgrade-action") === null, "broken outcome is not retryable");
  cleanup();

  // 3. Runtime picker notice: upgrading a too-old CLI that breaks keeps the reinstall guidance + install command.
  let pickerView: RuntimeAuthView = {
    ...OFFERED,
    status: { collectedAt: "2026-11-16T10:00:00.000Z", runtimes: { claude: { kind: "unavailable", reason: "version_unsupported" } } },
  };
  const pickerClient = new RuntimeAuthClient({
    get: async <T,>() => pickerView as T,
    post: async <T,>() => {
      pickerView = {
        ...OFFERED,
        upgradableRuntimes: [],
        status: { collectedAt: "2026-11-16T10:05:00.000Z", runtimes: { claude: { kind: "unavailable", reason: "not_installed" } } },
      };
      return { result: { kind: "broken", exitCode: null } } as T;
    },
  }, socket);
  render(
    <TestIntlProvider>
      <RuntimeSignInNotice serverId="s1" machineId="m1" machineName="studio" runtimeId="claude" enabled client={pickerClient} />
    </TestIntlProvider>,
  );
  fireEvent.click(await screen.findByTestId("runtime-upgrade-action"));
  const pickerOutcome = await screen.findByTestId("runtime-upgrade-outcome");
  assert.equal(
    pickerOutcome.textContent,
    "Claude Code's updater failed and Claude Code can no longer run. Reinstall Claude Code on this Computer.",
  );
  assert.ok(screen.queryByTestId("runtime-picker-install-line") !== null, "install command is shown beside the reinstall guidance");
  assert.ok(screen.queryByTestId("runtime-upgrade-action") === null);
});

test("RuntimeSignInNotice suppresses Upgrade + too-old copy during the stale async rescan window and clears broken after reinstall", async () => {
  const socket = { current: () => null, onReplaced: () => () => {} };
  const bodies: unknown[] = [];
  let pickerView: RuntimeAuthView = {
    ...OFFERED,
    status: { collectedAt: "2026-11-16T10:00:00.000Z", runtimes: { claude: { kind: "unavailable", reason: "version_unsupported" } } },
  };
  const pickerClient = new RuntimeAuthClient({
    get: async <T,>() => pickerView as T,
    post: async <T,>(_url: string, body?: unknown) => {
      bodies.push(body);
      // Stale window: view has NOT updated from rescan yet, still reports version_unsupported + upgradable.
      return { result: { kind: "broken", exitCode: null } } as T;
    },
  }, socket);
  render(
    <TestIntlProvider>
      <RuntimeSignInNotice serverId="s1" machineId="m1" machineName="studio" runtimeId="claude" enabled client={pickerClient} />
    </TestIntlProvider>,
  );
  fireEvent.click(await screen.findByTestId("runtime-upgrade-action"));
  const outcome = await screen.findByTestId("runtime-upgrade-outcome");
  assert.equal((bodies[0] as { brokenOutcome?: boolean })?.brokenOutcome, true, "client opts into brokenOutcome");
  assert.equal((bodies[0] as { failedReason?: boolean })?.failedReason, true, "client opts into failed's reason");
  assert.match(outcome.textContent ?? "", /Reinstall Claude Code/);
  const bannerText = screen.getByTestId("runtime-picker-cli-unavailable").textContent ?? "";
  assert.doesNotMatch(bannerText, /too old to sign in from here/, "stale version_unsupported line must not appear beside broken");
  assert.ok(screen.queryByTestId("runtime-upgrade-action") === null, "Upgrade button must not remain clickable beside broken");
  assert.ok(screen.queryByTestId("runtime-picker-install-line") !== null);

  // User reinstalls Claude and rescans -> view recovers to logged_in -> broken warning clears.
  pickerView = {
    ...OFFERED,
    status: { collectedAt: "2026-11-16T10:10:00.000Z", runtimes: { claude: { kind: "logged_in" } } },
  };
  await act(async () => { pickerClient.invalidate("s1", "m1"); });
  assert.ok(screen.queryByTestId("runtime-picker-cli-unavailable") === null, "broken banner clears once runtime recovers");
});

test("when offered flips false after a retryable failure, the outcome stays visible without a clickable Retry or Upgrade button", async () => {
  // Card: error/internal normally allows retry, but not once offered is false.
  card({ state: { kind: "done", result: { kind: "error", code: "internal" } }, onUpgrade: () => {}, offered: false });
  assert.equal(screen.getByTestId("runtime-upgrade-outcome").textContent, "Couldn't upgrade Claude Code. Try again.");
  assert.ok(screen.queryByTestId("runtime-upgrade-action") === null, "Upgrade link hidden once offered is false");
  cleanup();

  // Form: failed (e.g. rolling-deploy downgraded broken -> failed) drops Retry once rescan removes runtime from upgradableRuntimes.
  let currentView: RuntimeAuthView = OFFERED;
  const client = new RuntimeAuthClient({
    get: async <T,>() => currentView as T,
    post: async <T,>() => {
      currentView = { ...OFFERED, upgradableRuntimes: [] };
      return { result: { kind: "failed", exitCode: null } } as T;
    },
  }, { current: () => null, onReplaced: () => () => {} });
  sourceLine(client);
  fireEvent.click(await screen.findByTestId("runtime-upgrade-action"));
  const outcome = await screen.findByTestId("runtime-upgrade-outcome");
  assert.equal(outcome.textContent, "Upgrade didn't finish.");
  assert.ok(screen.queryByTestId("runtime-upgrade-action") === null, "Retry hidden once offered flips false");
});

test("MachineRuntimeChips keeps showing the broken reinstall warning after rescan removes the broken runtime from machineRuntimeIds", async () => {
  const client = new RuntimeAuthClient({
    get: async <T,>() => OFFERED as T,
    post: async <T,>() => ({ result: { kind: "broken", exitCode: null } }) as T,
  }, { current: () => null, onReplaced: () => () => {} });
  await client.upgradeRuntime("s1", "m1", "claude");
  const { rerender } = render(
    <TestIntlProvider>
      <MachineRuntimeChips
        machineId="m1"
        machineRuntimeIds={["codex"]}
        serverId="s1"
        canViewRuntimeAccountUsage
        runtimeAuthClient={client}
      />
    </TestIntlProvider>,
  );
  assert.equal(
    screen.getByTestId("runtime-upgrade-outcome").textContent,
    "Claude Code's updater failed and Claude Code can no longer run. Reinstall Claude Code on this Computer.",
  );

  // Once Claude is reinstalled and returns in machineRuntimeIds, the chips-level warning clears.
  rerender(
    <TestIntlProvider>
      <MachineRuntimeChips
        machineId="m1"
        machineRuntimeIds={["claude", "codex"]}
        serverId="s1"
        canViewRuntimeAccountUsage
        runtimeAuthClient={client}
      />
    </TestIntlProvider>,
  );
  assert.ok(screen.queryByTestId("runtime-upgrade-outcome") === null);
});

test("MuseTrainingNotice (#oar-raft:#102) always renders Meta training copy and appends local-off only when trainingOptIn === false", async () => {
  assert.equal(museTrainingNoticeMessageId(undefined), "runtime.muse.trainingNotice");
  assert.equal(museTrainingNoticeMessageId(true), "runtime.muse.trainingNotice");
  assert.equal(museTrainingNoticeMessageId(false), "runtime.muse.trainingNoticeLocalOff");

  const { rerender } = render(
    <IntlProvider locale="en" messages={mergedMessages("en")}>
      <MuseTrainingNotice />
    </IntlProvider>,
  );
  const defaultText = screen.getByTestId("muse-training-notice").textContent ?? "";
  assert.match(defaultText, /Meta uses your code and context for training/i);
  assert.doesNotMatch(defaultText, /turned off locally/i);

  rerender(
    <IntlProvider locale="en" messages={mergedMessages("en")}>
      <MuseTrainingNotice trainingOptIn={false} />
    </IntlProvider>,
  );
  const localOffText = screen.getByTestId("muse-training-notice").textContent ?? "";
  assert.match(localOffText, /Meta uses your code and context for training/i);
  assert.match(localOffText, /turned off locally/i);

  rerender(
    <IntlProvider locale="zh-cn" messages={mergedMessages("zh-cn")}>
      <MuseTrainingNotice trainingOptIn={false} />
    </IntlProvider>,
  );
  const zhText = screen.getByTestId("muse-training-notice").textContent ?? "";
  assert.match(zhText, /Meta 训练/);
  assert.match(zhText, /本机已关闭/);
  cleanup();

  // Inside RuntimeSignInNotice: always shown for muse even when enabled=false or local trainingOptIn=false, never for other runtimes.
  const viewLocalOff: RuntimeAuthView = {
    status: {
      collectedAt: "2026-12-08T00:00:00Z",
      runtimes: {
        muse: { kind: "logged_in", account: { methodLabel: "accountLogin", trainingOptIn: false } },
      },
    },
    availability: "ok",
    runtimes: ["muse"],
    logoutRuntimes: ["muse"],
    canAct: true,
  };
  const museClient = new RuntimeAuthClient(
    { get: async <T,>() => viewLocalOff as T, post: async <T,>() => ({} as T) },
    { current: () => null, onReplaced: () => () => {} },
  );
  const picker = render(
    <TestIntlProvider>
      <RuntimeSignInNotice serverId="s1" machineId="m1" machineName="dev-box" runtimeId="muse" enabled={false} client={museClient} />
    </TestIntlProvider>,
  );
  assert.match(screen.getByTestId("muse-training-notice").textContent ?? "", /Meta uses your code and context for training/i);

  picker.rerender(
    <TestIntlProvider>
      <RuntimeSignInNotice serverId="s1" machineId="m1" machineName="dev-box" runtimeId="muse" enabled={true} client={museClient} />
    </TestIntlProvider>,
  );
  await waitFor(() => {
    const text = screen.getByTestId("muse-training-notice").textContent ?? "";
    assert.match(text, /Meta uses your code and context for training/i);
    assert.match(text, /turned off locally/i);
  });

  picker.rerender(
    <TestIntlProvider>
      <RuntimeSignInNotice serverId="s1" machineId="m1" machineName="dev-box" runtimeId="codex" enabled={false} client={museClient} />
    </TestIntlProvider>,
  );
  assert.ok(screen.queryByTestId("muse-training-notice") === null, "no Muse training notice for codex");
});
