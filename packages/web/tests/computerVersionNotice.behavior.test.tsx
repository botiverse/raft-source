import assert from "node:assert/strict";
import "./helpers/domSetup";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, test, vi } from "vitest";

import ComputerVersionNotice from "../src/components/machine/ComputerVersionNotice";
import { getComputerCommands } from "../src/utils/computerSetupCommand";
import { computerVersionTier, noticeComputerVersion } from "../src/utils/computerVersionTier";
import {
  __resetComputerVersionNoticeShownForTest,
  __setComputerVersionNoticeEmitterForTest,
} from "../src/utils/computerVersionNoticeTrace";
import { TestIntlProvider } from "./helpers/intl";

const clipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, "clipboard");

afterEach(() => {
  cleanup();
  if (clipboardDescriptor) Object.defineProperty(navigator, "clipboard", clipboardDescriptor);
  else Reflect.deleteProperty(navigator, "clipboard");
  __setComputerVersionNoticeEmitterForTest(null);
  __resetComputerVersionNoticeShownForTest();
  vi.restoreAllMocks();
});

// The server refuses a Computer below 1.0.53 at connect, so its owner finds it
// offline. The notice comes from the version it last reported (stored on the
// machine row), not from a live connection, and gives the install command to
// re-run plus the npm / Homebrew note (the installer will not overwrite those).
test("an offline Computer below 1.0.53 shows the re-run-install notice from its stored version", () => {
  const machine = {
    isComputer: true,
    status: "offline" as const,
    computerVersion: "1.0.52",
    versionGate: { reason: "computer_version_unsupported" as const, minVersion: "1.0.53", enforcedAt: null, enforced: true },
  };
  const tier = computerVersionTier(machine);
  assert.equal(tier.kind, "reinstall");
  if (tier.kind !== "reinstall") return;
  const commands = getComputerCommands("acme", "production", "https://api.raft.example");
  assert.ok(commands, "production commands");
  render(
    <TestIntlProvider>
      <ComputerVersionNotice
        machineId="m-1"
        tier={tier}
        computerVersion={machine.computerVersion}
        canManage
        platform="mac-linux"
        commands={commands}
        upgradeTargetVersion={null}
        manualUpgrade={false}
        onUpgrade={() => {}}
      />
    </TestIntlProvider>,
  );
  const notice = screen.getByTestId("computer-version-notice");
  assert.equal(notice.getAttribute("data-tier"), "reinstall");
  assert.match(notice.textContent ?? "", /v1\.0\.52 is too old/);
  assert.match(notice.textContent ?? "", /same computer, with its agents/);
  assert.match(screen.getByTestId("computer-version-notice-package-manager").textContent ?? "", /npm or Homebrew/);
  assert.ok(screen.queryByTestId("computer-version-notice-reinstall") !== null, "the install command is shown");
  assert.ok(screen.queryByTestId("computer-version-notice-upgrade") === null, "no one-click upgrade below 1.0.53");
});

test("someone who cannot manage the Computer is asked to get an admin, without the commands or the npm note", () => {
  const tier = computerVersionTier({
    isComputer: true,
    status: "offline",
    computerVersion: "1.0.40",
    versionGate: { reason: "computer_version_unsupported", minVersion: "1.0.53", enforcedAt: null, enforced: true },
  });
  if (tier.kind !== "reinstall") throw new Error(`expected reinstall, got ${tier.kind}`);
  render(
    <TestIntlProvider>
      <ComputerVersionNotice
        machineId="m-1"
        tier={tier}
        computerVersion="1.0.40"
        canManage={false}
        platform="mac-linux"
        commands={null}
        upgradeTargetVersion={null}
        manualUpgrade={false}
        onUpgrade={() => {}}
      />
    </TestIntlProvider>,
  );
  assert.ok(screen.queryByTestId("computer-version-notice-package-manager") === null);
  assert.ok(screen.queryByTestId("computer-version-notice-reinstall") === null);
});

