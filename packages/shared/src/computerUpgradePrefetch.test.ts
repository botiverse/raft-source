import assert from "node:assert/strict";
import {
  COMPUTER_UPGRADE_PREFETCH_INTERVAL_MS,
  computerUpgradeDiskNeededBytes,
  computerUpgradePrefetchOffsetMs,
  formatComputerUpgradeDiskFullReason,
  isComputerUpgradePrefetchVersion,
  parseComputerUpgradeDiskFullSizes,
} from "./computerUpgradePrefetch";

test("a machine's push offset is fixed for its id and spreads over the hour", () => {
  assert.equal(computerUpgradePrefetchOffsetMs("m-1"), computerUpgradePrefetchOffsetMs("m-1"));
  const offsets = Array.from({ length: 400 }, (_, i) => computerUpgradePrefetchOffsetMs(`0b8e0c1e-0000-4000-8000-${String(i).padStart(12, "0")}`));
  for (const offset of offsets) {
    assert.ok(Number.isInteger(offset) && offset >= 0 && offset < COMPUTER_UPGRADE_PREFETCH_INTERVAL_MS, String(offset));
  }
  // Every quarter of the hour gets some of 400 machines.
  const quarters = new Set(offsets.map((offset) => Math.floor(offset / (COMPUTER_UPGRADE_PREFETCH_INTERVAL_MS / 4))));
  assert.equal(quarters.size, 4);
});

test("disk_full: the needed space is the package four times plus 200 MiB; the refusal's sizes read back", () => {
  assert.equal(computerUpgradeDiskNeededBytes(150 * 1024 * 1024), 800 * 1024 * 1024);
  const text = formatComputerUpgradeDiskFullReason({ neededBytes: 838_860_800, freeBytes: 12_345 });
  assert.equal(text, "This computer is out of disk space: the upgrade needs about 839 MB free, 1 MB is left. Free up some space, then click Upgrade again. Nothing was changed.");
  assert.deepEqual(parseComputerUpgradeDiskFullSizes(`disk_full: UPGRADE_START_REJECTED: ${text}`), { neededBytes: 839_000_000, freeBytes: 1_000_000 });
  // The installer's own text names no sizes.
  assert.equal(parseComputerUpgradeDiskFullSizes("This computer is out of disk space. Free up some space, then try again. Nothing was changed."), null);
});

test("a prefetch target is an exact version that is safe as a path", () => {
  for (const good of ["1.26.0", "1.26.0-rc.1", "1.26.0-staging.20261124.sha.abc", "1.26.0+build.7", "0.0.1"]) {
    assert.equal(isComputerUpgradePrefetchVersion(good), true, good);
  }
  for (const bad of ["1.26", "01.2.3", "1.2.3-01", "../1.2.3", "1.2.3/..", "1.2.3 --yes", "1.2.3-", "1.2.3-a..b", "", 1, null, `1.2.3-${"a".repeat(64)}`]) {
    assert.equal(isComputerUpgradePrefetchVersion(bad), false, String(bad));
  }
});
