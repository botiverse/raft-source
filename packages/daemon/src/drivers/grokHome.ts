import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { GROK_HOME_ENV } from "@botiverse/raft-shared";

const WINDOWS_BATCH_EXTENSION = /\.(?:cmd|bat)$/i;
const GROK_NPM_PACKAGE_MARKER = /@xai-official[\\/]+grok(?:[\\/]|["'\s])/i;

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

/**
 * Case-insensitive env lookup taking the LAST entry in insertion order so an
 * agent's own override (e.g. `grok_home` appended after daemon `GROK_HOME` in
 * `spawnEnv`) wins, matching OAR's `sessionEnvironment` semantics on Windows.
 */
export function readEnvCaseInsensitive(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const upper = key.toUpperCase();
  let found: string | undefined;
  for (const [name, value] of Object.entries(env)) {
    if (name.toUpperCase() === upper && typeof value === "string") found = value;
  }
  return found;
}

export function resolveGrokHomeFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  opts: { homeDir?: string; cwd?: string } = {},
): string {
  const cwd = opts.cwd ?? process.cwd();
  // The one agent env var the Grok home depends on (RUNTIME_SESSION_HOME_ENV_KEYS);
  // HOME below is the daemon's own fallback, and callers that resolve an agent's home pass `homeDir`.
  const configured = nonEmptyString(env[GROK_HOME_ENV]);
  if (configured) return path.resolve(cwd, configured);
  const homeDir = opts.homeDir ?? env.HOME ?? env.USERPROFILE ?? os.homedir();
  return path.join(homeDir, ".grok");
}

/**
 * Resolves the Windows `GROK_HOME` strictly from a launch environment (never
 * reading the daemon's `process.env` or `os.homedir()`). Matches Node's
 * `os.homedir()` and `grok-bootstrap.js` on win32: explicit non-empty
 * `GROK_HOME` (resolved against `cwd`), else `%USERPROFILE%\.grok`. Returns
 * null when neither is present in `env`.
 */
export function resolveWindowsGrokHomeFromEnv(
  env: NodeJS.ProcessEnv,
  cwd: string,
): string | null {
  const configured = nonEmptyString(readEnvCaseInsensitive(env, GROK_HOME_ENV));
  if (configured) return path.win32.resolve(cwd, configured);
  const userProfile = nonEmptyString(readEnvCaseInsensitive(env, "USERPROFILE"));
  if (!userProfile) return null;
  return path.win32.join(userProfile, ".grok");
}

/**
 * Whether `commandPath` is a Windows npm/pnpm `.cmd`/`.bat` wrapper that
 * launches `@xai-official/grok` (including npm's extensionless `bin\grok`
 * wrapper). Native `grok.exe` binaries and unrelated custom `.cmd` wrappers
 * return false so they are launched verbatim.
 */
export function isGrokNpmWindowsWrapper(
  commandPath: string,
  readFileSyncFn: (filePath: string, encoding: "utf8") => string = readFileSync,
): boolean {
  if (!WINDOWS_BATCH_EXTENSION.test(commandPath)) return false;
  try {
    const body = readFileSyncFn(commandPath, "utf8");
    return GROK_NPM_PACKAGE_MARKER.test(body);
  } catch {
    return false;
  }
}

/**
 * Shared by legacy `GrokDriver` (`grok.ts`) and `oarGrokLaunch.ts`
 * (#proj-raft-computer:#152): when `commandPath` is a Windows npm/pnpm wrapper
 * for `@xai-official/grok` and `<GROK_HOME>\bin\grok.exe` (resolved strictly
 * from `env`) already exists on disk, return that `grok.exe`; otherwise null.
 */
export function resolveUnpackedGrokNpmExe(
  commandPath: string,
  env: NodeJS.ProcessEnv,
  cwd: string,
  deps: {
    existsSyncFn?: (filePath: string) => boolean;
    readFileSyncFn?: (filePath: string, encoding: "utf8") => string;
  } = {},
): string | null {
  if (!isGrokNpmWindowsWrapper(commandPath, deps.readFileSyncFn)) return null;
  const grokHome = resolveWindowsGrokHomeFromEnv(env, cwd);
  if (!grokHome) return null;
  const nativeExe = path.win32.join(grokHome, "bin", "grok.exe");
  return (deps.existsSyncFn ?? existsSync)(nativeExe) ? nativeExe : null;
}