// A Computer that never reports a version is refused at every ready, and the
// machine list sends no version for an offline one: its recent refusal
// (versionRefusedAt) shows the notice, with the install command.
test("an offline Computer with no version, refused at ready recently, shows the doesn't-report-its-version notice", () => {
  const now = Date.parse("2026-11-24T12:00:00.000Z");
  const machine = {
    isComputer: true,
    status: "offline" as const,
    computerVersion: null,
    versionGate: { reason: "computer_version_unknown" as const, minVersion: "1.0.53", enforcedAt: null, enforced: true },
    versionRefusedAt: new Date(now - 5 * 60_000).toISOString(),
  };
  const tier = computerVersionTier(machine, now);
  if (tier.kind !== "reinstall") throw new Error(`expected reinstall, got ${tier.kind}`);
  const commands = getComputerCommands("acme", "production", "https://api.raft.example");
  render(
    <TestIntlProvider>
      <ComputerVersionNotice
        machineId="m-1"
        tier={tier}
        computerVersion={null}
        canManage
        platform="mac-linux"
        commands={commands}
        upgradeTargetVersion={null}
        manualUpgrade={false}
        onUpgrade={() => {}}
      />
    </TestIntlProvider>,
  );
  const notice = screen.getByTestId("computer-version-notice");
  assert.equal(notice.getAttribute("data-tier"), "reinstall");
  assert.equal(notice.getAttribute("data-reason"), "computer_version_unknown");
  assert.match(notice.textContent ?? "", /Run the install command on that machine/);
  assert.ok(screen.queryByTestId("computer-version-notice-reinstall") !== null, "the install command is shown");
  // Refused 8 days ago: nobody runs it any more, no notice.
  assert.equal(computerVersionTier({ ...machine, versionRefusedAt: new Date(now - 8 * 24 * 60 * 60 * 1000).toISOString() }, now).kind, "none");
});

test("an offline Computer refused with 1.0.40 recently (the list's refusedComputerVersion) says v1.0.40 is too old", () => {
  const now = Date.parse("2026-11-24T12:00:00.000Z");
  const machine = {
    isComputer: true,
    status: "offline" as const,
    computerVersion: null,
    versionGate: { reason: "computer_version_unknown" as const, minVersion: "1.0.53", enforcedAt: null, enforced: true },
    versionRefusedAt: new Date(now - 5 * 60_000).toISOString(),
    refusedComputerVersion: "1.0.40",
  };
  const tier = computerVersionTier(machine, now);
  if (tier.kind !== "reinstall") throw new Error(`expected reinstall, got ${tier.kind}`);
  render(
    <TestIntlProvider>
      <ComputerVersionNotice
        machineId="m-1"
        tier={tier}
        computerVersion={noticeComputerVersion(machine, tier)}
        canManage
        platform="mac-linux"
        commands={getComputerCommands("acme", "production", "https://api.raft.example")}
        upgradeTargetVersion={null}
        manualUpgrade={false}
        onUpgrade={() => {}}
      />
    </TestIntlProvider>,
  );
  const notice = screen.getByTestId("computer-version-notice");
  assert.equal(notice.getAttribute("data-reason"), "computer_version_unsupported");
  assert.match(notice.textContent ?? "", /v1\.0\.40 is too old/);
  assert.ok(screen.queryByTestId("computer-version-notice-reinstall") !== null, "the install command is shown");
});

// #proj-raft-computer:#148: is the refused-Computer notice ever seen, and acted on?
// `shown` once per page load per Computer, however often it renders; then
// each copy of the install command and each open of the install guide.
const REFUSED_ID = "0b7c4a52-6d1e-4f3a-9a51-2f7e8c3d1a90";
function renderRefusedNotice(machineId: string, canManage = true) {
  const tier = computerVersionTier({
    isComputer: true,
    status: "offline",
    computerVersion: "1.0.40",
    versionGate: { reason: "computer_version_unsupported", minVersion: "1.0.53", enforcedAt: null, enforced: true },
  });
  if (tier.kind !== "reinstall") throw new Error(`expected reinstall, got ${tier.kind}`);
  return (
    <TestIntlProvider>
      <ComputerVersionNotice
        machineId={machineId}
        tier={tier}
        computerVersion="1.0.40"
        canManage={canManage}
        platform="mac-linux"
        commands={getComputerCommands("acme", "production", "https://api.raft.example")}
        upgradeTargetVersion={null}
        manualUpgrade={false}
        onUpgrade={() => {}}
      />
    </TestIntlProvider>
  );
}
function watchNoticeEvents(): Record<string, unknown>[] {
  const seen: Record<string, unknown>[] = [];
  __setComputerVersionNoticeEmitterForTest((name, attrs) => {
    if (name === "slock.computer.version_notice") seen.push(attrs ?? {});
  });
  return seen;
}

test("the refused-Computer notice reports shown once per Computer per page load, with its id and refused version", () => {
  const seen = watchNoticeEvents();
  const { rerender, unmount } = render(renderRefusedNotice(REFUSED_ID));
  rerender(renderRefusedNotice(REFUSED_ID));
  unmount();
  // Reopening the same Computer's page in this page load: not shown again.
  render(renderRefusedNotice(REFUSED_ID));
  assert.deepEqual(seen, [{
    step: "shown",
    machine_id: REFUSED_ID,
    computer_version: "1.0.40",
    reason: "computer_version_unsupported",
    can_manage: true,
  }]);
  cleanup();
  // Another Computer is its own notice.
  const other = "7f9e3c21-0a4b-4c8d-b6e2-91d0f5a3c7b4";
  render(renderRefusedNotice(other, false));
  assert.equal(seen.length, 2);
  assert.deepEqual(seen[1], { step: "shown", machine_id: other, computer_version: "1.0.40", reason: "computer_version_unsupported", can_manage: false });
});

