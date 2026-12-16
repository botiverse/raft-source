import type { AvailableInstallation, ExecutableInstallation, ProviderAuthFacade, Runtime, Session, SessionOptions } from "@botiverse/oar";
import { installedSessionCapabilities } from "@botiverse/oar/capabilities";
import type { CodexRealtimeSession } from "@botiverse/oar/runtimes/codex";
import type { OpencodeProviderAuth, OpencodeProviderAuthOptions } from "@botiverse/oar/runtimes/opencode";
import type { PiDurableRuntimeOptions } from "@botiverse/oar/pi-durable";
import type { PiCliProviderAuth } from "@botiverse/oar/runtimes/pi";
import type { QwenProviderAuth, QwenProviderAuthOptions } from "@botiverse/oar/runtimes/qwen";
import type { RuntimeAccountUsageProvider } from "@botiverse/raft-shared";
import { pathToFileURL } from "node:url";
import { resolveSelfExec } from "@botiverse/raft-shared/src/selfExec";
import { CURSOR_CHILD_MODE } from "./cursorChildArgv";
import { seaDetected } from "./drivers/nodeHostLaunch";
import { currentSelfExecHost } from "./runtimeDetectionRound";
import { cursorSdkStatus, cursorSdkSupportedTarget, isCursorSdkReady, type CursorSdkResolution } from "./runtimeNative/cursorSdk";
import { CURSOR_SDK_MIN_NODE } from "./runtimeNative/cursorSdkPins";

/**
 * Loads one OAR runtime on first use, never OAR's root entry: the root loads
 * every runtime OAR supports (~49 MB of heap), while each runtime entry is
 * 1-2.4 MB and loads the ACP SDK only when it actually needs it (opening a
 * session or listing models for an ACP runtime, reading Grok's usage). The
 * daemon uses OAR for account-usage reads and the opencode and claude model listings, so
 * a machine only pays for the runtimes it reads. Import OAR's values only
 * through this module; type imports are free. The two static subpath exceptions
 * are `@botiverse/oar/capabilities` (OAR 0.123, lightweight capability merger)
 * and `@botiverse/oar/runtimes/codex/installation-candidates` (OAR 0.101,
 * synchronous list of Codex install locations for drivers/codex.ts), neither of
 * which loads any runtime adapter or native SDK (oarLoader.test.ts source guard).
 */
/** The runtimes with no legacy driver, which only the OAR host runs (drivers/oarOnly.ts). */
export type OarOnlyRuntimeId = "qwen" | "qoder" | "dsh" | "bottega" | "muse" | "devin" | "minimax-code";

type OarRuntimeId = RuntimeAccountUsageProvider | "antigravity" | "cursor" | "opencode" | "pi" | OarOnlyRuntimeId;

/**
 * The Cursor SDK (`@cursor/sdk`, OAR's optional peer, pinned by OAR to
 * 1.5.3): a daemon dependency, so npm and Electron installs of the Computer
 * ship it with its native companion (`@cursor/sdk-<platform>-<arch>`). The
 * daemon never imports it: OAR runs it in a Node child per session
 * (`execution: "subprocess"`), which imports it from the file URL resolved
 * here. tsdown keeps it external. The Computer's single-file (SEA) build has
 * no node_modules: on Linux it installs the same pinned SDK from npm into the
 * Computer home on first use (runtimeNative/cursorSdk.ts) and OAR starts the
 * child as the binary's own `__cursor-child` (daemon/src/agentHost/README.md,
 * "cursor").
 */
const CURSOR_SDK_PACKAGE = "@cursor/sdk";

/** The Cursor SDK's entry as a file URL, for OAR's child to import; throws when it is not installed. */
export function cursorSdkModule(): string {
  return import.meta.resolve(CURSOR_SDK_PACKAGE);
}

/**
 * Whether this daemon is the single-executable Computer (SEA): undefined when
 * it can't tell. The Cursor SDK paths outside this module read it through
 * here, so they need no edge into the drivers (host shape only).
 */
export function singleExecutableHost(): boolean | undefined {
  return seaDetected();
}

