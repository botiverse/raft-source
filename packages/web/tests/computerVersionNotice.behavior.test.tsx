import assert from "node:assert/strict";
import "./helpers/domSetup";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, test } from "vitest";

import ComputerVersionNotice from "../src/components/machine/ComputerVersionNotice";
import { getComputerCommands } from "../src/utils/computerSetupCommand";
import { computerVersionTier, noticeComputerVersion } from "../src/utils/computerVersionTier";
import { TestIntlProvider } from "./helpers/intl";

afterEach(() => {
  cleanup();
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
  assert.match(notice.textContent ?? "", /doesn't report its version/);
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
