import assert from "node:assert/strict";
import { DAEMON_CAPABILITY_BOTTEGA_CONTEXT_V1, type RuntimeConfig } from "@botiverse/raft-shared";
import { bottegaContextSaveRefusal } from "./bottegaContextGate";

// #oar-raft:#82: a new or changed Bottega context size saves only where the
// Computer advertises bottega-context:v1 (an older one drops it silently).

const bottega = (context?: number) => ({
  version: 1, runtime: "bottega",
  provider: { kind: "preset", providerId: "deepseek", apiKey: "sk-test" },
  model: { kind: "preset", id: "deepseek/deepseek-v4-pro" }, mode: { kind: "default" },
  ...(context === undefined ? {} : { context }),
}) as RuntimeConfig;
const asked: string[] = [];
const reader = (capable: boolean | null) => ({
  machineCapabilityIfKnown: async (machineId: string, capability: string) => {
    asked.push(machineId);
    return capability === DAEMON_CAPABILITY_BOTTEGA_CONTEXT_V1 ? capable : null;
  },
});

test("a new or changed context size needs a Computer that advertises bottega-context:v1", async () => {
  assert.equal(await bottegaContextSaveRefusal(reader(true), "m", bottega(65_536), null), null);
  assert.equal(await bottegaContextSaveRefusal(reader(true), "m", bottega(131_072), bottega(65_536)), null);
  assert.equal((await bottegaContextSaveRefusal(reader(false), "m", bottega(65_536), null))?.code, "bottega_context_upgrade_required");
  assert.equal((await bottegaContextSaveRefusal(reader(false), "m", bottega(131_072), bottega(65_536)))?.code, "bottega_context_upgrade_required");
  assert.equal((await bottegaContextSaveRefusal(reader(null), "m", bottega(65_536), bottega()))?.code, "bottega_context_computer_unreachable");
  assert.equal((await bottegaContextSaveRefusal(reader(true), null, bottega(65_536), null))?.code, "bottega_context_computer_unreachable", "no Computer to confirm it");
});

test("no size, an unchanged stored size, or clearing it saves on any Computer, without asking it", async () => {
  asked.length = 0;
  assert.equal(await bottegaContextSaveRefusal(reader(false), "m", bottega(), null), null);
  assert.equal(await bottegaContextSaveRefusal(reader(false), "m", bottega(65_536), bottega(65_536)), null, "other settings stay editable on an older Computer");
  assert.equal(await bottegaContextSaveRefusal(reader(false), "m", bottega(), bottega(65_536)), null, "back to bottega's default");
  assert.equal(await bottegaContextSaveRefusal(reader(null), null, bottega(), null), null);
  assert.deepEqual(asked, []);
});
