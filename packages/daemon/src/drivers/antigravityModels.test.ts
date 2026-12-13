import assert from "node:assert/strict";
import { existsSync } from "node:fs";

import type { AvailableInstallation, ListModelsOptions, ListModelsResult, ModelEntry, ModelLister } from "@botiverse/oar";

import { AntigravityDriver } from "./antigravity";
import {
  detectAntigravityModelSource,
  resetAntigravityCommandCache,
  resolveAntigravityModelCommand,
  withAntigravityEffortLevels,
  withoutEmbeddedEffortLevels,
} from "./antigravityModels";

/**
 * What OAR's (>= 0.111) agy lister returns for agy's `session/new` model
 * picker: the current model is the default and carries the thought levels; a
 * model whose menu it could not read says why; one agy lists bare has none.
 * (Turning agy's raw answer into these entries is OAR's to test, not Raft's.)
 */
const MODELS: ModelEntry[] = [
  { id: "gemini-3.8-flash", displayName: "Gemini 3.8 Flash", default: true, effortLevels: ["low", "medium", "high"], defaultEffort: "medium" },
  { id: "gemini-3.8-pro", displayName: "Gemini 3.8 Pro", effortUnavailableReason: "Native catalog did not expose this model's effort menu." },
  { id: "claude-sonnet-5" },
];

function recordingLister(result: ListModelsResult): ModelLister & { options: ListModelsOptions[] } {
  const options: ListModelsOptions[] = [];
  const fn = Object.assign(async (_installation: unknown, opts?: ListModelsOptions) => {
    options.push(opts ?? {});
    // The private listing directory exists while the lister runs.
    assert.ok(opts?.cwd && existsSync(opts.cwd));
    return result;
  }, { options });
  return fn as ModelLister & { options: ListModelsOptions[] };
}

const withCommand = { resolveCommand: async () => "/usr/local/bin/agy" };

test("agy's model picker becomes the live list; the current model carries its thought levels and is the default", async () => {
  const listModels = recordingLister({ kind: "ok", models: MODELS });
  const outcome = await detectAntigravityModelSource({ ...withCommand, listModels });
  assert.deepEqual(outcome, {
    kind: "live",
    value: {
      models: [
        { id: "gemini-3.8-flash", label: "Gemini 3.8 Flash", supportedReasoningEfforts: ["low", "medium", "high"], defaultReasoningEffort: "medium", verified: "launchable" },
        // Could not read: the reason, and no effort list (not reported).
        { id: "gemini-3.8-pro", label: "Gemini 3.8 Pro", reasoningEffortUnavailableReason: "Native catalog did not expose this model's effort menu.", verified: "launchable" },
        // No menu and no reason: the model takes no effort, an explicit [].
        { id: "claude-sonnet-5", label: "claude-sonnet-5", supportedReasoningEfforts: [], verified: "launchable" },
      ],
      default: "gemini-3.8-flash",
    },
  });
  // The listing reads the sign-in a launch uses: SSH_* removed and auto-update disabled, as the launch does.
  const [options] = listModels.options;
  assert.deepEqual(options?.env, { NO_COLOR: "1", SSH_CLIENT: null, SSH_CONNECTION: null, SSH_TTY: null, AGY_CLI_DISABLE_AUTO_UPDATE: "true" });
  assert.equal(existsSync(options!.cwd!), false, "the private directory is removed afterwards");
});

test("a model id that already names its thought level offers no separate effort", () => {
  const entries = withoutEmbeddedEffortLevels([
    { id: "gemini-4-carbon-medium", default: true, effortLevels: ["low", "medium", "high"], defaultEffort: "medium" },
    { id: "gemini-4-carbon-high" },
    { id: "gemini-3.8-flash", effortLevels: ["low", "high"], defaultEffort: "low" },
  ]);
  assert.deepEqual(entries, [
    { id: "gemini-4-carbon-medium", default: true },
    { id: "gemini-4-carbon-high" },
    { id: "gemini-3.8-flash", effortLevels: ["low", "high"], defaultEffort: "low" },
  ]);
});

test("an id that names its level stays without a menu; only an unexplained missing menu becomes none", () => {
  assert.deepEqual(withAntigravityEffortLevels([
    { id: "gemini-4-carbon-medium", effortLevels: ["low", "medium", "high"], defaultEffort: "medium" },
    { id: "gemini-3.8-pro", effortUnavailableReason: "Could not read." },
    { id: "claude-sonnet-5" },
  ]), [
    { id: "gemini-4-carbon-medium" },
    { id: "gemini-3.8-pro", effortUnavailableReason: "Could not read." },
    { id: "claude-sonnet-5", effortLevels: [] },
  ]);
});

