import assert from "node:assert/strict";
import { test } from "vitest";

import { readComputerSettings, readComputerSettingsWorkerRuntimes } from "./computerSettings";

test("computer settings are read by key: a key not in its shape reads as unset and never costs the others", () => {
  assert.deepEqual(readComputerSettings({ workerRuntimes: ["pi", "codex", "codex"], futureKey: true }), { workerRuntimes: ["codex", "pi"] });
  assert.deepEqual(readComputerSettings({ workerRuntimes: [] }), { workerRuntimes: [] });
  for (const bad of [null, undefined, "x", [], { workerRuntimes: "codex" }, { workerRuntimes: ["nope"] }, { workerRuntimes: [1] }, { workerRuntimes: ["Codex"] }]) {
    assert.deepEqual(readComputerSettings(bad), {}, JSON.stringify(bad));
  }
  assert.equal(readComputerSettingsWorkerRuntimes(Array.from({ length: 65 }, () => "codex")), null, "too many");
  assert.deepEqual(readComputerSettingsWorkerRuntimes(["kimi-sdk"]), ["kimi-sdk"], "the runtime id, not the sign-in id");
});