/**
 * OAR's Cursor runtime options for this host. Outside a SEA: the SDK beside
 * the daemon, OAR's own `node -e` child. On a SEA: the verified install's
 * entry and the binary's own `__cursor-child`; throws when that install is
 * not verified ready, so a caller that skipped the `isCursorSdkReady()` gate
 * fails loudly rather than caching a runtime with no SDK behind it
 * (`loadOarRuntime` forgets a failed load).
 *
 * The child's command on Linux (the only SEA that runs the SDK) is
 * `/proc/self/exe`: the kernel resolves it at each exec to the image this
 * daemon runs, through any rename or replacement of the file since (a
 * Computer upgrade promotes a new binary under a running daemon). The runtime
 * is cached for the daemon's life, so a path resolved once would go stale,
 * and the child must be this build anyway: its `cursor-child.cjs` speaks this
 * daemon's OAR. Elsewhere the live path, resolved when the runtime loads.
 */
export function cursorRuntimeOptions(input: {
  sea?: boolean | undefined;
  platform?: NodeJS.Platform;
  status?: () => CursorSdkResolution;
} = {}): CursorRuntimeOptions {
  if (("sea" in input ? input.sea : seaDetected()) !== true) return { execution: "subprocess", sdkModule: cursorSdkModule() };
  const status = (input.status ?? cursorSdkStatus)();
  if (status.kind !== "available") throw new Error(`the Cursor SDK is not ready on this Computer (${status.cause})`);
  return { execution: "subprocess", sdkModule: pathToFileURL(status.entry).href, childProcess: seaCursorChildProcess(input.platform) };
}

/** The SEA's Cursor child command (see cursorRuntimeOptions); the bundle smoke starts the child the same way. */
export function seaCursorChildProcess(platform: NodeJS.Platform = process.platform): { command: string; args: string[] } {
  if (platform === "linux") return { command: "/proc/self/exe", args: [CURSOR_CHILD_MODE] };
  const { command, args } = resolveSelfExec([CURSOR_CHILD_MODE], currentSelfExecHost());
  return { command, args };
}

type CursorRuntimeOptions = { execution: "subprocess"; sdkModule: string; childProcess?: { command: string; args: string[] } };

/**
 * Whether this daemon can run Cursor through the SDK right now
 * (#oar-raft:#10): Linux only, on a Node the SDK supports, and
 * - outside a SEA: where `@cursor/sdk` resolves (resolving loads nothing);
 * - on a SEA: where the pinned install is verified (`isCursorSdkReady()`).
 * Synchronous. Every SEA caller of the Cursor runtime is gated on this before
 * `loadOarRuntime("cursor")` (which caches per id).
 */
export function cursorSdkAvailable(input: {
  platform?: NodeJS.Platform;
  sea?: boolean | undefined;
  nodeVersion?: string;
  resolve?: (specifier: string) => string;
  sdkReady?: () => boolean;
} = {}): boolean {
  if ((input.platform ?? process.platform) !== "linux") return false;
  const [major = 0, minor = 0] = (input.nodeVersion ?? process.versions.node).split(".").map(Number);
  if (major < CURSOR_SDK_MIN_NODE[0] || (major === CURSOR_SDK_MIN_NODE[0] && minor < CURSOR_SDK_MIN_NODE[1])) return false;
  const sea = "sea" in input ? input.sea : seaDetected();
  // `undefined`: the SEA probe could not answer; neither path is assumed.
  if (sea === undefined) return false;
  if (sea) return (input.sdkReady ?? isCursorSdkReady)();
  const resolve = input.resolve ?? ((specifier: string) => import.meta.resolve(specifier));
  try {
    return Boolean(resolve(CURSOR_SDK_PACKAGE));
  } catch {
    return false;
  }
}

/**
 * Whether this daemon advertises `runtime-host:oar:cursor`: where the SDK is
 * available now, and on a SEA wherever the pinned install could be placed
 * (`cursorSdkSupportedTarget`: Linux x64/arm64, Node), before any download,
 * so the server flag can route the first start that installs it (as Kimi).
 * Whether the route is ready is `cursorSdkAvailable`.
 */
export function cursorSdkAdvertised(input: { sea?: boolean | undefined; supportedTarget?: () => boolean; available?: () => boolean } = {}): boolean {
  const sea = "sea" in input ? input.sea : seaDetected();
  if (sea === true) return (input.supportedTarget ?? cursorSdkSupportedTarget)();
  return (input.available ?? (() => cursorSdkAvailable({ sea })))();
}