test("the refused-Computer notice reports each copy of its install command and each open of the install guide", async () => {
  const seen = watchNoticeEvents();
  const writeText = vi.fn(async () => {});
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  render(renderRefusedNotice(REFUSED_ID));
  const install = screen.getByTestId("computer-version-notice-reinstall");
  const copy = install.querySelector("button[aria-label]");
  assert.ok(copy, "the copy button");
  fireEvent.click(copy);
  await waitFor(() => assert.equal(writeText.mock.calls.length, 1));
  await waitFor(() => assert.equal(seen.filter((e) => e.step === "action").length, 1));
  fireEvent.click(screen.getByTestId("computer-version-notice-reinstall-docs"));
  const actions = seen.filter((e) => e.step === "action");
  assert.deepEqual(actions, [
    { step: "action", action: "copy_command", machine_id: REFUSED_ID, computer_version: "1.0.40", reason: "computer_version_unsupported", can_manage: true },
    { step: "action", action: "install_guide", machine_id: REFUSED_ID, computer_version: "1.0.40", reason: "computer_version_unsupported", can_manage: true },
  ]);
});

test("an upgrade notice (not refused) reports nothing, and a non-UUID id is left out", () => {
  const seen = watchNoticeEvents();
  const tier = computerVersionTier({
    isComputer: true,
    status: "online",
    computerVersion: "1.30.0",
    versionGate: { reason: "computer_version_unsupported", minVersion: "1.40.0", enforcedAt: null, enforced: false },
  });
  assert.equal(tier.kind, "upgrade");
  if (tier.kind !== "upgrade") return;
  render(
    <TestIntlProvider>
      <ComputerVersionNotice
        machineId={REFUSED_ID}
        tier={tier}
        computerVersion="1.30.0"
        canManage
        platform="mac-linux"
        commands={null}
        upgradeTargetVersion="1.40.0"
        manualUpgrade={false}
        onUpgrade={() => {}}
      />
    </TestIntlProvider>,
  );
  assert.deepEqual(seen, []);
  cleanup();
  render(renderRefusedNotice("not-a-uuid"));
  assert.deepEqual(seen, [{ step: "shown", computer_version: "1.0.40", reason: "computer_version_unsupported", can_manage: true }]);
});

test("a copy the clipboard refused reports nothing", async () => {
  const seen = watchNoticeEvents();
  const writeText = vi.fn(async () => { throw new Error("denied"); });
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  const execCommand = vi.fn(() => false);
  Object.defineProperty(document, "execCommand", { value: execCommand, configurable: true });
  try {
    render(renderRefusedNotice(REFUSED_ID));
    const copy = screen.getByTestId("computer-version-notice-reinstall").querySelector("button[aria-label]");
    assert.ok(copy, "the copy button");
    fireEvent.click(copy);
    await waitFor(() => assert.equal(writeText.mock.calls.length, 1));
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.deepEqual(seen.filter((e) => e.step === "action"), []);
  } finally {
    Reflect.deleteProperty(document, "execCommand");
  }
});

test("an upgrade notice with the manual install reports nothing when its command is copied or its guide opened", async () => {
  const seen = watchNoticeEvents();
  const writeText = vi.fn(async () => {});
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  const tier = computerVersionTier({
    isComputer: true,
    status: "online",
    computerVersion: "1.30.0",
    versionGate: { reason: "computer_version_unsupported", minVersion: "1.40.0", enforcedAt: null, enforced: false },
  });
  if (tier.kind !== "upgrade") throw new Error(`expected upgrade, got ${tier.kind}`);
  render(
    <TestIntlProvider>
      <ComputerVersionNotice
        machineId={REFUSED_ID}
        tier={tier}
        computerVersion="1.30.0"
        canManage
        platform="mac-linux"
        commands={getComputerCommands("acme", "production", "https://api.raft.example")}
        upgradeTargetVersion={null}
        manualUpgrade
        onUpgrade={() => {}}
      />
    </TestIntlProvider>,
  );
  const copy = screen.getByTestId("computer-version-notice-reinstall").querySelector("button[aria-label]");
  assert.ok(copy, "the manual install is shown");
  fireEvent.click(copy);
  await waitFor(() => assert.equal(writeText.mock.calls.length, 1));
  fireEvent.click(screen.getByTestId("computer-version-notice-reinstall-docs"));
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(seen, []);
});
