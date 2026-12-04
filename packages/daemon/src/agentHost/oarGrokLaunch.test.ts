import assert from "node:assert/strict";
import type { AgentConfig } from "@botiverse/raft-shared";
import type { SpawnContext } from "../drivers/types";
import {
  grokOarLaunch,
  isGrokNpmWindowsWrapper,
  isOarProbeTimeoutError,
  launchEnvOverlay,
  resolveGrokOarInstallation,
  resolveWindowsGrokHomeFromEnv,
} from "./oarGrokLaunch";

const ctx = (overrides: Partial<AgentConfig> = {}): SpawnContext => ({
  agentId: "agent-1",
  config: {
    name: "g", displayName: null, description: null, model: "grok-4.5", runtime: "grok", reasoningEffort: "high",
    envVars: null, sessionId: null, serverUrl: "http://localhost:3001", authToken: "", ...overrides,
  },
  standingPrompt: "standing instructions",
  prompt: "first input",
  workingDirectory: "/work/agent-1",
  slockCliPath: "/bin/raft",
  daemonApiKey: "sk_machine_test",
});

test("the launch environment becomes an overlay that leaves the runtime exactly the launch environment", () => {
  const overlay = launchEnvOverlay({ PATH: "/bin", NO_COLOR: "1" }, { PATH: "/usr/bin", SLOCK_API_KEY: "secret", HOME: "/h" });
  assert.deepEqual(overlay, { PATH: "/bin", NO_COLOR: "1", SLOCK_API_KEY: null, HOME: null });
});

test("a grok launch: the driver's executable, standing prompt, model, effort and resume; busy deliveries wait for the turn end", () => {
  const launch = grokOarLaunch(ctx(), { command: "/opt/grok", env: { PATH: "/bin" }, model: "grok-4.5", reasoningEffort: "high", resumeSessionId: "grok-session-1" }, {}, "linux");
  assert.deepEqual(launch, {
    runtimeId: "grok",
    installation: { kind: "available", via: "executable", command: "/opt/grok" },
    options: {
      cwd: "/work/agent-1",
      env: { PATH: "/bin" },
      systemPrompt: "standing instructions",
      model: "grok-4.5",
      effort: "high",
      resume: "grok-session-1",
      endTurnProcessesOnAbort: true,
    },
    busyDelivery: "now",
  });
  const winLaunch = grokOarLaunch(ctx(), { command: "C:\\Tools\\grok.exe", env: { PATH: "C:\\Tools" }, resumeSessionId: "grok-session-1" }, {}, "win32");
  assert.equal(winLaunch.newSessionOnResumeNotFound, true);
  assert.equal(winLaunch.newSessionOnResumeConfirmedElsewhere, true);
  const fresh = grokOarLaunch(ctx({ model: "default" }), { command: "/opt/grok", env: {} }, {});
  assert.equal(fresh.options.resume, undefined);
  assert.equal(fresh.options.model, undefined);
  assert.equal(fresh.options.effort, undefined);
  assert.equal(fresh.options.endTurnProcessesOnAbort, true, "a Stop ends the turn's processes on a fresh session too");
});

test("OAR upgrade check: OAR's grok no longer refuses endTurnProcessesOnAbort (OAR 0.99, #733)", async () => {
  const { grokRuntime } = await import("@botiverse/oar/runtimes/grok");
  const { oarInstalledSessionCapabilities } = await import("../oarLoader");
  const caps = oarInstalledSessionCapabilities(grokRuntime, { kind: "available", via: "executable", command: "/opt/grok" });
  assert.equal(caps.refusedSessionOptions?.endTurnProcessesOnAbort, undefined);
});

test("a grok launch attaches managed MCP as a session MCP server, given again on resume; none without it (#oar-raft:#8)", () => {
  const managedMcp = { name: "rmAbc123", url: "http://127.0.0.1:4100/mcp/grok-token", endpointUrl: "http://127.0.0.1:4100/mcp", token: "grok-token" };
  const launch = grokOarLaunch(ctx(), { command: "/opt/grok", env: { PATH: "/bin" }, resumeSessionId: "grok-session-1", managedMcp }, {});
  assert.deepEqual(launch.options.mcpServers, [
    { name: "rmAbc123", type: "http", url: "http://127.0.0.1:4100/mcp", headers: { Authorization: "Bearer grok-token" } },
  ]);
  assert.equal(launch.options.resume, "grok-session-1");
  assert.equal(JSON.stringify(launch.options.env).includes("grok-token"), false);
  assert.equal(launch.options.systemPrompt?.includes("grok-token"), false);
  assert.equal("mcpServers" in grokOarLaunch(ctx(), { command: "/opt/grok", env: {}, managedMcp: null }, {}).options, false);
  assert.equal("mcpServers" in grokOarLaunch(ctx(), { command: "/opt/grok", env: {} }, {}).options, false);
});