/**
 * Whether this daemon can run Pi through OAR's subprocess RPC runtime
 * (#oar-raft:#48, #oar-raft:#64, #proj-runtime:#124, `runtime-host:oar:pi`):
 * OAR spawns the user-installed external `pi` CLI (`command: "pi"`), so it
 * runs on Linux, macOS, and Windows including single-file (SEA) and Electron
 * builds without resolving a bundled `rpc-entry` from `node_modules`.
 */
export function piRpcAvailable(_input: {
  platform?: NodeJS.Platform;
  sea?: boolean | undefined;
  electron?: boolean;
  resolve?: (specifier: string) => string;
} = {}): boolean {
  return true;
}

const LOADERS = {
  antigravity: async () => (await import("@botiverse/oar/runtimes/antigravity")).antigravityRuntime,
  claude: async () => (await import("@botiverse/oar/runtimes/claude")).claudeRuntime,
  codex: async () => (await import("@botiverse/oar/runtimes/codex")).codexRuntime,
  // OAR 0.101: the SDK in a Node child per session (and per sign-in or model
  // call), started from an empty environment: the child gets only what a
  // session's `env` gives it (oarCursorLaunch.ts `cursorChildEnv`) plus OAR's
  // native-companion variables. Never in the daemon's process.
  // On a SEA: the pinned install and the binary's `__cursor-child` (cursorRuntimeOptions).
  cursor: async () => (await import("@botiverse/oar/runtimes/cursor")).createCursorRuntime({ ...cursorRuntimeOptions(), envBase: "clean" }),
  kimi: async () => (await import("@botiverse/oar/runtimes/kimi")).kimiRuntime,
  grok: async () => (await import("@botiverse/oar/runtimes/grok")).grokRuntime,
  opencode: async () => (await import("@botiverse/oar/runtimes/opencode")).opencodeRuntime,
  // #proj-runtime:#124: user-installed external `pi` CLI in a subprocess per
  // session with workspace code execution disabled (#14773) so per-agent
  // PI_CODING_AGENT_DIR, HTTP proxies, and user extensions stay isolated.
  pi: async () => (await import("@botiverse/oar/runtimes/pi")).createPiRuntime({
    execution: "subprocess",
    command: "pi",
    projectTrusted: false,
    allowProjectPackageInstall: false,
  }),
  qwen: async () => (await import("@botiverse/oar/runtimes/qwen")).qwenRuntime,
  qoder: async () => (await import("@botiverse/oar/runtimes/qoder")).qoderRuntime,
  dsh: async () => (await import("@botiverse/oar/runtimes/dsh")).dshRuntime,
  // OAR 0.141: `bottega serve` over stdio, one process per session. On a
  // single-file Computer it runs the `bottega` on PATH (or npm's global bin),
  // never the optional `@botiverse/bottega` package (no Node to run it with).
  bottega: async () => (await import("@botiverse/oar/runtimes/bottega")).bottegaRuntime,
  // OAR 0.147: Meta Muse Code (`muse serve` over MSP stdio, one process per session).
  muse: async () => (await import("@botiverse/oar/runtimes/muse")).museRuntime,
  // OAR `devinRuntime` (`devin acp` over stdio, one process per session; #oar-raft:#105).
  devin: async () => (await import("@botiverse/oar/runtimes/devin")).devinRuntime,
  // OAR 0.150 community runtime (#oar-raft:#116): `mcode acp` over stdio, one
  // process per session. A community runtime is a factory on its own subpath,
  // not in OAR's `runtimes/*`; it is made once here and shared like the others.
  "minimax-code": async () => (await import("@botiverse/oar/community/minimax-code")).createMiniMaxCodeRuntime(),
} as const satisfies Record<OarRuntimeId, () => Promise<Runtime>>;

/**
 * The runtimes the bundle smoke (verifyBundledOarHost) cannot open a session
 * for, with why. Every other runtime the OAR host wires (LOADERS) is opened,
 * so a newly wired runtime is checked without anyone adding it to a list
 * (opencode was left out of a hand-written one and shipped a SEA that could
 * not load its session module, #proj-raft-computer:#151).
 */
