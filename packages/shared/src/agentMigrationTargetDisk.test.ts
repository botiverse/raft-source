import assert from "node:assert/strict";

import {
  AGENT_MIGRATION_TARGET_DISK_HEADROOM,
  agentMigrationTargetDiskFullWireMessage,
  agentMigrationTargetDiskHeadroomBytes,
  agentMigrationTargetDiskShortfall,
  formatAgentMigrationDiskBytes,
  parseAgentMigrationTargetDiskShortfall,
} from "./agentMigrationTargetDisk";
import { AGENT_MIGRATION_TERMINAL_FAILURE_CODES } from "./agentMigrationErrors";

const GIB = 1024 ** 3;

test("headroom is the larger of 5 GiB and 5% of the target disk", () => {
  assert.equal(AGENT_MIGRATION_TARGET_DISK_HEADROOM.minBytes, 5 * GIB);
  assert.equal(agentMigrationTargetDiskHeadroomBytes(50 * GIB), 5 * GIB);
  assert.equal(agentMigrationTargetDiskHeadroomBytes(228 * GIB), Math.ceil(228 * GIB * 0.05));
  assert.equal(agentMigrationTargetDiskHeadroomBytes(2048 * GIB), Math.ceil(2048 * GIB * 0.05));
});

test("the Amidadada case (1.8 GiB free of 228 GiB) is refused even with no workspace measured", () => {
  const disk = { availableBytes: Math.round(1.8 * GIB), totalBytes: 228 * GIB };
  const shortfall = agentMigrationTargetDiskShortfall({ disk, workspaceBytes: 0 });
  assert.deepEqual(shortfall, {
    availableBytes: disk.availableBytes,
    totalBytes: disk.totalBytes,
    workspaceBytes: 0,
    requiredBytes: agentMigrationTargetDiskHeadroomBytes(disk.totalBytes),
  });
});

test("a target that fits the workspace plus headroom is not refused; one byte short is", () => {
  const totalBytes = 100 * GIB;
  const workspaceBytes = 3 * GIB;
  const required = workspaceBytes + 5 * GIB;
  assert.equal(agentMigrationTargetDiskShortfall({ disk: { availableBytes: required, totalBytes }, workspaceBytes }), null);
  assert.equal(
    agentMigrationTargetDiskShortfall({ disk: { availableBytes: required - 1, totalBytes }, workspaceBytes })?.requiredBytes,
    required,
  );
});

test("no usable disk report is never refused", () => {
  assert.equal(agentMigrationTargetDiskShortfall({ disk: null, workspaceBytes: 10 * GIB }), null);
  assert.equal(agentMigrationTargetDiskShortfall({ disk: undefined, workspaceBytes: 10 * GIB }), null);
  assert.equal(agentMigrationTargetDiskShortfall({ disk: { availableBytes: 5, totalBytes: 0 }, workspaceBytes: 0 }), null);
  assert.equal(agentMigrationTargetDiskShortfall({ disk: { availableBytes: 10, totalBytes: 5 }, workspaceBytes: 0 }), null);
  assert.equal(agentMigrationTargetDiskShortfall({ disk: { availableBytes: "1" }, workspaceBytes: 0 }), null);
});

test("a negative or non-integer workspace size counts as unmeasured", () => {
  const disk = { availableBytes: GIB, totalBytes: 50 * GIB };
  assert.equal(agentMigrationTargetDiskShortfall({ disk, workspaceBytes: -5 })?.workspaceBytes, 0);
  assert.equal(agentMigrationTargetDiskShortfall({ disk, workspaceBytes: Number.NaN })?.workspaceBytes, 0);
});

test("the wire message round-trips, and details are read first", () => {
  const shortfall = { availableBytes: 2 * GIB, totalBytes: 228 * GIB, workspaceBytes: GIB, requiredBytes: 13 * GIB };
  const wire = agentMigrationTargetDiskFullWireMessage(shortfall);
  assert.match(wire, /^MIGRATION_TARGET_DISK_FULL:availableBytes=\d+:requiredBytes=\d+:workspaceBytes=\d+:totalBytes=\d+$/);
  assert.deepEqual(parseAgentMigrationTargetDiskShortfall({ rawMessage: wire }), shortfall);
  assert.deepEqual(parseAgentMigrationTargetDiskShortfall({ details: shortfall, rawMessage: "plain text" }), shortfall);
  assert.equal(parseAgentMigrationTargetDiskShortfall({ rawMessage: "MIGRATION_TARGET_DISK_FULL" }), null);
  assert.equal(parseAgentMigrationTargetDiskShortfall({ rawMessage: "OTHER:availableBytes=1:requiredBytes=2" }), null);
});

test("the code is a terminal failure the transport-lost report accepts", () => {
  assert.ok((AGENT_MIGRATION_TERMINAL_FAILURE_CODES as readonly string[]).includes("MIGRATION_TARGET_DISK_FULL"));
});

test("disk sizes read in decimal units, as the picker's formatDiskSizeBytes says them", () => {
  assert.equal(formatAgentMigrationDiskBytes(Math.round(1.8 * GIB)), "1.9 GB");
  assert.equal(formatAgentMigrationDiskBytes(1_800_000_000), "1.8 GB");
  assert.equal(formatAgentMigrationDiskBytes(250_000_000), "250.0 MB");
  assert.equal(formatAgentMigrationDiskBytes(1500), "1.5 KB");
  assert.equal(formatAgentMigrationDiskBytes(999), "999 B");
  assert.equal(formatAgentMigrationDiskBytes(0), "0 B");
});
