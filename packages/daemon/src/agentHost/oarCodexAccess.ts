// How a Codex agent runs on OAR (task #113): runtimeConfig.codexAccess.
//
// - Absent (All Access, the default): nothing here. OAR launches
//   `codex app-server -c sandbox_mode="danger-full-access" [launchArgs]` and
//   opens every thread with `approvalPolicy: "never"`.
// - `auto`: Codex's own `workspace-write` sandbox, approvals still never (OAR
//   sends them), network on. Our `-c sandbox_mode="workspace-write"` goes in
//   launchArgs, which OAR places after its own `-c sandbox_mode=...`; Codex
//   takes the last value of a repeated `-c` key (probed on codex 0.172.0 with
//   `config/read`: both orders report the later one). Not OAR_CODEX_SANDBOX:
//   OAR reads that from its own process.env, so it would change every Codex
//   agent this daemon runs. launchArgs are app-server arguments, so they hold
//   for every open of that process. A resumed thread, though, keeps the
//   sandbox it was created with (Codex saves it with the thread), so the OAR
//   host never resumes a thread of another mode (codexThreadAccess.ts).
//   Writable besides the workspace (Codex's own default roots: the cwd, /tmp
//   and $TMPDIR): only this agent's own Raft CLI state folders, each created
//   and checked against links (never the namespace folders, which hold every
//   agent's, and never the workspace's own `.git`, which Codex keeps read-only).
//   Package caches move into the workspace (`.cache`), since the user's are
//   outside it.
// - `inherit`: Raft overrides neither sandbox nor approvals, so Codex follows
//   the config.toml in the agent's effective CODEX_HOME (its own env var, else
//   ~/.codex), which the launch env keeps as for every launch. That needs
//   OAR's per-session `SessionOptions.nativePermissions: "inherit"` (it drops
//   OAR's sandbox `-c` and approvalPolicy on start, resume and fork); until the
//   bundled OAR has it the start is refused, never run with full access.
//   Bundled since @botiverse/oar 0.131.0 (OAR_CODEX_NATIVE_PERMISSIONS_SUPPORTED).
//
// The daemon advertises DAEMON_CAPABILITY_CODEX_ACCESS_V1 for all of this;
// the Server never starts a codexAccess agent on a Computer without it.

import { execFile } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { hydrateRuntimeConfig, runtimeConfigCodexAccess, type CodexAccess } from "@botiverse/raft-shared";
import { resolveCodexHomeRootFromEnv } from "../drivers/codexHome";
import { ambientProcessEnv } from "../processEnvPatch";
import { OarOnlyStartError } from "../spawnFailureErrors";
import type { SpawnContext } from "../drivers/types";

/**
 * Whether the bundled OAR has `SessionOptions.nativePermissions: "inherit"`
 * (since @botiverse/oar 0.131.0). The one switch for inherit mode.
 */
export const OAR_CODEX_NATIVE_PERMISSIONS_SUPPORTED = true;

export const CODEX_INHERIT_UNSUPPORTED_TEXT = "\"Use this Computer's Codex config\" isn't available yet, so the agent wasn't started. Choose Full access or Auto.";
export const CODEX_SANDBOX_UNAVAILABLE_TEXT = "This computer can't run Codex's sandbox. On Linux: 1) install bubblewrap (Ubuntu/Debian: sudo apt install bubblewrap); 2) if it still fails (Ubuntu 24.04 and newer), allow bubblewrap in AppArmor: the profile and command are in the Raft Manual, Computer, \"Codex Auto on Linux\". Or choose Full access for this agent.";
/** Auto with a Codex home the sandbox can write: the agent could edit the config the unsandboxed app-server reads (notify, MCP servers, hooks). */
export function codexHomeWritableText(home: string): string {
  return `Codex Auto can't start: this agent's Codex home (${shortenPathLeft(home)}) is inside a folder the sandbox can write to, so the agent could change its own Codex config and leave the sandbox. Set CODEX_HOME in its environment variables to a folder outside its workspace and temp folders, or remove it to use ~/.codex, or choose Full access.`;
}

const MAX_SHOWN_PATH = 80;

/** A long path shortened from the left, keeping whole trailing components (`…/workspace/.codex`). */
export function shortenPathLeft(value: string, max: number = MAX_SHOWN_PATH): string {
  if (value.length <= max) return value;
  const parts = value.split(path.sep);
  let shown = parts.pop() ?? value;
  while (parts.length > 0 && shown.length + parts[parts.length - 1]!.length + 3 <= max) shown = `${parts.pop()}${path.sep}${shown}`;
  return `…${path.sep}${shown}`;
}