const BUNDLE_SMOKE_SKIPPED: Partial<Record<OarRuntimeId, string>> = {
  // The SEA's Cursor child path (`__cursor-child`, OAR's spawn, IPC, the SDK
  // import from a file URL) is smoked against a fake SDK instead
  // (verifyBundledCursorChild); a session needs the real SDK's Agent.
  cursor: "a session needs the real @cursor/sdk, which a SEA only installs on a Cursor agent's first start; verifyBundledCursorChild smokes the child path with a fake SDK",
};

/** The OAR runtimes the bundle smoke opens a session for: every wired one not in BUNDLE_SMOKE_SKIPPED. */
export function bundledOarSessionRuntimeIds(): OarRuntimeId[] {
  return (Object.keys(LOADERS) as OarRuntimeId[]).filter((id) => !(id in BUNDLE_SMOKE_SKIPPED));
}

const loading = new Map<OarRuntimeId, Promise<Runtime>>();

export function loadOarRuntime(id: OarRuntimeId): Promise<Runtime> {
  let runtime = loading.get(id);
  if (!runtime) {
    runtime = LOADERS[id]();
    // A failed load is retried on the next call rather than cached.
    runtime.catch(() => { if (loading.get(id) === runtime) loading.delete(id); });
    loading.set(id, runtime);
  }
  return runtime;
}

/**
 * One native process per session, whatever OAR's `auto` would pick: a shared
 * process runs tools and plugins under its own HOME and environment, not the
 * agent's. In-process runtimes reject an explicit placement, so only
 * process-backed ones are pinned.
 */
export function pinIsolated(runtime: Runtime): Runtime {
  return runtime.execution === "process" ? runtime.withPlacement("isolated") : runtime;
}

const sessionRuntimes = new Map<OarRuntimeId, Promise<Runtime>>();

/** The runtime to open agent sessions on: `loadOarRuntime` pinned to one process per session. */
export function loadOarSessionRuntime(id: OarRuntimeId): Promise<Runtime> {
  let runtime = sessionRuntimes.get(id);
  if (!runtime) {
    runtime = loadOarRuntime(id).then(pinIsolated);
    runtime.catch(() => { if (sessionRuntimes.get(id) === runtime) sessionRuntimes.delete(id); });
    sessionRuntimes.set(id, runtime);
  }
  return runtime;
}

/** OAR's Pi Durable adapter over a Harness the caller opened and owns. */
export async function loadPiDurableRuntime(options: PiDurableRuntimeOptions): Promise<Runtime> {
  return (await import("@botiverse/oar/pi-durable")).createPiDurableRuntime(options);
}

/**
 * OAR 0.123.0's `installedSessionCapabilities(runtime, installation)` via the
 * lightweight `@botiverse/oar/capabilities` subpath (no runtime adapters or
 * native SDKs loaded). Merges the runtime's static `refusedSessionOptions` and
 * `manualCompaction` under what `runtime.sessionCapabilities(installation)`
 * declares for this installation.
 */
export { installedSessionCapabilities as oarInstalledSessionCapabilities };

/**
 * A runtime's provider settings facade (Qwen Code's `createQwenProviderAuth`:
 * list the providers, save one's API key). Each operation starts the
 * runtime's own process; creating the facade starts nothing.
 */
export interface OarProviderAuth {
  create(installation: ExecutableInstallation, options: QwenProviderAuthOptions): Promise<QwenProviderAuth>;
}

let qwenProviderAuthLoading: Promise<OarProviderAuth> | null = null;

/** Qwen Code's provider facade, from its runtime entry (never OAR's root), on first use. */
export function loadOarQwenProviderAuth(): Promise<OarProviderAuth> {
  if (!qwenProviderAuthLoading) {
    const loading = import("@botiverse/oar/runtimes/qwen").then(({ createQwenProviderAuth }) => ({ create: createQwenProviderAuth }));
    loading.catch(() => { if (qwenProviderAuthLoading === loading) qwenProviderAuthLoading = null; });
    qwenProviderAuthLoading = loading;
  }
  return qwenProviderAuthLoading;
}

