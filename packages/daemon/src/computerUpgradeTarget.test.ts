import assert from "node:assert/strict";
import { isComputerUpgradeTargetVersion } from "./computerUpgradeTarget";

test("a computer:upgrade target is passed to the installer only when it is a release version (#proj-raft-computer:#130)", () => {
  for (const ok of ["1.25.10", "1.25.11-rc.2", "2.0.0+build.7", "10.0.0-alpha-1"]) assert.equal(isComputerUpgradeTargetVersion(ok), true, ok);
  for (const bad of ["", "latest", "v1.25.10", "1.25", "--allow-downgrade", "1.25.10 --allow-downgrade", "1.25.10;rm", "../1.2.3", "1.2.3\n", `1.2.3-${"a".repeat(80)}`]) {
    assert.equal(isComputerUpgradeTargetVersion(bad), false, JSON.stringify(bad));
  }
});
