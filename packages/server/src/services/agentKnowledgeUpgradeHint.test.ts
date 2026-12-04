import assert from "node:assert/strict";

import { manualComputerUpgradeHint } from "./agentKnowledgeUpgradeHint";

test("an older Computer gets one line naming both versions and who upgrades", () => {
  const hint = manualComputerUpgradeHint("1.25.9", "1.25.11");
  assert.ok(hint);
  assert.match(hint, /^> Note: your Computer runs Raft Computer 1\.25\.9, and the latest release is 1\.25\.11\./);
  assert.match(hint, /tell the person who runs your Computer that it needs upgrading\.$/);
  assert.equal(hint.includes("\n"), false, "one line");
});

test("no hint when the Computer is current or newer, or a version is unknown", () => {
  assert.equal(manualComputerUpgradeHint("1.25.11", "1.25.11"), null);
  assert.equal(manualComputerUpgradeHint("1.26.0-staging.1", "1.25.11"), null);
  assert.equal(manualComputerUpgradeHint(null, "1.25.11"), null, "no Computer: an agent that runs itself");
  assert.equal(manualComputerUpgradeHint("1.25.9", null), null, "latest unknown (privacy mode, Hands unreachable)");
  assert.equal(manualComputerUpgradeHint("not-a-version", "1.25.11"), null);
});