test("an interject that timed out counts as delivered only when grok echoed it with this input's id (#oar-raft:#4)", async () => {
  const { interjectionEchoed } = await import("./oarAgentHost");
  const frame = (type: string, native: unknown) => ({ kind: "frame", seq: 1, body: { type, native, events: [] } });
  const session = (records: unknown[]) => ({ records: () => records }) as unknown as Parameters<typeof interjectionEchoed>[0];
  const id = "5f0c1d1e-0000-4000-8000-000000000001";
  assert.equal(interjectionEchoed(session([frame("_x.ai/session/interjection", { params: { interjectionId: id, text: "hi" } })]), id), true);
  assert.equal(interjectionEchoed(session([frame("_x.ai/session/interjection", { params: { interjectionId: "another" } })]), id), false);
  assert.equal(interjectionEchoed(session([frame("_x.ai/interject", { params: { interjectionId: id } })]), id), false);
  assert.equal(interjectionEchoed(session([]), id), false);
});

const NPM_EXTENSIONLESS_GROK_CMD = [
  "@ECHO off",
  "GOTO start",
  ":find_dp0",
  "SET dp0=%~dp0",
  "EXIT /b",
  ":start",
  "SETLOCAL",
  "CALL :find_dp0",
  'IF EXIST "%dp0%\\node.exe" (',
  '  SET "_prog=%dp0%\\node.exe"',
  ") ELSE (",
  '  SET "_prog=node"',
  ")",
  'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@xai-official\\grok\\bin\\grok" %*',
].join("\r\n");

test("Windows (#proj-raft-computer:#152): npm extensionless grok.cmd resolves to the agent's own GROK_HOME\\bin\\grok.exe when unpacked", async () => {
  const shim = "C:\\Users\\alice\\AppData\\Roaming\\npm\\grok.cmd";
  const agentGrokHome = "D:\\agent-grok-home";
  const expectedExe = "D:\\agent-grok-home\\bin\\grok.exe";
  const daemonGrokHome = "C:\\daemon-grok-home";
  assert.equal(isGrokNpmWindowsWrapper(shim, () => NPM_EXTENSIONLESS_GROK_CMD), true);
  const resolved = await resolveGrokOarInstallation(
    { GROK_HOME: agentGrokHome, USERPROFILE: "C:\\Users\\alice" },
    "D:\\work\\agent-1",
    {
      platform: "win32",
      inheritedEnv: { GROK_HOME: daemonGrokHome, USERPROFILE: "C:\\Users\\daemon" },
      readInstallation: async () => ({ kind: "available", via: "executable", command: shim, version: "grok 1.0.92" }),
      readFileSyncFn: (filePath) => {
        assert.equal(filePath, shim);
        return NPM_EXTENSIONLESS_GROK_CMD;
      },
      existsSyncFn: (filePath) => filePath === expectedExe || filePath === `${daemonGrokHome}\\bin\\grok.exe`,
    },
  );
  assert.deepEqual(resolved, { command: expectedExe, version: "grok 1.0.92", windowsColdUnpack: false });
});

test("Windows (#proj-raft-computer:#152): native grok.exe on user PATH is launched verbatim even if GROK_HOME\\bin\\grok.exe also exists", async () => {
  const userNativeExe = "C:\\Tools\\custom-grok\\grok.exe";
  const grokHomeExe = "C:\\Users\\alice\\.grok\\bin\\grok.exe";
  assert.equal(isGrokNpmWindowsWrapper(userNativeExe, () => { throw new Error("should not read .exe"); }), false);
  const resolved = await resolveGrokOarInstallation(
    { USERPROFILE: "C:\\Users\\alice" },
    "C:\\work\\agent-1",
    {
      platform: "win32",
      readInstallation: async () => ({ kind: "available", via: "executable", command: userNativeExe, version: "grok 1.0.95" }),
      existsSyncFn: (filePath) => filePath === userNativeExe || filePath === grokHomeExe,
      readFileSyncFn: () => { throw new Error("must not read native .exe as shim"); },
    },
  );
  assert.deepEqual(resolved, { command: userNativeExe, version: "grok 1.0.95", windowsColdUnpack: false });
});