/**
 * Pi's provider sign-ins (OAR's `createPiProviderAuth`, from the Pi runtime
 * entry, never OAR's root): a fresh facade per call, on the `auth.json` and
 * `models.json` given, so each read sees the file as it is now. In-process,
 * on every platform; it starts no process. The pi SDK it runs on is the one
 * the Pi driver already loads.
 */
export async function loadOarPiProviderAuth(paths: { authPath: string; modelsPath: string }): Promise<ProviderAuthFacade> {
  const { createPiProviderAuth } = await import("@botiverse/oar/runtimes/pi");
  return createPiProviderAuth(paths);
}

/**
 * External official Pi CLI provider sign-ins (OAR 0.151 `createPiCliProviderAuth`,
 * from the Pi runtime entry, never OAR's root; #proj-runtime:#163). Runs the
 * official `pi` CLI (`google-ai-ultra` OAuth on Linux/macOS, Pi >= 1.9.0);
 * Built-in Pi and Windows return an empty `loginProviders()` list.
 */
export async function loadOarPiCliProviderAuth(
  installation: AvailableInstallation,
  options?: { readonly env?: SessionOptions["env"] },
): Promise<PiCliProviderAuth> {
  const { createPiCliProviderAuth } = await import("@botiverse/oar/runtimes/pi");
  return createPiCliProviderAuth(installation, options);
}

/**
 * OpenCode 2's provider sign-ins (OAR 0.100 `createOpencodeProviderAuth`,
 * from the OpenCode runtime entry, never OAR's root) on the installation
 * given. Creating it starts `opencode serve` once to read OpenCode's
 * registry; OpenCode 1 is refused (`version_unsupported`).
 */
export async function loadOarOpencodeProviderAuth(installation: ExecutableInstallation, options: OpencodeProviderAuthOptions): Promise<OpencodeProviderAuth> {
  const { createOpencodeProviderAuth } = await import("@botiverse/oar/runtimes/opencode");
  return createOpencodeProviderAuth(installation, options);
}

/**
 * OAR 0.146.0 experimental Codex Realtime helper (`experimentalCodexRealtime`),
 * loaded lazily from `@botiverse/oar/runtimes/codex` (never OAR's root entry).
 */
export type OarCodexRealtimeAccessor = (session: Session) => CodexRealtimeSession | null;
let codexRealtimeLoading: Promise<OarCodexRealtimeAccessor> | null = null;

export function loadOarCodexRealtime(): Promise<OarCodexRealtimeAccessor> {
  if (!codexRealtimeLoading) {
    const loading = import("@botiverse/oar/runtimes/codex").then(({ experimentalCodexRealtime }) => experimentalCodexRealtime);
    loading.catch(() => { if (codexRealtimeLoading === loading) codexRealtimeLoading = null; });
    codexRealtimeLoading = loading;
  }
  return codexRealtimeLoading;
}

export type OarObserve = typeof import("@botiverse/oar/observe");
let observeLoading: Promise<OarObserve> | null = null;

/**
 * OAR's browser-safe observe entry (`observeStalls`, folds), on first use:
 * no runtime and no SDK, for the OAR agent host (agentHost/oarAgentHost.ts).
 */
export function loadOarObserve(): Promise<OarObserve> {
  if (!observeLoading) {
    const loading = import("@botiverse/oar/observe");
    loading.catch(() => { if (observeLoading === loading) observeLoading = null; });
    observeLoading = loading;
  }
  return observeLoading;
}

/**
 * The OAR host's modules as a launch reaches them, for every runtime the host
 * runs (antigravity, claude, codex, grok, kimi, and the OAR-only qwen, qoder, dsh, bottega and muse): the runtime entry, the observe
 * entry, and the session path (opened on an executable that does not exist,
 * so it fails at the spawn, after every module it needs was loaded),
 * Grok's sign-in module (OAR 0.99, loaded apart from its session), and
 * OpenCode's provider sign-in facade (OAR 0.100, loaded on creation). The
 * Computer's release smoke (`__verify-bundled-oar`) runs this on the
 * single-file binary, so a module missing from the bundle fails the build
 * rather than a user's first OAR-hosted agent. On the single-file binary it
 * also starts the binary's own Cursor child (verifyBundledCursorChild).
 */
