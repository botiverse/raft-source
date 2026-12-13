import os from "node:os";
import path from "node:path";
import { existsSync } from "node:fs";
import { defaultRaftHomeDirname } from "@botiverse/raft-shared";

export const SLOCK_HOME_ENV = "SLOCK_HOME";
export const RAFT_HOME_ENV = "RAFT_HOME";
export const OAR_FALLBACK_TEMP_DIR_ENV = "OAR_FALLBACK_TEMP_DIR";

/**
 * Fallback temp root under Raft home for OAR `privateTempDir` / `withPrivateTempDir`
 * when `os.tmpdir()` and `/tmp` hit `EDQUOT`/`ENOSPC`/`EACCES`/`EROFS` (#raft-feature-flag:#82,
 * OAR #1332). OAR only creates or touches this directory on fallback and sweeps it too.
 */
export function resolveOarFallbackTempDir(raftHome: string = resolveRaftHome()): string {
  return path.join(path.resolve(raftHome), "tmp", "oar");
}

const oarFallbackTempDirsSetByDaemon = new WeakMap<NodeJS.ProcessEnv, Set<string>>();

/**
 * Sets `OAR_FALLBACK_TEMP_DIR` on the daemon process to `<raftHome>/tmp/oar`
 * unless an operator explicitly configured a non-empty value. Tracks daemon-set
 * values per env object so switching `slockHome` across cores (e.g. in tests)
 * updates it cleanly without cross-env leakage.
 */
export function configureOarFallbackTempDirEnv(
  raftHome: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  let tracked = oarFallbackTempDirsSetByDaemon.get(env);
  if (!tracked) {
    tracked = new Set<string>();
    oarFallbackTempDirsSetByDaemon.set(env, tracked);
  }
  const existing = env[OAR_FALLBACK_TEMP_DIR_ENV]?.trim();
  if (existing && !tracked.has(existing)) {
    return existing;
  }
  const fallbackDir = resolveOarFallbackTempDir(raftHome);
  env[OAR_FALLBACK_TEMP_DIR_ENV] = fallbackDir;
  tracked.add(fallbackDir);
  return fallbackDir;
}

// ~/.slock when it already holds Raft state, else ~/.raft (rule in @botiverse/raft-shared raftHome.ts).
export function resolveDefaultRaftHome(homeDir: string = os.homedir()): string {
  const dirname = defaultRaftHomeDirname((name) => existsSync(path.join(homeDir, name)));
  return path.resolve(path.join(homeDir, dirname));
}

export function resolveRaftHome(
  env: Partial<Pick<NodeJS.ProcessEnv, typeof SLOCK_HOME_ENV | typeof RAFT_HOME_ENV>> = process.env,
  homeDir: string = os.homedir(),
): string {
  // RAFT_HOME wins over legacy SLOCK_HOME, matching @botiverse/raft (cli) and
  // @botiverse/raft-computer precedence. Only machines that set BOTH variables
  // to different values see a behavior change.
  const raw = env[RAFT_HOME_ENV]?.trim() || env[SLOCK_HOME_ENV]?.trim();
  const root = raw && raw.length > 0 ? raw : resolveDefaultRaftHome(homeDir);
  return path.resolve(root);
}

export function resolveRaftHomePath(
  childPath: string,
  raftHome: string = resolveRaftHome(),
): string {
  return path.join(raftHome, childPath);
}

export interface LegacyRaftStatePath {
  path: string;
  destination: string;
  description: string;
}

export function listLegacyRaftStatePaths(
  raftHome: string = resolveRaftHome(),
  homeDir: string = os.homedir(),
): LegacyRaftStatePath[] {
  const defaultHome = resolveDefaultRaftHome(homeDir);
  if (path.resolve(raftHome) === defaultHome) return [];

  const candidates: LegacyRaftStatePath[] = [
    {
      path: path.join(defaultHome, "agents"),
      destination: path.join(raftHome, "agents"),
      description: "agent workspaces and per-agent runtime wrapper state",
    },
    {
      path: path.join(defaultHome, "machines"),
      destination: path.join(raftHome, "machines"),
      description: "daemon machine locks, local traces, and machine-scoped state",
    },
    {
      path: path.join(defaultHome, "attachments"),
      destination: path.join(raftHome, "attachments"),
      description: "chat bridge attachment download cache",
    },
  ];

  return candidates.filter((candidate) => existsSync(candidate.path));
}
