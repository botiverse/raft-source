// #raft-airwing-1:#33 guard: a launch with no native standing-prompt carrier
// (`standingPromptInFirstInput`) has the prompt only in its first input, which
// a compaction summarizes away. WorkerHost sends it again on OAR's
// `compaction_ended` (worker/workerCompactionRestand.ts), so every such launch
// must run on a runtime that reports compaction events. A new carrier-less
// runtime, or one that stops reporting, fails here and needs a decision.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Runtime } from "@botiverse/oar";
import { createMiniMaxCodeRuntime } from "@botiverse/oar/community/minimax-code";
import { bottegaRuntime } from "@botiverse/oar/runtimes/bottega";
import { claudeRuntime } from "@botiverse/oar/runtimes/claude";
import { createCursorRuntime } from "@botiverse/oar/runtimes/cursor";
import { devinRuntime } from "@botiverse/oar/runtimes/devin";
import { dshRuntime } from "@botiverse/oar/runtimes/dsh";
import { kimiRuntime } from "@botiverse/oar/runtimes/kimi";
import { museRuntime } from "@botiverse/oar/runtimes/muse";
import { createPiRuntime } from "@botiverse/oar/runtimes/pi";
import { qoderRuntime } from "@botiverse/oar/runtimes/qoder";
import { qwenRuntime } from "@botiverse/oar/runtimes/qwen";
import { getDriver, type OarOnlyRuntimeId } from "../drivers/index";
import type { SpawnContext } from "../drivers/types";
import { oarInstalledSessionCapabilities } from "../oarLoader";
import { oarSessionCompactionReporting } from "./oarAgentHost";
import { cursorOarLaunch } from "./oarCursorLaunch";
import { genericOarLaunch } from "./oarGenericLaunch";
import { oarOnlyLaunch } from "./oarOnlyLaunch";
import type { OarLaunch } from "./oarLaunch";

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const ctx = (runtime: string): SpawnContext => ({
  agentId: "agent-1",
  config: {
    name: "a", displayName: null, description: null, model: "default", runtime, reasoningEffort: null,
    envVars: null, sessionId: null, serverUrl: "http://localhost:3001", authToken: "",
  },
  standingPrompt: "standing instructions",
  prompt: "first input",
  workingDirectory: "/work/agent-1",
} as SpawnContext);

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(file);
    return /\.ts$/u.test(entry.name) && !/\.(test|typeproof|fixture)\.ts$/u.test(entry.name) && !/\.d\.ts$/u.test(entry.name) ? [file] : [];
  });
}

/** The launch builders that can mark a launch carrier-less: each is checked below. */
const CARRIERLESS_BUILDERS = ["agentHost/oarCursorLaunch.ts", "agentHost/oarGenericLaunch.ts", "agentHost/oarOnlyLaunch.ts"];

/** The runtimes whose OAR launch goes through `oarOnlyLaunch`. */
const OAR_ONLY_LAUNCH_RUNTIMES: Record<OarOnlyRuntimeId, Pick<Runtime, "refusedSessionOptions" | "manualCompaction" | "sessionCapabilities">> = {
  qwen: qwenRuntime,
  qoder: qoderRuntime,
  dsh: dshRuntime,
  bottega: bottegaRuntime,
  muse: museRuntime,
  devin: devinRuntime,
  // OAR 0.150 carries MiniMax Code's standing prompt natively (`appendSystemPrompt`,
  // `mcode acp --append-system-prompt-file`): not carrier-less, so no exception below.
  "minimax-code": createMiniMaxCodeRuntime(),
};

/**
 * Explicitly acknowledged experimental flag-gated runtimes whose OAR adapter
 * currently has neither a native standing-prompt carrier nor compaction events.
 *
 * Devin CLI (`agent_runtime_oar_devin`, default off, #oar-raft:#105) is accepted
 * for internal trial ONLY: a Devin agent loses its standing prompt after Devin
 * compacts, so `agent_runtime_oar_devin` MUST go no wider than our own internal
 * servers (`/raft`, `/botiverse`, `/open-agent-runtime`) until OAR reports Devin
 * compaction (#oar-raft:#106) or Raft re-sends the standing prompt on a bound.
 * Any other carrier-less OAR-only runtime must report compaction events so
 * WorkerHost can re-send the standing prompt.
 */
const EXPERIMENTAL_CARRIERLESS_WITHOUT_COMPACTION = new Set<OarOnlyRuntimeId>(["devin"]);

