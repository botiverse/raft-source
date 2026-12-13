import assert from "node:assert/strict";
import { RUNTIME_RAFT_CAPABILITIES_BY_HOST } from "@botiverse/raft-shared";
import { OAR_HOSTED_RUNTIMES } from "./agentHost/oarAgentHost";
import { getDriver, registeredRuntimeIds } from "./drivers/index";
import { oarRuntimeHostCapabilities, runtimeCapabilityReport, type OarHostFacts } from "./runtimeCapabilityReport";

const linuxOar: OarHostFacts = {
  oarHostEnabled: true,
  platform: "linux",
  cursorSdkAvailable: true,
  piRpcAvailable: true,
  kimiNativeSupportedTarget: true,
  kimiNativeReady: true,
};
const oarOff: OarHostFacts = { ...linuxOar, oarHostEnabled: false };

test("OAR host disabled: no runtime reports an oar route, and OAR-only runtimes report nothing", () => {
  const runtimes = registeredRuntimeIds();
  const report = runtimeCapabilityReport({ runtimes, runtimeVersions: {}, oarHost: oarOff });
  assert.deepEqual(oarRuntimeHostCapabilities(oarOff), []);
  for (const [runtimeId, hosts] of Object.entries(report)) assert.equal(hosts.oar, undefined, runtimeId);
  for (const runtimeId of runtimes) {
    if (getDriver(runtimeId).oarOnly) assert.equal(report[runtimeId], undefined, runtimeId);
    else assert.ok(report[runtimeId]?.legacy, runtimeId);
  }
});

test("an OAR-only runtime (Codex, Pi, Qwen, Qoder, DSH) reports only oar", () => {
  const report = runtimeCapabilityReport({ runtimes: ["qwen", "qoder", "dsh", "codex", "pi"], runtimeVersions: {}, oarHost: linuxOar });
  for (const runtimeId of ["qwen", "qoder", "dsh", "codex", "pi"]) {
    assert.deepEqual(Object.keys(report[runtimeId] ?? {}), ["oar"], runtimeId);
  }
  assert.equal(report.qwen?.oar?.midTurnSteering, false);
  assert.equal(report.dsh?.oar?.compactionReported, true);
  assert.equal(report.pi?.oar?.compactionReported, true);
});

test("only runtimes of the frame are reported, with internal copied from the shared table", () => {
  const report = runtimeCapabilityReport({ runtimes: ["claude", "builtin"], runtimeVersions: {}, oarHost: linuxOar });
  assert.deepEqual(Object.keys(report).sort(), ["builtin", "claude"]);
  assert.deepEqual(Object.keys(report.builtin!), ["legacy"]);
  assert.deepEqual(report.claude?.legacy?.internal, RUNTIME_RAFT_CAPABILITIES_BY_HOST.claude?.legacy?.internal);
  assert.deepEqual(report.claude?.oar?.internal, RUNTIME_RAFT_CAPABILITIES_BY_HOST.claude?.oar?.internal);
});

test("OpenCode below the OAR version threshold reports only legacy; at it, both", () => {
  const old = runtimeCapabilityReport({ runtimes: ["opencode"], runtimeVersions: { opencode: "1.18.29" }, oarHost: linuxOar });
  assert.deepEqual(Object.keys(old.opencode!), ["legacy"]);
  const unknown = runtimeCapabilityReport({ runtimes: ["opencode"], runtimeVersions: {}, oarHost: linuxOar });
  assert.deepEqual(Object.keys(unknown.opencode!), ["legacy"]);
  const current = runtimeCapabilityReport({ runtimes: ["opencode"], runtimeVersions: { opencode: "2.0.30" }, oarHost: linuxOar });
  assert.deepEqual(current.opencode, {
    legacy: { midTurnSteering: false, subagents: false, compactionReported: false, internal: RUNTIME_RAFT_CAPABILITIES_BY_HOST.opencode?.legacy?.internal },
    oar: { midTurnSteering: true, subagents: false, compactionReported: false, internal: RUNTIME_RAFT_CAPABILITIES_BY_HOST.opencode?.oar?.internal },
  });
});

