import assert from "node:assert/strict";
import type { InstallationSnapshot, ListModelsResult, ModelEntry } from "@botiverse/oar";
import type { AgentConfig } from "@botiverse/raft-shared";
import { getDriver, isOarOnlyRuntimeId, runtimeIdsShippedWithComputer } from "./index";
import {
  PI_CLI_MIN_VERSION,
  PiCliDriver,
  detectPiCliModelSourceViaOar,
  formatPiOarModelLabel,
  probePiCliInstallation,
} from "./piCli";
import type { SpawnContext } from "./types";

const AVAILABLE_PI: InstallationSnapshot = {
  kind: "available",
  via: "executable",
  command: "/usr/local/bin/pi",
  version: "1.6.1",
};

test("pi driver is PiCliDriver: OAR-only, not shipped with Computer, and never spawns on the legacy host", () => {
  const driver = getDriver("pi");
  assert.equal(driver.shipsWithComputer, undefined);
  assert.ok(driver instanceof PiCliDriver);
  assert.equal(driver.id, "pi");
  assert.equal(driver.oarOnly, true);
  assert.equal(runtimeIdsShippedWithComputer().has("pi"), false);
  assert.equal(runtimeIdsShippedWithComputer().has("pi-sdk"), true);
  assert.equal(runtimeIdsShippedWithComputer().has("builtin"), true);
  assert.equal(isOarOnlyRuntimeId("pi"), false, "pi is a standard runtime with full access, like codex");
  assert.equal(driver.supportsNativeStandingPrompt, true);
  assert.equal(driver.standingPromptRefreshesOnResume, true);
  assert.equal(driver.session.compaction, "reported");
  assert.throws(() => driver.spawn({} as SpawnContext), /OAR host/);
});

test("probePiCliInstallation maps OAR executable snapshots, version floors, setup problems, and lookup failures", async () => {
  assert.deepEqual(await probePiCliInstallation(async () => AVAILABLE_PI), { available: true, version: "1.6.1" });
  assert.deepEqual(
    await probePiCliInstallation(async () => ({ kind: "not_found" })),
    { available: false, unavailableReason: "not_installed" },
  );
  assert.deepEqual(
    await probePiCliInstallation(async () => ({
      kind: "unsupported",
      code: "version_unsupported",
      via: "executable",
      command: "/usr/local/bin/pi",
      reason: "requires pi >= 1.4.0",
      installedVersion: "1.2.3",
      requiredVersion: PI_CLI_MIN_VERSION,
    })),
    { available: false, unavailableReason: "unsupported_version", version: `1.2.3 (requires >= ${PI_CLI_MIN_VERSION})` },
  );
  const setup = await probePiCliInstallation(async () => ({
    kind: "unsupported",
    code: "dependency_missing",
    reason: "missing @earendil-works/pi-coding-agent",
  }));
  assert.equal(setup.available, false);
  assert.equal(setup.unavailableReason, "probe_failed");
  assert.match(setup.diagnostic ?? "", /dependency_missing/);

  const thrown = await probePiCliInstallation(async () => {
    const err = new Error("spawn failed") as NodeJS.ErrnoException;
    err.code = "ETIMEDOUT";
    throw err;
  });
  assert.equal(thrown.available, false);
  assert.equal(thrown.unavailableReason, "probe_failed");
  assert.match(thrown.diagnostic ?? "", /ETIMEDOUT/);
});

test("PiCliDriver synchronous probe checks PATH and enforces the 1.4.0 minimum version", () => {
  const missing = new PiCliDriver({
    probeDeps: {
      platform: "linux",
      env: { PATH: "/nonexistent-pi-test-dir" },
      existsSyncFn: () => false,
      execFileSyncFn: (() => {
        const err = new Error("not found") as Error & { status?: number };
        err.status = 1;
        throw err;
      }) as unknown as typeof import("node:child_process").execFileSync,
    },
  });
  assert.equal(missing.probe().available, false);
  assert.equal(missing.probe().unavailableReason, "not_installed");

  const tooOld = new PiCliDriver({
    probeDeps: {
      platform: "linux",
      env: { PATH: "/mock/bin" },
      existsSyncFn: (p) => p === "/mock/bin/pi",
      execFileSyncFn: (() => "1.3.9\n") as unknown as typeof import("node:child_process").execFileSync,
    },
  });
  const tooOldResult = tooOld.probe();
  assert.equal(tooOldResult.available, false);
  assert.equal(tooOldResult.unavailableReason, "unsupported_version");
  assert.match(tooOldResult.version ?? "", /1\.3\.9.*1\.4\.0/);

  const prerelease = new PiCliDriver({
    probeDeps: {
      platform: "linux",
      env: { PATH: "/mock/bin" },
      existsSyncFn: (p) => p === "/mock/bin/pi",
      execFileSyncFn: (() => "1.4.0-rc.1\n") as unknown as typeof import("node:child_process").execFileSync,
    },
  });
  assert.equal(prerelease.probe().available, false);
  assert.equal(prerelease.probe().unavailableReason, "unsupported_version");

  const good = new PiCliDriver({
    probeDeps: {
      platform: "linux",
      env: { PATH: "/mock/bin" },
      existsSyncFn: (p) => p === "/mock/bin/pi",
      execFileSyncFn: (() => "1.6.1\n") as unknown as typeof import("node:child_process").execFileSync,
    },
  });
  assert.deepEqual(good.probe(), { available: true, version: "1.6.1" });
});