test("no agy on PATH, no login, or an agy without a model option", async () => {
  assert.deepEqual(
    await detectAntigravityModelSource({ resolveCommand: async () => null, listModels: recordingLister({ kind: "ok", models: [] }) }),
    { kind: "error", retryable: true, code: "runtime_not_found" },
  );
  assert.deepEqual(
    await detectAntigravityModelSource({ ...withCommand, listModels: recordingLister({ kind: "unauthenticated" }) }),
    { kind: "error", retryable: true, code: "runtime_not_authenticated" },
  );
  assert.deepEqual(
    await detectAntigravityModelSource({ ...withCommand, listModels: recordingLister({ kind: "unsupported", reason: "no model config option" }) }),
    { kind: "unsupported" },
  );
});

test("the Antigravity driver detects models and reports them launchable", () => {
  const driver = new AntigravityDriver();
  assert.equal(typeof driver.detectModels, "function");
  assert.equal(driver.model.detectedModelsVerifiedAs, "launchable");
});

test("#proj-runtime:#157: known version is passed through to OAR installation so agy --version is skipped, and retries live once if cached version is refused", async () => {
  const seenInstallations: AvailableInstallation[] = [];
  const lister: ModelLister = async (installation) => {
    seenInstallations.push(installation);
    return { kind: "ok", models: MODELS };
  };
  const live = await detectAntigravityModelSource({ ...withCommand, listModels: lister, version: "1.5.27" });
  assert.equal(live.kind, "live");
  assert.deepEqual([...seenInstallations], [{ kind: "available", via: "executable", command: "/usr/local/bin/agy", version: "1.5.27" }]);

  // Stale cached version refused by OAR -> retries once without version so OAR runs `agy --version` live.
  const upgradedSeen: AvailableInstallation[] = [];
  const upgradedLister: ModelLister = async (installation) => {
    upgradedSeen.push(installation);
    if (installation.via === "executable" && installation.version === "1.4.0") {
      return { kind: "unsupported", code: "version_unsupported", reason: "too old" };
    }
    return { kind: "ok", models: MODELS };
  };
  const recovered = await detectAntigravityModelSource({ ...withCommand, listModels: upgradedLister, version: "1.4.0" });
  assert.equal(recovered.kind, "live");
  assert.deepEqual([...upgradedSeen], [
    { kind: "available", via: "executable", command: "/usr/local/bin/agy", version: "1.4.0" },
    { kind: "available", via: "executable", command: "/usr/local/bin/agy" },
  ]);
});

test("#proj-runtime:#157: resolveAntigravityModelCommand does one async lookup + Windows direct launch and reuses cache while path exists and version matches", async () => {
  resetAntigravityCommandCache();
  let pathLookups = 0;
  let directLookups = 0;
  let fileExists = true;
  const resolveOnPath = async () => {
    pathLookups += 1;
    return "C:\\Users\\dev\\bin\\agy.cmd";
  };
  const resolveWindowsDirect = async (target: string) => {
    directLookups += 1;
    assert.equal(target, "C:\\Users\\dev\\bin\\agy.cmd");
    return "C:\\Users\\dev\\bin\\agy.exe";
  };
  const exists = () => fileExists;

  const first = await resolveAntigravityModelCommand({
    resolveOnPath,
    resolveWindowsDirect,
    exists,
    platform: "win32",
    version: "1.5.27",
    useCache: true,
  });
  assert.equal(first, "C:\\Users\\dev\\bin\\agy.exe");
  assert.equal(pathLookups, 1);
  assert.equal(directLookups, 1);

  // Second call reuses cached path with zero PATH or direct-launch lookups.
  const second = await resolveAntigravityModelCommand({
    resolveOnPath,
    resolveWindowsDirect,
    exists,
    platform: "win32",
    version: "1.5.27",
    useCache: true,
  });
  assert.equal(second, "C:\\Users\\dev\\bin\\agy.exe");
  assert.equal(pathLookups, 1);
  assert.equal(directLookups, 1);

  // Missing file on disk invalidates cache and re-resolves once.
  fileExists = false;
  const third = await resolveAntigravityModelCommand({
    resolveOnPath,
    resolveWindowsDirect,
    exists,
    platform: "win32",
    version: "1.5.27",
    useCache: true,
  });
  assert.equal(third, "C:\\Users\\dev\\bin\\agy.exe");
  assert.equal(pathLookups, 2);
  assert.equal(directLookups, 2);

  // Changed CLI version invalidates cache and re-resolves once.
  fileExists = true;
  const fourth = await resolveAntigravityModelCommand({
    resolveOnPath,
    resolveWindowsDirect,
    exists,
    platform: "win32",
    version: "1.5.28",
    useCache: true,
  });
  assert.equal(fourth, "C:\\Users\\dev\\bin\\agy.exe");
  assert.equal(pathLookups, 3);
  assert.equal(directLookups, 3);
  resetAntigravityCommandCache();
});