export const CODEX_SANDBOX_WINDOWS_TEXT = "Codex Auto isn't available on Windows yet: this computer can't run Codex's sandbox. Choose Full access or run the agent on a Mac or Linux computer.";

/** What the sandbox check knows about this computer (injected in tests). */
export interface CodexSandboxHostFacts {
  platform: NodeJS.Platform;
  /** Linux: whether a user-namespace sandbox ran here (`probeLinuxCodexSandbox`); anything but true refuses. */
  linuxSandboxWorks?: boolean;
}

/**
 * Why Codex's sandbox can't run here, as the owner's sentence, or null.
 * Linux: Codex runs bubblewrap, which needs a user namespace; the probe says
 * whether one can be made (a file-existence check is not enough: stock Ubuntu
 * 24.04's /usr/bin/bwrap has no AppArmor profile and still fails). macOS:
 * Seatbelt, always there. Windows: refused (not supported here yet).
 */
export function codexSandboxUnavailableText(facts: CodexSandboxHostFacts): string | null {
  if (facts.platform === "win32") return CODEX_SANDBOX_WINDOWS_TEXT;
  if (facts.platform !== "linux") return null;
  return facts.linuxSandboxWorks === true ? null : CODEX_SANDBOX_UNAVAILABLE_TEXT;
}

export interface LinuxSandboxProbeDeps {
  exists(file: string): boolean;
  /** Runs a command; true when it exits 0 within `timeoutMs`. */
  run(command: string, args: string[], timeoutMs: number): Promise<boolean>;
}

const PROBE_TIMEOUT_MS = 5_000;

export const defaultLinuxSandboxProbeDeps: LinuxSandboxProbeDeps = {
  exists: (file) => existsSync(file),
  run: (command, args, timeoutMs) => new Promise((resolve) => {
    execFile(command, args, { env: ambientProcessEnv(), timeout: timeoutMs, windowsHide: true }, (error) => resolve(!error));
  }),
};

/**
 * Whether Codex's Linux sandbox can start here: with the system bubblewrap
 * (Codex prefers it), run it the way Codex needs it (a user namespace);
 * without one, Codex uses its bundled copy, which needs unprivileged user
 * namespaces, so make one directly.
 */
export async function probeLinuxCodexSandbox(deps: LinuxSandboxProbeDeps = defaultLinuxSandboxProbeDeps): Promise<boolean> {
  if (deps.exists("/usr/bin/bwrap")) {
    return deps.run("/usr/bin/bwrap", ["--ro-bind", "/", "/", "--unshare-user", "--unshare-pid", "true"], PROBE_TIMEOUT_MS);
  }
  return deps.run("unshare", ["--user", "--map-root-user", "true"], PROBE_TIMEOUT_MS);
}

/** A failed probe is tried again after this long (an owner may have just installed bubblewrap or a profile). */
export const LINUX_SANDBOX_REPROBE_MS = 10 * 60_000;

/** The probe, once per daemon process when it passes; a failure is kept for LINUX_SANDBOX_REPROBE_MS. */
export function cachedLinuxCodexSandboxProbe(
  probe: () => Promise<boolean> = () => probeLinuxCodexSandbox(),
  now: () => number = Date.now,
): () => Promise<boolean> {
  let passed = false;
  let failedAt: number | null = null;
  let inFlight: Promise<boolean> | null = null;
  return async () => {
    if (passed) return true;
    if (failedAt !== null && now() - failedAt < LINUX_SANDBOX_REPROBE_MS) return false;
    inFlight ??= probe().catch(() => false).then((ok) => {
      inFlight = null;
      if (ok) passed = true;
      else failedAt = now();
      return ok;
    });
    return inFlight;
  };
}

/** This daemon's sandbox probe. */
export const linuxCodexSandboxWorks = cachedLinuxCodexSandboxProbe();

/** The facts for a launch on this computer (probes on Linux only when the agent is in Auto). */
export async function codexSandboxHostFacts(needed: boolean, platform: NodeJS.Platform = process.platform): Promise<CodexSandboxHostFacts> {
  if (!needed || platform !== "linux") return { platform };
  return { platform, linuxSandboxWorks: await linuxCodexSandboxWorks() };
}

/**
 * The `nativePermissions` seam: the session option inherit mode needs, or
 * null where the bundled OAR lacks it. Enabling inherit is this flag plus the
 * OAR bump; the resume guard (codexThreadAccess.ts) already records and checks
 * Inherit threads with their config.toml hash.
 */