export async function verifyBundledOarHost(): Promise<void> {
  if (typeof installedSessionCapabilities !== "function") throw new Error("bundled OAR capabilities entry has no installedSessionCapabilities");
  const observe = await loadOarObserve();
  for (const name of ["observeStalls", "classifyTool"] as const) {
    if (typeof observe[name] !== "function") throw new Error(`bundled OAR observe entry has no ${name}`);
  }
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  for (const id of bundledOarSessionRuntimeIds()) {
    const runtime = await loadOarSessionRuntime(id);
    if (runtime.id !== id) throw new Error(`bundled OAR ${id} runtime reports id ${runtime.id}`);
    const missing = join(tmpdir(), `raft-oar-verify-${process.pid}-no-such-${id}`);
    // DSH checks its version floor before it spawns: given one at the floor
    // (no `--version` run), the session path goes on to the spawn.
    // Kimi selects KAP only on a botiverse native build version (`2.7.2-botiverse.1`,
    // fixed in OAR 0.130.1 to fail cleanly at spawn with zero unhandled rejections).
    // OpenCode reads its version before it spawns `opencode serve`: given one,
    // the session path loads every module (jsonc-parser included,
    // #proj-raft-computer:#151) and fails at the spawn.
    const version = id === "dsh"
      ? { version: runtime.minVersion ?? "0.2.1-rc.5" }
      : id === "pi"
        ? { version: runtime.minVersion ?? "1.4.0" }
        : id === "kimi"
          ? { version: "2.7.2-botiverse.1" }
          : id === "opencode"
            ? { version: "opencode v2.0.0" }
            : {};
    try {
      const session = await runtime.session({ kind: "available", via: "executable", command: missing, ...version }, { cwd: tmpdir() });
      await session.dispose();
      throw new Error(`an OAR ${id} session opened on an executable that does not exist`);
    } catch (error) {
      if (!isMissingExecutableFailure(error)) throw error;
    }
  }
  // Qwen's provider facade (web provider connect) loads its process module on
  // creation; creating one starts no process.
  const qwenProviderAuth = await (await loadOarQwenProviderAuth()).create({ kind: "available", via: "executable", command: join(tmpdir(), `raft-oar-verify-${process.pid}-no-such-qwen`) }, { cwd: tmpdir() });
  if (typeof qwenProviderAuth.connect !== "function") throw new Error("bundled OAR qwen provider facade has no connect");
  // Grok's status, login and logout (web sign-in) load their own module on
  // first use: a status read on an executable that does not exist loads it
  // and answers unknown without starting anything.
  const grok = await loadOarRuntime("grok");
  if (!grok.authStatus || !grok.login || !grok.logout) throw new Error("bundled OAR grok runtime has no sign-in");
  const grokStatus = await grok.authStatus({ kind: "available", via: "executable", command: join(tmpdir(), `raft-oar-verify-${process.pid}-no-such-grok-auth`) }, { timeoutMs: 5_000 });
  if (grokStatus.kind !== "unknown") throw new Error(`bundled OAR grok status read ${grokStatus.kind} for an executable that does not exist`);
  // OpenCode's provider sign-in loads its facade and server modules on
  // creation. Given a version (no `--version` run), creating one on an
  // executable that does not exist loads them and fails at the spawn of
  // `opencode serve`, with OAR's own error.
  try {
    const opencodeAuth = await loadOarOpencodeProviderAuth(
      { kind: "available", via: "executable", command: join(tmpdir(), `raft-oar-verify-${process.pid}-no-such-opencode`), version: "opencode v2.0.0" },
      { timeoutMs: 5_000, idleMs: 0, loopback: "refuse" },
    );
    await opencodeAuth.close();
    throw new Error("an OAR opencode provider sign-in started on an executable that does not exist");
  } catch (error) {
    if ((error as { name?: unknown } | null)?.name !== "OpencodeProviderAuthError") throw error;
  }
  // Only a SEA has the `__cursor-child` entry; elsewhere OAR's own `node -e` child runs Cursor.
  if (seaDetected() === true) await verifyBundledCursorChild(seaCursorChildProcess());
  // OAR 0.146.0: Codex experimental realtime accessor must resolve cleanly from the bundled codex subpath.
  const codexRealtime = await loadOarCodexRealtime();
  if (typeof codexRealtime !== "function") throw new Error("bundled OAR codex runtime missing experimentalCodexRealtime");
}