/** The runtimes whose OAR launch goes through `genericOarLaunch` (carrier-less when OAR refuses both prompt options). */
const GENERIC_LAUNCH_RUNTIMES: Array<[OarLaunch["runtimeId"], Pick<Runtime, "refusedSessionOptions" | "manualCompaction" | "sessionCapabilities">]> = [
  ["claude", claudeRuntime],
  ["kimi", kimiRuntime],
  ["pi", createPiRuntime({ execution: "subprocess", command: "pi", projectTrusted: false, allowProjectPackageInstall: false })],
];

const reports = (runtimeId: string, runtime: Pick<Runtime, "sessionCapabilities" | "refusedSessionOptions" | "manualCompaction">, installation: OarLaunch["installation"]) =>
  oarSessionCompactionReporting(oarInstalledSessionCapabilities(runtime as Runtime, installation as never), getDriver(runtimeId).session.compaction);

test("only the launch builders this guard checks can mark a launch as having no native standing-prompt carrier", () => {
  const marking = sourceFiles(SRC)
    .filter((file) => /standingPromptInFirstInput\s*:\s*true\b/u.test(readFileSync(file, "utf8")))
    .map((file) => path.relative(SRC, file).split(path.sep).join("/"))
    .sort();
  assert.deepEqual(marking, CARRIERLESS_BUILDERS, "a new carrier-less launch builder: add it to the compaction check below (#33)");
});

test("Cursor's launch has no native carrier, and Cursor reports compaction events", () => {
  assert.equal(cursorOarLaunch(ctx("cursor"), { env: {} }).standingPromptInFirstInput, true);
  const cursor = createCursorRuntime({ sdk: async () => { throw new Error("no SDK in this test"); } });
  assert.equal(reports("cursor", cursor, { kind: "available", via: "bundled" }), "reported");
});

test("every generic OAR launch with no native carrier is on a runtime that reports compaction events", () => {
  for (const [runtimeId, runtime] of GENERIC_LAUNCH_RUNTIMES) {
    const installation = { kind: "available", via: "executable", command: `/bin/${runtimeId}`, version: "99.0.0" } as const;
    const launch = genericOarLaunch(runtimeId, runtime, installation, ctx(runtimeId), {}, {});
    if (launch.standingPromptInFirstInput !== true) continue;
    assert.equal(reports(runtimeId, runtime, installation), "reported", `${runtimeId}: no native carrier, so it must report compaction events`);
  }
});

test("the generic check bites: a runtime refusing both prompt options and reporting no compaction fails it", () => {
  const runtime: Pick<Runtime, "refusedSessionOptions" | "sessionCapabilities"> = {
    refusedSessionOptions: { systemPrompt: "no", appendSystemPrompt: "no" },
    sessionCapabilities: () => ({ steer: true, images: true, compactionEvents: { started: false, ended: false } }),
  };
  const installation = { kind: "available", via: "executable", command: "/bin/pi", version: "99.0.0" } as const;
  const launch = genericOarLaunch("pi", runtime, installation, ctx("pi"), {}, {});
  assert.equal(launch.standingPromptInFirstInput, true);
  assert.equal(reports("pi", runtime, installation), "unreported");
});

test("every OAR-only launch with no native carrier reports compaction events, except explicitly acknowledged experimental flag-gated runtimes", () => {
  const carrierlessWithoutCompaction: OarOnlyRuntimeId[] = [];
  for (const [runtimeId, runtime] of Object.entries(OAR_ONLY_LAUNCH_RUNTIMES) as Array<[OarOnlyRuntimeId, Pick<Runtime, "refusedSessionOptions" | "manualCompaction" | "sessionCapabilities">]>) {
    const installation = { kind: "available", via: "executable", command: `/bin/${runtimeId}`, version: "99.0.0" } as const;
    const caps = oarInstalledSessionCapabilities(runtime as Runtime, installation as never);
    const launch = oarOnlyLaunch(runtimeId, ctx(runtimeId), {}, installation, caps, {});
    if (launch.standingPromptInFirstInput !== true) continue;
    if (reports(runtimeId, runtime, installation) !== "reported") {
      carrierlessWithoutCompaction.push(runtimeId);
    }
  }
  assert.deepEqual(
    carrierlessWithoutCompaction.sort(),
    [...EXPERIMENTAL_CARRIERLESS_WITHOUT_COMPACTION].sort(),
    "a new carrier-less OAR-only runtime without compaction events needs an explicit decision (#33)",
  );
});