export function codexInheritSessionOptions(supported: boolean = OAR_CODEX_NATIVE_PERMISSIONS_SUPPORTED): { nativePermissions: "inherit" } | null {
  return supported ? { nativePermissions: "inherit" } : null;
}

function tomlString(value: string): string {
  // JSON string escapes are TOML basic-string escapes, except DEL, which TOML forbids unescaped.
  return JSON.stringify(value).replaceAll("\x7f", "\\u007f");
}

/** What a codexAccess adds to a Codex OAR launch. */
export interface CodexAccessLaunchPlan {
  access: CodexAccess | undefined;
  /** app-server arguments, after OAR's own `-c` overrides. */
  launchArgs: string[];
  /** Added to the app-server environment (and to Codex's shell environment via launchArgs). */
  env: Record<string, string>;
  /** Added to the OAR session options. */
  sessionOptions: Record<string, unknown>;
  /** The extra writable roots, each created and checked (`CodexWritableRootCandidate`). */
  writableRoots: string[];
}

/**
 * A writable root to be: `base` (a folder the daemon trusts: a Raft home, a
 * state override, a Worker's state folder) joined with `parts` (this agent's
 * own subfolder). Added only when every component under `base` is a real
 * folder, not a link, and its real path is `realpath(base)/parts`.
 */
export interface CodexWritableRootCandidate {
  base: string;
  parts: string[];
  /** The base itself must not be a link either (a Worker's state folder, which only the daemon makes). */
  baseNotLink?: boolean;
}

/**
 * What a root may never be under: the workspace, /tmp and $TMPDIR (all
 * writable by the sandboxed agent, so a base there, e.g. a RAFT_HOME or
 * SLOCK_CLI_* override in the agent's env vars, could be swapped for a link
 * between the check and Codex's bind).
 */
export interface CodexWritableRootGuard {
  forbiddenBases: readonly string[];
}

/** Creates a candidate (owner only) and checks it; its real path, or null when it fails the check (then it is not added). */
export type PrepareCodexWritableRoot = (candidate: CodexWritableRootCandidate, guard: CodexWritableRootGuard) => string | null;