test("Windows (#proj-raft-computer:#152): empty GROK_HOME stays on OAR wrapper path (including 15s probe timeout handoff to 60s initialize)", async () => {
  const shim = "C:\\Users\\alice\\AppData\\Roaming\\npm\\grok.cmd";
  // 1) Empty string GROK_HOME falls back to the agent's USERPROFILE\.grok, and missing grok.exe stays on OAR's wrapper.
  assert.equal(
    resolveWindowsGrokHomeFromEnv({ GROK_HOME: "   ", USERPROFILE: "C:\\Users\\alice" }, "C:\\work"),
    "C:\\Users\\alice\\.grok",
  );
  const coldAvailable = await resolveGrokOarInstallation(
    { GROK_HOME: "", USERPROFILE: "C:\\Users\\alice" },
    "C:\\work\\agent-1",
    {
      platform: "win32",
      readInstallation: async () => ({ kind: "available", via: "executable", command: shim, version: "grok 1.0.92" }),
      readFileSyncFn: () => NPM_EXTENSIONLESS_GROK_CMD,
      existsSyncFn: () => false,
    },
  );
  assert.deepEqual(coldAvailable, { command: shim, version: "grok 1.0.92", windowsColdUnpack: true });
  const coldLaunch = grokOarLaunch(ctx(), { command: coldAvailable.command, env: {}, windowsColdUnpack: coldAvailable.windowsColdUnpack }, {}, "win32");
  assert.equal(coldLaunch.windowsGrokColdUnpack, true);

  // 2) Cold GROK_HOME directory where OAR's 15s installation() probe timed out unpacking: pass wrapper straight to OAR for 60s open.
  // OAR's processFailure attaches ProcessDiagnostics with numeric timeoutMs as error.cause; plain errors whose text mentions "timed out" do not match.
  const oarProbeTimeout = new Error("Failed to run grok.cmd agent stdio --help: timeout after 15000 ms", { cause: { exitCode: null, signal: "SIGTERM", timeoutMs: 15000, stderr: "" } });
  assert.equal(isOarProbeTimeoutError(oarProbeTimeout), true);
  assert.equal(isOarProbeTimeoutError(new Error("unrelated message saying timed out")), false);
  const coldTimedOut = await resolveGrokOarInstallation(
    { GROK_HOME: "C:\\empty-grok-home", USERPROFILE: "C:\\Users\\alice" },
    "C:\\work\\agent-1",
    {
      platform: "win32",
      readInstallation: async () => { throw oarProbeTimeout; },
      lookupOnPath: async () => shim,
      readFileSyncFn: () => NPM_EXTENSIONLESS_GROK_CMD,
      existsSyncFn: () => false,
    },
  );
  assert.deepEqual(coldTimedOut, { command: shim, windowsColdUnpack: true });
});

test("Windows (#proj-raft-computer:#152): paths with spaces resolve cleanly", async () => {
  const shim = "C:\\Program Files\\Node Tools\\npm global\\grok.cmd";
  const agentGrokHome = "C:\\Users\\Jane Doe\\My Grok Home";
  const expectedExe = "C:\\Users\\Jane Doe\\My Grok Home\\bin\\grok.exe";
  const resolved = await resolveGrokOarInstallation(
    { GROK_HOME: agentGrokHome, USERPROFILE: "C:\\Users\\Jane Doe" },
    "C:\\Users\\Jane Doe\\My Workspace",
    {
      platform: "win32",
      readInstallation: async () => ({ kind: "available", via: "executable", command: shim, version: "grok 1.0.92" }),
      readFileSyncFn: (filePath) => {
        assert.equal(filePath, shim);
        return NPM_EXTENSIONLESS_GROK_CMD;
      },
      existsSyncFn: (filePath) => filePath === expectedExe,
    },
  );
  assert.deepEqual(resolved, { command: expectedExe, version: "grok 1.0.92", windowsColdUnpack: false });
});

test("Windows (#proj-raft-computer:#152): paths with Chinese characters resolve cleanly", async () => {
  const shim = "C:\\用户\\张三\\AppData\\Roaming\\npm\\grok.cmd";
  const agentGrokHome = "D:\\工作区\\测试 目录\\grok主目录";
  const expectedExe = "D:\\工作区\\测试 目录\\grok主目录\\bin\\grok.exe";
  const resolved = await resolveGrokOarInstallation(
    { GROK_HOME: agentGrokHome, USERPROFILE: "C:\\用户\\张三" },
    "D:\\工作区\\测试 目录",
    {
      platform: "win32",
      readInstallation: async () => ({ kind: "available", via: "executable", command: shim, version: "grok 1.0.92" }),
      readFileSyncFn: (filePath) => {
        assert.equal(filePath, shim);
        return NPM_EXTENSIONLESS_GROK_CMD;
      },
      existsSyncFn: (filePath) => filePath === expectedExe,
    },
  );
  assert.deepEqual(resolved, { command: expectedExe, version: "grok 1.0.92", windowsColdUnpack: false });
});

