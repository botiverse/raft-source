import assert from "node:assert/strict";
import "../../../../tests/helpers/domSetup";
import { cleanup, render as rtlRender, screen } from "@testing-library/react";
import type { Machine } from "../../../store/machineStore";
import { TestIntlProvider } from "../../../../tests/helpers/intl";
import { MachineResourcesSection } from "../MachineResourcesSection";

const render: typeof rtlRender = (ui, options) => rtlRender(ui, { wrapper: TestIntlProvider, ...options });

afterEach(() => {
  cleanup();
});

const GB = 1_000_000_000;

/** An online Computer reporting disk and memory, with Claude Code installed. */
function computer(overrides: Partial<Machine> = {}): Machine {
  return {
    id: "m1",
    name: "Build Box",
    description: null,
    status: "online",
    statusVersion: 1,
    apiKeyPrefix: null,
    runtimes: ["claude"],
    hostname: "build-box",
    os: "linux x64",
    daemonVersion: "1.0.0",
    computerVersion: "1.0.57",
    lastHeartbeat: null,
    createdAt: "2026-10-19T00:00:00.000Z",
    isComputer: true,
    versionGate: null,
    diskStatus: { availableBytes: 200 * GB, totalBytes: 500 * GB },
    memoryStatus: { availableBytes: 4 * GB, totalBytes: 16 * GB },
    ...overrides,
  } as Machine;
}

function renderSection(machine: Machine, offline = machine.status !== "online") {
  return render(
    <MachineResourcesSection machine={machine} offline={offline} />,
  );
}

describe("Computer page resources section (list card parity, #triage:#676)", () => {
  it("shows the card's disk and memory meters with free of total, and no runtime usage lines", () => {
    renderSection(computer());
    assert.ok(screen.queryByTestId("machine-detail-resources"));
    const disk = screen.getByTestId("machine-detail-disk-m1");
    assert.match(disk.textContent ?? "", /Disk/);
    assert.match(disk.textContent ?? "", /60% used/);
    const memory = screen.getByTestId("machine-detail-memory-m1");
    assert.match(memory.textContent ?? "", /Memory/);
    assert.match(memory.textContent ?? "", /75% used/);
    // Free of total written out on the page (no hover on a phone), not only in a tooltip.
    assert.match(screen.getByTestId("machine-detail-disk-m1-detail").textContent ?? "", /200(\.0)? GB free of 500(\.0)? GB/);
    assert.match(screen.getByTestId("machine-detail-memory-m1-detail").textContent ?? "", /free of/);
    // Runtime usage stays with the runtime chips further down the page, not repeated here.
    assert.ok(screen.queryByTestId("rack-usage-m1-claude") === null);
    assert.match(screen.getByTestId("machine-detail-resources").textContent ?? "", /^Resources/);
  });

  it("marks a low disk as the card does", () => {
    renderSection(computer({ diskStatus: { availableBytes: 10 * GB, totalBytes: 500 * GB } }));
    const disk = screen.getByTestId("machine-detail-disk-m1");
    assert.match(disk.textContent ?? "", /98% used/);
    assert.ok(disk.querySelector(".text-warning-strong"));
  });

  it("shows nothing for a Computer reporting neither disk nor memory", () => {
    renderSection(computer({ diskStatus: null, memoryStatus: null }));
    assert.ok(screen.queryByTestId("machine-detail-resources") === null);
  });

  it("shows nothing for an offline Computer, which reports no live disk or memory", () => {
    renderSection(computer({ status: "offline" }));
    assert.ok(screen.queryByTestId("machine-detail-resources") === null);
  });

  it("shows nothing for This device while Raft Computer is not running there", () => {
    renderSection(computer(), true);
    assert.ok(screen.queryByTestId("machine-detail-resources") === null);
  });
});