function within(child: string, parent: string): boolean {
  const relative = path.relative(parent, child);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function realOrSelf(dir: string): string {
  try {
    return realpathSync(dir);
  } catch {
    return path.resolve(dir);
  }
}

/** The real path of `target`, resolving its deepest existing ancestor (a Codex home may not exist yet). */
export function realPathOfMaybeMissing(target: string): string {
  const resolved = path.resolve(target);
  const rest: string[] = [];
  let current = resolved;
  for (;;) {
    try {
      return path.join(realpathSync(current), ...rest.reverse());
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return resolved;
      rest.push(path.basename(current));
      current = parent;
    }
  }
}

/**
 * Whether the effective Codex home (as the app-server will resolve it: the
 * launch env's CODEX_HOME against the agent's cwd, else ~/.codex) is inside a
 * folder the sandbox can write. Both the path as given and its real path are
 * checked: a link inside the workspace that points elsewhere can be re-pointed
 * by the agent.
 */
export function codexHomeInsideWritable(
  env: Readonly<Record<string, string | undefined>>,
  cwd: string,
  writable: readonly string[],
): string | null {
  const home = resolveCodexHomeRootFromEnv({ ...env }, { cwd, defaultHomeDir: env.HOME?.trim() || os.homedir() });
  const real = realPathOfMaybeMissing(home);
  const roots = writable.flatMap((root) => [path.resolve(root), realOrSelf(root)]);
  return roots.some((root) => within(home, root) || within(real, root)) ? real : null;
}

export const prepareCodexWritableRoot: PrepareCodexWritableRoot = ({ base, parts, baseNotLink }, guard) => {
  try {
    if (baseNotLink && lstatSync(base).isSymbolicLink()) return null;
    const realBase = realpathSync(base);
    if (guard.forbiddenBases.some((forbidden) => within(realBase, realOrSelf(forbidden)))) return null;
    let current = realBase;
    for (const [index, part] of parts.entries()) {
      current = path.join(current, part);
      try {
        mkdirSync(current, { mode: 0o700 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException | null)?.code !== "EEXIST") throw error;
      }
      // lstat: a component planted as a link (to a home, to another agent's folder) is refused, not followed.
      const info = lstatSync(current);
      if (info.isSymbolicLink() || !info.isDirectory()) return null;
      // The namespace folder holds every agent's: only a private one of the daemon's user.
      if (index === 0 && ((info.mode & 0o777) !== 0o700 || (typeof process.getuid === "function" && info.uid !== process.getuid()))) return null;
    }
    return realpathSync(current) === current ? current : null;
  } catch {
    return null;
  }
};

/** The Raft homes the agent's `raft` CLI may resolve inside the sandbox: $RAFT_HOME and $SLOCK_HOME as this launch sets them (Codex's shell keeps SLOCK_HOME; RAFT_HOME only when it inherits the app-server's env), else the daemon's. */
function cliRaftHomes(env: Readonly<Record<string, string | undefined>>, fallback: string | undefined): string[] {
  const homes = [env.RAFT_HOME?.trim(), env.SLOCK_HOME?.trim()].filter((value): value is string => Boolean(value));
  if (homes.length === 0 && fallback?.trim()) homes.push(fallback.trim());
  return [...new Set(homes.map((home) => path.resolve(home)))];
}

/** The CLI's state overrides (agentLedger.ts / latestReadThread.ts): each gets the same per-agent folders. */
const CLI_STATE_OVERRIDE_ENVS = ["SLOCK_CLI_STATE_DIR", "SLOCK_CLI_CONSUMED_SEQ_STATE_DIR", "SLOCK_CLI_DRAFT_STATE_DIR"] as const;

/**
 * The folders outside the workspace this agent's `raft` CLI writes, only its
 * own, as candidates: under each Raft home its ledger (`agent-state/<id>`),
 * the read-state export and legacy draft store (`slock-cli-consumed-seq/<id>`,
 * `slock-cli-attested-send/<id>`), integration sessions and invocations;
 * under each state override its ledger (`slock-cli-ledger/<id>`) and the two
 * legacy stores; and a Worker's own CLI state folder.
 */
export function codexAutoRaftWritableRootCandidates(input: {
  agentId: string;
  env: Readonly<Record<string, string | undefined>>;
  fallbackRaftHome?: string;
  workerCliStateDir?: string | null;
}): CodexWritableRootCandidate[] {
  const candidates: CodexWritableRootCandidate[] = [];
  // The CLI refuses any other id as a path segment; so does this.
  if (/^[A-Za-z0-9_-]+$/.test(input.agentId)) {
    for (const home of cliRaftHomes(input.env, input.fallbackRaftHome)) {
      for (const namespace of ["agent-state", "slock-cli-consumed-seq", "slock-cli-attested-send", "integration-sessions", "integration-invocations"]) {
        candidates.push({ base: home, parts: [namespace, input.agentId] });
      }
    }
    for (const name of CLI_STATE_OVERRIDE_ENVS) {
      const base = input.env[name]?.trim();
      if (!base) continue;
      for (const namespace of ["slock-cli-ledger", "slock-cli-consumed-seq", "slock-cli-attested-send"]) {
        candidates.push({ base: path.resolve(base), parts: [namespace, input.agentId] });
      }
    }
  }
  // A Worker's CLI state: `<agents dir>/.agent-state/<agent>/workers/<name>/cli-state` (worker/workerIdentity.ts),
  // checked from the agent's state folder down, so no component can be a planted link.
  const worker = input.workerCliStateDir ? path.resolve(input.workerCliStateDir) : null;
  if (worker) {
    const name = path.basename(path.dirname(worker));
    const base = path.dirname(path.dirname(path.dirname(worker)));
    if (path.basename(worker) === "cli-state" && path.basename(path.dirname(path.dirname(worker))) === "workers"
      && path.basename(path.dirname(base)) === ".agent-state" && path.basename(base) === encodeURIComponent(input.agentId)) {
      candidates.push({ base, parts: ["workers", name, "cli-state"], baseNotLink: true });
    }
  }
  const seen = new Set<string>();
  return candidates.filter((candidate) => {
    const key = path.join(candidate.base, ...candidate.parts);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** Package caches redirected into the workspace under Auto (the user's own are outside it). */
export function codexAutoCacheEnv(workspace: string): Record<string, string> {
  const cache = path.join(workspace, ".cache");
  return {
    XDG_CACHE_HOME: cache,
    npm_config_cache: path.join(cache, "npm"),
    npm_config_store_dir: path.join(cache, "pnpm-store"),
  };
}

/**
 * The launch additions for the agent's codexAccess, or a refused start
 * (OarOnlyStartError, `runtime_config_invalid`, the owner's sentence).
 * `prepareRoot` creates and checks each writable root (tests inject one).
 * No root for the workspace's own `.git`: Codex keeps it read-only on purpose
 * (a writable one could set hooks or core.fsmonitor that Codex's own,
 * unsandboxed git calls run, and a planted `.git` link would make any folder
 * writable); repositories cloned into a folder inside the workspace commit.
 */
export function codexAccessLaunchPlan(
  ctx: Pick<SpawnContext, "agentId" | "config" | "workingDirectory" | "sessionCwd" | "slockHome" | "worker">,
  appServerEnv: Readonly<Record<string, string | undefined>>,
  options: { facts?: CodexSandboxHostFacts; nativePermissionsSupported?: boolean; prepareRoot?: PrepareCodexWritableRoot; forbiddenBases?: readonly string[]; warn?: (line: string) => void } = {},
): CodexAccessLaunchPlan {
  const access = runtimeConfigCodexAccess(hydrateRuntimeConfig(ctx.config));
  const none: CodexAccessLaunchPlan = { access, launchArgs: [], env: {}, sessionOptions: {}, writableRoots: [] };
  if (!access) return none;
  if (access === "inherit") {
    const inherit = codexInheritSessionOptions(options.nativePermissionsSupported);
    if (!inherit) throw codexAccessRefusal("codex_access_inherit_unsupported", CODEX_INHERIT_UNSUPPORTED_TEXT);
    // No sandbox, approval or CODEX_HOME override: the app-server env keeps the agent's own CODEX_HOME.
    return { ...none, sessionOptions: inherit };
  }
  const unavailable = codexSandboxUnavailableText(options.facts ?? { platform: process.platform });
  if (unavailable) throw codexAccessRefusal("codex_sandbox_unavailable", unavailable);
  const workspace = path.resolve(ctx.workingDirectory);
  // #40 `raft worker start --cwd`: the session starts there, so it is Codex's own writable cwd, and the Worker's own
  // directory (Raft's files for it, its caches) is added as a root. No root for a git worktree's common directory:
  // Codex keeps the worktree's resolved gitdir read-only whatever the roots (probed on codex 0.174.0 with
  // `codex sandbox`: index.lock "Read-only file system" with `<main>/.git` a writable root), so that root would make
  // the main repository's hooks writable and still not let a commit through.
  const sessionCwd = ctx.sessionCwd ? path.resolve(ctx.sessionCwd) : null;
  const cwdRoots = sessionCwd ? [workspace] : [];
  const prepareRoot = options.prepareRoot ?? prepareCodexWritableRoot;
  const candidatesFor = codexAutoRaftWritableRootCandidates({
    agentId: ctx.agentId,
    env: appServerEnv,
    ...(ctx.slockHome ? { fallbackRaftHome: ctx.slockHome } : {}),
    workerCliStateDir: ctx.worker?.cliStateDir ?? null,
  });
  const guard: CodexWritableRootGuard = { forbiddenBases: options.forbiddenBases ?? [workspace, ...(sessionCwd ? [sessionCwd, ...cwdRoots] : []), "/tmp", os.tmpdir()] };
  const writableRoots: string[] = [...cwdRoots];
  for (const candidate of candidatesFor) {
    const root = prepareRoot(candidate, guard);
    if (root) writableRoots.push(root);
    // Dropped: the agent's raft commands that write there will fail on a read-only folder.
    else options.warn?.(`Raft folder ${path.join(candidate.base, ...candidate.parts)} wasn't made writable for Codex Auto (it failed the link, owner or location check); raft commands that write to it will fail.`);
  }
  const writableHome = codexHomeInsideWritable(appServerEnv, sessionCwd ?? workspace, [...guard.forbiddenBases, ...(sessionCwd ? [sessionCwd] : []), ...writableRoots]);
  if (writableHome) throw codexAccessRefusal("codex_home_writable", codexHomeWritableText(writableHome));
  const env = codexAutoCacheEnv(workspace);
  const launchArgs = [
    "-c", `sandbox_mode=${tomlString("workspace-write")}`,
    "-c", "sandbox_workspace_write.network_access=true",
    "-c", `sandbox_workspace_write.writable_roots=[${writableRoots.map(tomlString).join(",")}]`,
    // Codex's commands may not inherit the app-server's environment (`inherit = "core"`); `set` always reaches them.
    ...Object.entries(env).flatMap(([key, value]) => ["-c", `shell_environment_policy.set.${key}=${tomlString(value)}`]),
  ];
  return { access, launchArgs, env, sessionOptions: {}, writableRoots };
}

function codexAccessRefusal(hostReason: string, userMessage: string): OarOnlyStartError {
  return new OarOnlyStartError({ runtimeId: "codex", hostReason, userMessage, spawnFailureCode: "runtime_config_invalid", startErrorText: userMessage });
}
