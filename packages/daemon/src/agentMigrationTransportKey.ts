/**
 * The migration target's X25519 key for one transport generation
 * (#wg-agent-migration:#35 §4.2, §5.4-5.7). Kept as `transport-key-v1.json`
 * (0600, directory 0700) in the generation's directory, so a restarted
 * target daemon can still open the chunks it already downloaded. Deleted as
 * soon as the workspace is placed, when the run fails for good, with the
 * generation directory on cancel, when a newer generation of the same
 * migration starts, and by the disk janitor after a day.
 *
 * Windows has no POSIX modes: the file relies on SLOCK_HOME's inherited ACL
 * (the user's profile), like the machine key next to it.
 */
import { chmod, mkdir, readFile, readdir, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  exportAgentMigrationTargetPrivateKey,
  generateAgentMigrationTargetKeyPair,
  importAgentMigrationTargetPrivateKey,
  type AgentMigrationTargetKeyPair,
} from "@botiverse/raft-shared/src/agentMigrationBundleReader";
import { agentMigrationGenerationRootPath, migrationStatePathSegment } from "./agentMigrationResumableBundle";

export const AGENT_MIGRATION_TRANSPORT_KEY_FILE = "transport-key-v1.json";
const TRANSPORT_KEY_SCHEMA_VERSION = "agent-migration-transport-key/v1";

interface AgentMigrationTransportKeyFile {
  schemaVersion: typeof TRANSPORT_KEY_SCHEMA_VERSION;
  migrationId: string;
  migrationGeneration: string;
  privateKey: ReturnType<typeof exportAgentMigrationTargetPrivateKey>;
}

/** The key file is there but unusable, or the Server already holds another key for this generation. */
export class AgentMigrationTargetKeyLostError extends Error {
  readonly code = "MIGRATION_TARGET_KEY_LOST";

  constructor() {
    super("MIGRATION_TARGET_KEY_LOST");
    this.name = "AgentMigrationTargetKeyLostError";
  }
}

export function agentMigrationTransportKeyPath(slockHome: string, migrationId: string, migrationGeneration: string): string {
  return path.join(agentMigrationGenerationRootPath(slockHome, migrationId, migrationGeneration), AGENT_MIGRATION_TRANSPORT_KEY_FILE);
}

/**
 * This generation's key pair: read back from the key file, or made and
 * written first (`wx`, 0600) when there is none. `created` says which; a
 * created key the Server refuses as a conflict means the old one was lost.
 */
export async function loadOrCreateAgentMigrationTargetKey(input: {
  slockHome: string;
  migrationId: string;
  migrationGeneration: string;
}): Promise<{ keyPair: AgentMigrationTargetKeyPair; created: boolean; keyPath: string }> {
  const root = agentMigrationGenerationRootPath(input.slockHome, input.migrationId, input.migrationGeneration);
  const keyPath = path.join(root, AGENT_MIGRATION_TRANSPORT_KEY_FILE);
  await mkdir(root, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") await chmod(root, 0o700);
  const existing = await readTransportKey(keyPath, input);
  if (existing) return { keyPair: existing, created: false, keyPath };
  const keyPair = generateAgentMigrationTargetKeyPair();
  const file: AgentMigrationTransportKeyFile = {
    schemaVersion: TRANSPORT_KEY_SCHEMA_VERSION,
    migrationId: input.migrationId,
    migrationGeneration: input.migrationGeneration,
    privateKey: exportAgentMigrationTargetPrivateKey(keyPair.privateKey),
  };
  try {
    await writeFile(keyPath, `${JSON.stringify(file)}\n`, { flag: "wx", mode: 0o600 });
  } catch (error) {
    // Another run of the same generation wrote it first: use that one.
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      const raced = await readTransportKey(keyPath, input);
      if (raced) return { keyPair: raced, created: false, keyPath };
      throw new AgentMigrationTargetKeyLostError();
    }
    throw error;
  }
  return { keyPair, created: true, keyPath };
}

/** Null when there is no key file; AgentMigrationTargetKeyLostError when there is one that is not this generation's whole key. */
async function readTransportKey(
  keyPath: string,
  expected: { migrationId: string; migrationGeneration: string },
): Promise<AgentMigrationTargetKeyPair | null> {
  let text: string;
  try {
    text = await readFile(keyPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  let parsed: Partial<AgentMigrationTransportKeyFile>;
  try {
    parsed = JSON.parse(text) as Partial<AgentMigrationTransportKeyFile>;
  } catch {
    throw new AgentMigrationTargetKeyLostError();
  }
  if (
    parsed.schemaVersion !== TRANSPORT_KEY_SCHEMA_VERSION
    || parsed.migrationId !== expected.migrationId
    || parsed.migrationGeneration !== expected.migrationGeneration
  ) {
    throw new AgentMigrationTargetKeyLostError();
  }
  const keyPair = importAgentMigrationTargetPrivateKey(parsed.privateKey);
  if (!keyPair) throw new AgentMigrationTargetKeyLostError();
  return keyPair;
}

export async function removeAgentMigrationTargetKey(keyPath: string): Promise<void> {
  await unlink(keyPath).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
}

/** §5.7: a new generation's lease drops the key files of the migration's other generations. */
export async function removeOtherGenerationTargetKeys(input: {
  slockHome: string;
  migrationId: string;
  migrationGeneration: string;
}): Promise<number> {
  const migrationRoot = path.join(path.resolve(input.slockHome), "migrations", migrationStatePathSegment(input.migrationId));
  const current = migrationStatePathSegment(input.migrationGeneration);
  let names: string[];
  try {
    names = await readdir(migrationRoot);
  } catch {
    return 0;
  }
  let removed = 0;
  for (const name of names) {
    if (name === current) continue;
    const keyPath = path.join(migrationRoot, name, AGENT_MIGRATION_TRANSPORT_KEY_FILE);
    try {
      await unlink(keyPath);
      removed += 1;
    } catch {
      // Not a generation directory, or no key in it.
    }
  }
  return removed;
}