test("formatPiOarModelLabel renders canonical Model · Provider labels", () => {
  assert.equal(
    formatPiOarModelLabel({
      id: "anthropic/claude-sonnet-4-5",
      displayName: "Claude Sonnet 4.5",
      provider: { id: "anthropic", displayName: "Anthropic" },
    } as ModelEntry),
    "Claude Sonnet 4.5 · Anthropic",
  );
  assert.equal(
    formatPiOarModelLabel({
      id: "deepseek/deepseek-chat",
      displayName: "DeepSeek Chat",
      provider: { id: "deepseek" },
    } as ModelEntry),
    "DeepSeek Chat · DeepSeek",
  );
});

test("detectPiCliModelSourceViaOar lists models, efforts, and default via OAR RPC and maps installation errors", async () => {
  const listed: ListModelsResult = {
    kind: "ok",
    models: [
      {
        id: "anthropic/claude-sonnet-4-5",
        displayName: "Claude Sonnet 4.5",
        provider: { id: "anthropic", displayName: "Anthropic" },
        effortLevels: ["off", "low", "medium", "high"],
        default: true,
      },
      {
        id: "deepseek/deepseek-chat",
        displayName: "DeepSeek Chat",
        provider: { id: "deepseek" },
      },
    ],
  };
  const driver = new PiCliDriver({
    readInstallation: async () => AVAILABLE_PI,
    listModels: async () => listed,
  });
  const outcome = await driver.detectModels();
  assert.equal(outcome.kind, "live");
  if (outcome.kind !== "live") assert.fail("expected live outcome");
  assert.equal(outcome.value.default, "anthropic/claude-sonnet-4-5");
  assert.deepEqual(outcome.value.models, [
    {
      id: "anthropic/claude-sonnet-4-5",
      label: "Claude Sonnet 4.5 · Anthropic",
      supportedReasoningEfforts: ["off", "low", "medium", "high"],
      verified: "launchable",
    },
    {
      id: "deepseek/deepseek-chat",
      label: "DeepSeek Chat · DeepSeek",
      verified: "launchable",
    },
  ]);

  assert.deepEqual(
    await detectPiCliModelSourceViaOar(async () => listed, 5_000, async () => ({ kind: "not_found" })),
    { kind: "error", retryable: true, code: "runtime_not_found" },
  );
  assert.deepEqual(
    await detectPiCliModelSourceViaOar(async () => listed, 5_000, async () => ({
      kind: "unsupported",
      code: "version_unsupported",
      via: "executable",
      command: "/usr/local/bin/pi",
      reason: "too old",
      installedVersion: "1.2.0",
      requiredVersion: "1.4.0",
    })),
    { kind: "error", retryable: true, code: "protocol_unsupported" },
  );
  assert.deepEqual(
    await detectPiCliModelSourceViaOar(async () => listed, 5_000, async () => ({
      kind: "unsupported",
      code: "unrecognized_executable",
      via: "executable",
      command: "/usr/local/bin/pi",
      reason: "not pi",
    })),
    { kind: "error", retryable: true, code: "detect_failed" },
  );
  assert.deepEqual(
    await detectPiCliModelSourceViaOar(async () => ({ kind: "unauthenticated", detail: "no creds" }), 5_000, async () => AVAILABLE_PI),
    { kind: "error", retryable: true, code: "runtime_not_authenticated" },
  );
});

test("PiCliDriver buildSystemPrompt builds Raft CLI standing instructions", () => {
  const driver = new PiCliDriver();
  const prompt = String(driver.buildSystemPrompt({
    name: "pi-agent",
    displayName: "Pi Agent",
    description: null,
    model: "anthropic/claude-sonnet-4-5",
    runtime: "pi",
    reasoningEffort: null,
    envVars: null,
    sessionId: null,
    serverUrl: "https://raft.example.com",
    authToken: "",
  } as AgentConfig, "agent-1"));
  assert.match(prompt, /raft message send/);
});
