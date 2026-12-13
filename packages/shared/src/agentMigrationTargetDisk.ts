/**
 * A move to another Computer is refused when the target cannot fit the
 * workspace and still have room for the agent to work there (#wg-agent-migration:#30:
 * a move onto a disk with 1.8 GiB free succeeded, then a 1.6 GB git clone failed).
 *
 * Checked twice, both before the source agent stops: by the Server at start,
 * with the workspace size the last move or size failure measured (0 when none),
 * and by the source after its early size walk (the lease carries `targetDisk`).
 * A target with no disk report (offline, or an older Computer) is not refused.
 */

const GIB = 1024 ** 3;

/** The code of a move refused for the target's free disk, at start (409) and as a source failure. */
export const AGENT_MIGRATION_TARGET_DISK_FULL = "MIGRATION_TARGET_DISK_FULL" as const;

/**
 * Free space the target must keep beyond the workspace: the larger of
 * `minBytes` and `totalPercent` of the target's disk. Deliberately not archive +
 * workspace: the target's peak can be that while the downloaded chunks are kept
 * until extraction, and the headroom is meant to cover it in normal cases.
 */
export const AGENT_MIGRATION_TARGET_DISK_HEADROOM = { minBytes: 5 * GIB, totalPercent: 5 } as const;

/** The disk report the check reads (MachineDiskStatus). */
export interface AgentMigrationTargetDisk {
  availableBytes: number;
  totalBytes: number;
}

/** What a refused move needed, and what the target had; `details` of the start refusal. */
export interface AgentMigrationTargetDiskShortfall {
  availableBytes: number;
  totalBytes: number;
  /** The workspace the move would bring (0 when nothing measured it yet). */
  workspaceBytes: number;
  /** workspaceBytes + agentMigrationTargetDiskHeadroomBytes(totalBytes). */
  requiredBytes: number;
}

/**
 * A disk size in decimal units ("1.8 GB", 1 GB = 10^9 bytes), the same figure
 * the move dialog's picker shows (web formatDiskSizeBytes), so the start refusal,
 * the failed receipt and the picker read one number the same way.
 */
export function formatAgentMigrationDiskBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1000) return `${bytes} B`;
  if (bytes < 1000 ** 2) return `${(bytes / 1000).toFixed(1)} KB`;
  if (bytes < 1000 ** 3) return `${(bytes / 1000 ** 2).toFixed(1)} MB`;
  return `${(bytes / 1000 ** 3).toFixed(1)} GB`;
}

export function agentMigrationTargetDiskHeadroomBytes(totalBytes: number): number {
  return Math.max(
    AGENT_MIGRATION_TARGET_DISK_HEADROOM.minBytes,
    Math.ceil(totalBytes * AGENT_MIGRATION_TARGET_DISK_HEADROOM.totalPercent / 100),
  );
}

function readableDisk(disk: unknown): AgentMigrationTargetDisk | null {
  if (!disk || typeof disk !== "object") return null;
  const { availableBytes, totalBytes } = disk as Record<string, unknown>;
  return typeof availableBytes === "number" && typeof totalBytes === "number"
    && Number.isSafeInteger(availableBytes) && Number.isSafeInteger(totalBytes)
    && availableBytes >= 0 && totalBytes > 0 && availableBytes <= totalBytes
    ? { availableBytes, totalBytes }
    : null;
}

/**
 * The shortfall when the target's free space is under the workspace plus the
 * headroom; null when it fits, or when there is no usable disk report (not refused).
 */
export function agentMigrationTargetDiskShortfall(input: {
  disk: unknown;
  workspaceBytes: number;
}): AgentMigrationTargetDiskShortfall | null {
  const disk = readableDisk(input.disk);
  if (!disk) return null;
  const workspaceBytes = Number.isSafeInteger(input.workspaceBytes) && input.workspaceBytes > 0 ? input.workspaceBytes : 0;
  const requiredBytes = workspaceBytes + agentMigrationTargetDiskHeadroomBytes(disk.totalBytes);
  if (disk.availableBytes >= requiredBytes) return null;
  return { availableBytes: disk.availableBytes, totalBytes: disk.totalBytes, workspaceBytes, requiredBytes };
}

/**
 * The failure's wire message (the transport-lost report's `message`, the
 * start refusal's raw form): `MIGRATION_TARGET_DISK_FULL:availableBytes=…:requiredBytes=…:workspaceBytes=…:totalBytes=…`.
 */
export function agentMigrationTargetDiskFullWireMessage(shortfall: AgentMigrationTargetDiskShortfall): string {
  return `${AGENT_MIGRATION_TARGET_DISK_FULL}:availableBytes=${shortfall.availableBytes}`
    + `:requiredBytes=${shortfall.requiredBytes}:workspaceBytes=${shortfall.workspaceBytes}:totalBytes=${shortfall.totalBytes}`;
}

/** Reads the start refusal's `details`, or the wire message; null when neither carries the sizes. */
export function parseAgentMigrationTargetDiskShortfall(input: {
  details?: unknown;
  rawMessage?: string | null;
}): AgentMigrationTargetDiskShortfall | null {
  const fromDetails = input.details && typeof input.details === "object" ? input.details as Record<string, unknown> : null;
  const wire = (key: string): number | null => {
    const value = fromDetails?.[key] ?? (input.rawMessage?.startsWith(`${AGENT_MIGRATION_TARGET_DISK_FULL}:`)
      ? new RegExp(`(?:^|:)${key}=(\\d+)(?::|$)`).exec(input.rawMessage)?.[1]
      : undefined);
    const parsed = typeof value === "string" ? Number(value) : value;
    return typeof parsed === "number" && Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
  };
  const availableBytes = wire("availableBytes");
  const requiredBytes = wire("requiredBytes");
  if (availableBytes === null || requiredBytes === null) return null;
  return {
    availableBytes,
    requiredBytes,
    workspaceBytes: wire("workspaceBytes") ?? 0,
    totalBytes: wire("totalBytes") ?? 0,
  };
}