/** What the fake SDK's status answers: the companion directory OAR's child found, so the smoke proves createRequire resolved it. */
const FAKE_CURSOR_SDK = `import path from "node:path";
const rg = process.env.CURSOR_RIPGREP_PATH ?? "";
export const Cursor = {
  auth: {
    status: async () => ({ status: "logged-in", backendUrl: "https://raft-smoke.invalid", email: path.basename(path.dirname(path.dirname(rg))) + "@raft-smoke.invalid" }),
    logout: async () => {},
  },
  models: { list: async () => [] },
};
`;

/**
 * One Cursor status read through OAR's real subprocess runtime, with the
 * child started as `childProcess` and a fake `@cursor/sdk` (plus a companion
 * `package.json`) staged in a temp dir, no network. It crosses OAR's spawn
 * and IPC, the child entry, `runCursorChild`, the SDK's native `import()` of a
 * file URL and the companion lookup. The SEA release smoke runs it on the
 * built binary's `__cursor-child`, the path a Linux SEA runs the installed SDK on.
 */
export async function verifyBundledCursorChild(childProcess: { command: string; args?: string[] }): Promise<void> {
  const { mkdir, mkdtemp, rm, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { pathToFileURL } = await import("node:url");
  const root = await mkdtemp(join(tmpdir(), "raft-oar-verify-cursor-"));
  try {
    const companion = `sdk-${process.platform}-${process.arch}`;
    const sdkDir = join(root, "node_modules", "@cursor", "sdk");
    const companionDir = join(root, "node_modules", "@cursor", companion);
    await mkdir(sdkDir, { recursive: true });
    await mkdir(companionDir, { recursive: true });
    await writeFile(join(sdkDir, "package.json"), JSON.stringify({ name: "@cursor/sdk", version: "0.0.0-raft-smoke", type: "module", main: "index.js" }));
    await writeFile(join(sdkDir, "index.js"), FAKE_CURSOR_SDK);
    await writeFile(join(companionDir, "package.json"), JSON.stringify({ name: `@cursor/${companion}`, version: "0.0.0-raft-smoke" }));
    const { createCursorRuntime } = await import("@botiverse/oar/runtimes/cursor");
    const runtime = createCursorRuntime({
      execution: "subprocess",
      sdkModule: pathToFileURL(join(sdkDir, "index.js")).href,
      childProcess,
      envBase: "clean",
    });
    const status = await runtime.authStatus({ kind: "available", via: "bundled" }, { timeoutMs: 20_000 });
    const email = status.kind === "logged_in" ? status.account?.email : undefined;
    if (email !== `${companion}@raft-smoke.invalid`) {
      throw new Error(`bundled OAR cursor child answered ${JSON.stringify(status).slice(0, 500)}`);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

/**
 * Only a failure at the process proves the session path ran up to it: the
 * spawn's own ENOENT, bare or as the cause of OAR's process failure. On Windows
 * OAR launches runtimes through a shim/wrapper, so a missing executable surfaces
 * as the launched process ending instead (grok: AcpError `process_exited`,
 * release run 40445551777); there the bundle smoke accepts any failure other
 * than a missing module.
 */
export function isMissingExecutableFailure(error: unknown, platform: NodeJS.Platform = process.platform): boolean {
  const failure = error as { code?: unknown; message?: unknown; cause?: { error?: { code?: unknown } } } | null;
  if (failure?.code === "ENOENT") return true;
  // From OAR 0.76.2 Qoder reads `--version` first; a failed spawn there is
  // OAR's process failure, the native error kept in `cause.error`.
  if (failure?.cause?.error?.code === "ENOENT") return true;
  // OAR's external Pi RPC adapter reads `--version` before opening the session
  // and surfaces a missing executable as an Error whose message carries `ENOENT: spawn ...`.
  if (typeof failure?.message === "string" && /ENOENT:\s*spawn\s/u.test(failure.message)) return true;
  if (platform !== "win32") return false;
  const moduleMissing = failure?.code === "ERR_MODULE_NOT_FOUND" || failure?.code === "MODULE_NOT_FOUND"
    || (typeof failure?.message === "string" && /Cannot find (module|package)/u.test(failure.message));
  return !moduleMissing;
}