test("an oar route needs the same runtime-host:oar:<id> capability the frame advertises", () => {
  const noSdk = runtimeCapabilityReport({ runtimes: ["cursor", "pi"], runtimeVersions: {}, oarHost: { ...linuxOar, cursorSdkAvailable: false, piRpcAvailable: false } });
  assert.equal(noSdk.cursor?.oar, undefined);
  assert.equal(noSdk.pi?.oar, undefined);
  const withSdk = runtimeCapabilityReport({ runtimes: ["cursor", "pi"], runtimeVersions: {}, oarHost: linuxOar });
  assert.ok(withSdk.cursor?.oar);
  assert.ok(withSdk.pi?.oar);
  // On Windows the OAR host runs OAR CI-verified runtimes (including Grok behind win32 cap; Cursor stays Linux-only).
  const winFacts: OarHostFacts = { ...linuxOar, platform: "win32", cursorSdkAvailable: false };
  const winCaps = oarRuntimeHostCapabilities(winFacts);
  assert.equal(winCaps.includes("runtime-host:oar:grok"), false);
  assert.equal(winCaps.includes("runtime-host:oar:grok:win32"), true);
  assert.equal(winCaps.includes("runtime-host:oar:opencode"), false);
  assert.equal(winCaps.includes("runtime-host:oar:opencode:win32"), true);
  assert.equal(winCaps.includes("runtime-host:oar:claude"), true);
  assert.equal(winCaps.includes("runtime-host:oar:pi"), true);
  assert.equal(winCaps.includes("runtime-host:oar:kimi"), true);
  // Before the pinned native kimi binary is installed, `runtime-host:oar:kimi` IS advertised on supported targets
  // (so the flag can trigger install on first start), while `runtimeCapabilities["kimi-sdk"].oar` stays omitted (#oar-raft:#65/#66).
  const kimiUnreadyCaps = oarRuntimeHostCapabilities({ ...linuxOar, kimiNativeSupportedTarget: true, kimiNativeReady: false });
  assert.equal(kimiUnreadyCaps.includes("runtime-host:oar:kimi"), true);
  const kimiUnready = runtimeCapabilityReport({ runtimes: ["kimi-sdk"], runtimeVersions: {}, oarHost: { ...linuxOar, kimiNativeSupportedTarget: true, kimiNativeReady: false } });
  assert.equal(kimiUnready["kimi-sdk"]?.oar, undefined);
  assert.ok(kimiUnready["kimi-sdk"]?.legacy);
  const kimiReady = runtimeCapabilityReport({ runtimes: ["kimi-sdk"], runtimeVersions: {}, oarHost: linuxOar });
  assert.deepEqual(kimiReady["kimi-sdk"]?.oar, {
    midTurnSteering: true,
    subagents: true,
    compactionReported: true,
    internal: RUNTIME_RAFT_CAPABILITIES_BY_HOST["kimi-sdk"]?.oar?.internal,
  });
  const win = runtimeCapabilityReport({ runtimes: registeredRuntimeIds(), runtimeVersions: { opencode: "2.0.30", grok: "grok 1.0.92" }, oarHost: winFacts });
  assert.deepEqual(
    Object.entries(win).filter(([, hosts]) => hosts.oar).map(([id]) => id).sort(),
    ["antigravity", "claude", "codex", "dsh", "grok", "kimi-sdk", "opencode", "pi", "qoder", "qwen"],
  );
  for (const runtimeId of Object.keys(win)) assert.ok(OAR_HOSTED_RUNTIMES.has(runtimeId) || !win[runtimeId]!.oar);
});

test("#116 a Linux SEA advertises runtime-host:oar:cursor before the pinned Cursor SDK is installed, and claims Cursor's oar route only once it is verified", () => {
  const seaUnready: OarHostFacts = { ...linuxOar, cursorSdkAvailable: false, cursorSdkAdvertised: true };
  assert.equal(oarRuntimeHostCapabilities(seaUnready).includes("runtime-host:oar:cursor"), true, "so the server flag can route the start that installs it");
  const unready = runtimeCapabilityReport({ runtimes: ["cursor"], runtimeVersions: {}, oarHost: seaUnready });
  assert.equal(unready.cursor?.oar, undefined);
  assert.ok(unready.cursor?.legacy, "the Cursor CLI driver still runs it");

  const ready = runtimeCapabilityReport({ runtimes: ["cursor"], runtimeVersions: {}, oarHost: { ...seaUnready, cursorSdkAvailable: true } });
  assert.ok(ready.cursor?.oar);

  // macOS / Windows SEAs: not advertised at all (the installer refuses there).
  const seaMac: OarHostFacts = { ...linuxOar, platform: "darwin", cursorSdkAvailable: false, cursorSdkAdvertised: false };
  assert.equal(oarRuntimeHostCapabilities(seaMac).includes("runtime-host:oar:cursor"), false);
});