test("Windows (#proj-raft-computer:#152): agent case-variant env overrides daemon GROK_HOME, missing agent home never leaks daemon os.homedir(), pnpm & custom .cmd and bare OAR_GROK_BIN", async () => {
  const shim = "C:\\Users\\alice\\AppData\\Roaming\\npm\\grok.cmd";
  // 1) Daemon sets uppercase GROK_HOME, agent appends lowercase grok_home -> agent wins in both resolution and overlay.
  const collisionEnv = { GROK_HOME: "C:\\daemon-grok-home", grok_home: "D:\\agent-grok-home", USERPROFILE: "C:\\Users\\alice" };
  assert.equal(resolveWindowsGrokHomeFromEnv(collisionEnv, "D:\\work"), "D:\\agent-grok-home");
  assert.deepEqual(
    launchEnvOverlay(collisionEnv, { GROK_HOME: "C:\\daemon-grok-home" }, "win32"),
    { grok_home: "D:\\agent-grok-home", USERPROFILE: "C:\\Users\\alice" },
  );

  // 2) Agent env omits GROK_HOME and USERPROFILE -> never leaks daemon os.homedir(), stays on OAR wrapper path.
  assert.equal(resolveWindowsGrokHomeFromEnv({ HOME: "/c/Users/gitbash" }, "C:\\work"), null);
  const noHome = await resolveGrokOarInstallation(
    {},
    "C:\\work",
    {
      platform: "win32",
      readInstallation: async () => ({ kind: "available", via: "executable", command: shim, version: "grok 1.0.92" }),
      readFileSyncFn: () => NPM_EXTENSIONLESS_GROK_CMD,
      existsSyncFn: () => true,
    },
  );
  assert.deepEqual(noHome, { command: shim, version: "grok 1.0.92", windowsColdUnpack: true });

  // 3) pnpm .cmd wrapper for @xai-official/grok resolves to unpacked grok.exe.
  const pnpmShim = "C:\\Users\\alice\\AppData\\Local\\pnpm\\grok.cmd";
  const pnpmBody = '@ECHO off\r\n"%~dp0\\global\\5\\node_modules\\@xai-official\\grok\\bin\\grok-bootstrap.js" %*\r\n';
  const pnpmResolved = await resolveGrokOarInstallation(
    { grok_home: "D:\\pnpm-grok" },
    "D:\\work",
    {
      platform: "win32",
      readInstallation: async () => ({ kind: "available", via: "executable", command: pnpmShim, version: "grok 1.0.92" }),
      readFileSyncFn: () => pnpmBody,
      existsSyncFn: (filePath) => filePath === "D:\\pnpm-grok\\bin\\grok.exe",
    },
  );
  assert.deepEqual(pnpmResolved, { command: "D:\\pnpm-grok\\bin\\grok.exe", version: "grok 1.0.92", windowsColdUnpack: false });

  // 4) Custom non-npm .cmd wrapper stays verbatim with windowsColdUnpack: false.
  const customShim = "C:\\Tools\\custom-grok.cmd";
  const customResolved = await resolveGrokOarInstallation(
    { GROK_HOME: "D:\\agent-grok-home" },
    "D:\\work",
    {
      platform: "win32",
      readInstallation: async () => ({ kind: "available", via: "executable", command: customShim, version: "grok 1.0.92" }),
      readFileSyncFn: () => '@echo off\r\n"C:\\Tools\\my-grok.exe" %*\r\n',
      existsSyncFn: () => true,
    },
  );
  assert.deepEqual(customResolved, { command: customShim, version: "grok 1.0.92", windowsColdUnpack: false });

  // 5) Bare OAR_GROK_BIN on probe timeout resolves through PATH before checking npm wrapper.
  const lookedUp: string[] = [];
  const barePinnedTimeout = await resolveGrokOarInstallation(
    { OAR_GROK_BIN: "grok-custom.cmd", GROK_HOME: "C:\\empty-grok-home" },
    "C:\\work",
    {
      platform: "win32",
      readInstallation: async () => { throw new Error("Failed to run grok-custom.cmd", { cause: { timeoutMs: 15000 } }); },
      lookupOnPath: async (_env, cmd) => {
        lookedUp.push(cmd ?? "");
        return "C:\\Users\\alice\\AppData\\Roaming\\npm\\grok-custom.cmd";
      },
      readFileSyncFn: () => NPM_EXTENSIONLESS_GROK_CMD,
      existsSyncFn: () => false,
    },
  );
  assert.deepEqual(lookedUp, ["grok-custom.cmd"]);
  assert.deepEqual(barePinnedTimeout, { command: "C:\\Users\\alice\\AppData\\Roaming\\npm\\grok-custom.cmd", windowsColdUnpack: true });
});
