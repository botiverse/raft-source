import type { AgentMigrationTransferSummary } from "./agentMigration";
import { COMPUTER_UPGRADE_DRAIN_MAX_DEADLINE_MS } from "./computerUpgradeDrain";

// transferSummary is required on the v2 wire contract. Keep both the protocol
// and control schema versioned so a rolling deployment fails closed at start:
// an old Server rejects a v2 daemon, and a v2 Server rejects an old daemon,
// before migration state or transfer resources can be created.
export const AGENT_MIGRATION_RESUMABLE_PROTOCOL = "agent-migration/resumable-v2" as const;
export const AGENT_MIGRATION_CONTROL_SCHEMA_VERSION = "agent-migration-control/v2" as const;
/**
 * The one migration capability. A Computer advertises it in
 * `ready.migrationTransport.capabilities`; the Server starts a migration only
 * when both the source and the target advertise it. It covers the whole
 * protocol: streamed chunk upload/download, staged atomic commit, the transfer
 * summary, source workspace archive, active-lease reporting, and the
 * AGENT_MIGRATION_MAX_ARCHIVE_ENTRIES limit. The control manifest names it as
 * the capability a target needs to import the bundle.
 */
export const AGENT_MIGRATION_CAPABILITY = "migration/v3" as const;
/**
 * Advertised in `ready.migrationTransport.capabilities` by a Computer whose
 * control-manifest schema accepts `excludedIgnoredBySource` in the transfer
 * summary when it is a migration target. The Server sets the source lease's
 * `targetAcceptsIgnoreSources` only when the target advertises it.
 */
export const AGENT_MIGRATION_TARGET_IGNORE_SOURCES_CAPABILITY = "migration:target-ignore-sources-v1" as const;
/**
 * Advertised in `ready.migrationTransport.capabilities` by a Computer whose
 * control-manifest schema accepts `excludedIgnoredPartial` in the transfer
 * summary when it is a migration target. The Server sets the source lease's
 * `targetAcceptsIgnoredPartial` only when the target advertises it.
 */
export const AGENT_MIGRATION_TARGET_IGNORED_PARTIAL_CAPABILITY = "migration:target-ignored-partial-v1" as const;
/**
 * Advertised in `ready.migrationTransport.capabilities` by a Computer whose
 * control-manifest schema accepts `skippedUnreadable` in the transfer summary
 * when it is a migration target. The Server sets the source lease's
 * `targetAcceptsSkippedUnreadable` only when the target advertises it.
 */
export const AGENT_MIGRATION_TARGET_SKIPPED_UNREADABLE_CAPABILITY = "migration:target-skipped-unreadable-v1" as const;
/**
 * Advertised in `ready.migrationTransport.capabilities` by a Computer whose
 * control-manifest schema accepts `ignoreLinesNotApplied` in the transfer
 * summary when it is a migration target. The Server sets the source lease's
 * `targetAcceptsIgnoreLinesNotApplied` only when the target advertises it.
 */
export const AGENT_MIGRATION_TARGET_IGNORE_LINES_NOT_APPLIED_CAPABILITY = "migration:target-ignore-lines-not-applied-v1" as const;
/**
 * Advertised in `ready.migrationTransport.capabilities` by a Computer whose
 * control-manifest schema accepts `includedLargest` in the transfer summary
 * when it is a migration target. The Server sets the source lease's
 * `targetAcceptsIncludedLargest` only when the target advertises it.
 */
export const AGENT_MIGRATION_TARGET_INCLUDED_LARGEST_CAPABILITY = "migration:target-included-largest-v1" as const;
/**
 * Advertised in `ready.migrationTransport.capabilities` by a Computer whose
 * control-manifest schema accepts the Phase 0 measures (`changeMeasure`,
 * `classBytes`, `hashMeasure`) in the transfer summary when it is a migration
 * target. The Server sets the source lease's `targetAcceptsPhase0Measure`
 * only when the target advertises it.
 */
export const AGENT_MIGRATION_TARGET_PHASE0_MEASURE_CAPABILITY = "migration:target-phase0-measure-v1" as const;
/**
 * Advertised in `ready.migrationTransport.capabilities` by a Computer that, as a
 * migration source, writes the source lease's `userIgnoreAdditions` into the
 * agent's `.raftbackupignore.user` before it packs (./agentMigrationUserIgnore).
 */
export const AGENT_MIGRATION_SOURCE_USER_IGNORE_CAPABILITY = "migration:source-user-ignore-v1" as const;
/**
 * Advertised in `ready.migrationTransport.capabilities` by a Computer whose
 * daemon and CLI let the agent retry, once, a migration that failed because
 * its workspace was too big (`raft migration retry`, ./agentMigrationRetry).
 * The Server accepts the retry only when the failed migration's SOURCE
 * advertises it (the agent runs and trims its workspace there), and only then
 * does the failed receipt tell the agent it can.
 */
export const AGENT_MIGRATION_AGENT_RETRY_CAPABILITY = "migration:agent-retry-v1" as const;
/**
 * Reconciler step 14 (Q-H). Advertised in `ready.migrationTransport.capabilities`
 * by a Computer that, as a migration source, stops the agent only once it is
 * quiet: it holds new deliveries and reminders for that agent and waits for
 * it to be idle (the step 13 drain, for one agent), at most
 * AGENT_MIGRATION_SOURCE_DRAIN_MAX_MS, then stops it. It waits only when the
 * source lease carries `sourceDrainUntil`: the Server sends that only for a
 * migration it gave the longer prep window (so an old Server's migration is
 * stopped at once, as before, and never aborted at its prep deadline while
 * the source still waits).
 */
export const AGENT_MIGRATION_SOURCE_DRAIN_CAPABILITY = "migration:source-drain-v1" as const;
/**
 * Two-pass move (#wg-agent-migration:#32 §C). Advertised in
 * `ready.migrationTransport.capabilities` by a Computer that, as a migration
 * source, copies the workspace once while the agent still runs (pass 1,
 * between /resumable/precopy/begin and /end) and then sends only what changed
 * after it stops the agent. The Server offers precopy (lease `precopy`) only
 * when the source advertises this and AGENT_MIGRATION_SOURCE_DRAIN_CAPABILITY,
 * the target advertises AGENT_MIGRATION_TARGET_PRECOPY_CAPABILITY, and
 * agent_migration_precopy_v0 is on for the server when the move starts.
 */
export const AGENT_MIGRATION_SOURCE_PRECOPY_CAPABILITY = "migration:source-precopy-v1" as const;
/** Target half of the two-pass move: it stages pass 1 and merges pass 2 into it before the flip. */
export const AGENT_MIGRATION_TARGET_PRECOPY_CAPABILITY = "migration:target-precopy-v1" as const;
/** How long pass 1 may run, from migration start. Past it messages queue and the source should give pass 1 up. */
export const AGENT_MIGRATION_PRECOPY_BUDGET_MS = 60 * 60 * 1000;
/** The longest a migration source waits for its agent to be quiet: the step 13 drain cap (the daemon clamps to it too). */
export const AGENT_MIGRATION_SOURCE_DRAIN_MAX_MS = COMPUTER_UPGRADE_DRAIN_MAX_DEADLINE_MS;
export const AGENT_MIGRATION_DEFAULT_CHUNK_BYTES = 8 * 1024 * 1024;
export const AGENT_MIGRATION_MIN_CHUNK_BYTES = 1024 * 1024;
export const AGENT_MIGRATION_MAX_CHUNKS = 2_048;
export const AGENT_MIGRATION_MAX_CONTROL_MANIFEST_BYTES = 512 * 1024;
export const AGENT_MIGRATION_MAX_ARCHIVE_ENTRIES = 2_000_000;
export const AGENT_MIGRATION_COMMIT_MARKER_PATH = ".raft-migration/commit-v1.json" as const;
export const AGENT_MIGRATION_BUNDLE_CONTENT_TYPE =
  "application/vnd.raft.agent-migration-bundle+tar+gzip" as const;
/**
 * Advertised in `ready.migrationTransport.capabilities` by a Computer that can
 * send and receive an encrypted workspace bundle (#wg-agent-migration:#35,
 * agentMigrationBundleEncryption.ts). An encrypted control manifest names it
 * beside AGENT_MIGRATION_CAPABILITY in `capability.required`, so an older
 * target refuses the manifest (MIGRATION_CONTROL_CAPABILITY_UNSUPPORTED)
 * instead of gunzipping ciphertext. The Server encrypts a generation only when
 * both ends advertise it and its flag is on; it says so in each lease's
 * `bundleEncryption`.
 */
export const AGENT_MIGRATION_BUNDLE_ENCRYPTION_CAPABILITY = "migration:bundle-encryption-v1" as const;
/** The control manifest's `encryption.scheme` and the lease's `bundleEncryption.scheme`. */
export const AGENT_MIGRATION_BUNDLE_ENCRYPTION_SCHEME = "agent-migration-aead/v1" as const;
/** An encrypted bundle's `bundle.contentType`: chunks are AES-256-GCM sealed tar+gzip. */
export const AGENT_MIGRATION_ENCRYPTED_BUNDLE_CONTENT_TYPE =
  "application/vnd.raft.agent-migration-bundle+tar+gzip+aead" as const;
/** The AES-GCM tag each encrypted chunk carries after its ciphertext. */
export const AGENT_MIGRATION_BUNDLE_AEAD_TAG_BYTES = 16;
/**
 * Plaintext bytes per encrypted chunk: 8 MiB - 16, so each sealed chunk (with
 * its tag) is at most AGENT_MIGRATION_DEFAULT_CHUNK_BYTES and the Server's
 * per-chunk limit and `chunkSizeBytes` keep their meaning (ciphertext bytes).
 */
export const AGENT_MIGRATION_ENCRYPTED_PLAINTEXT_CHUNK_BYTES =
  AGENT_MIGRATION_DEFAULT_CHUNK_BYTES - AGENT_MIGRATION_BUNDLE_AEAD_TAG_BYTES;

/**
 * The control manifest's `encryption` block. Stored with the manifest (the
 * Server keeps it in its database), so it holds only public values and
 * ciphertext: never the data key or a private key. Byte fields are base64url
 * without padding.
 */
export interface AgentMigrationBundleEncryption {
  scheme: typeof AGENT_MIGRATION_BUNDLE_ENCRYPTION_SCHEME;
  aead: "aes-256-gcm";
  plaintextChunkBytes: typeof AGENT_MIGRATION_ENCRYPTED_PLAINTEXT_CHUNK_BYTES;
  /** 32 random bytes, new for every transfer run; salts the chunk-key derivation. */
  runSalt: string;
  /** The target's X25519 public key for this transport generation (32 bytes). */
  recipientPublicKey: string;
  /** The source's one-run X25519 public key (32 bytes). */
  ephemeralPublicKey: string;
  /** 12 bytes. */
  wrapNonce: string;
  /** AES-256-GCM(KEK, data key): 32 bytes and a 16-byte tag. */
  wrappedKey: string;
}

export interface AgentMigrationControlChunk {
  index: number;
  offsetBytes: number;
  sizeBytes: number;
  sha256: string;
}

export interface AgentMigrationControlManifest {
  schemaVersion: typeof AGENT_MIGRATION_CONTROL_SCHEMA_VERSION;
  protocol: typeof AGENT_MIGRATION_RESUMABLE_PROTOCOL;
  identity: {
    migrationId: string;
    migrationGeneration: string;
    leaseId: string;
    agentId: string;
    sourceMachineId: string;
    targetMachineId: string;
  };
  capability: {
    /**
     * migration/v3; then the encryption capability exactly when `encryption`
     * is present; then AGENT_MIGRATION_TARGET_PRECOPY_CAPABILITY exactly when
     * `precopy` is present (a released daemon refuses a list it does not know
     * before extracting).
     */
    required:
      | readonly [typeof AGENT_MIGRATION_CAPABILITY]
      | readonly [typeof AGENT_MIGRATION_CAPABILITY, typeof AGENT_MIGRATION_BUNDLE_ENCRYPTION_CAPABILITY]
      | readonly [typeof AGENT_MIGRATION_CAPABILITY, typeof AGENT_MIGRATION_TARGET_PRECOPY_CAPABILITY]
      | readonly [typeof AGENT_MIGRATION_CAPABILITY, typeof AGENT_MIGRATION_BUNDLE_ENCRYPTION_CAPABILITY, typeof AGENT_MIGRATION_TARGET_PRECOPY_CAPABILITY];
  };
  bundle: {
    /** AGENT_MIGRATION_ENCRYPTED_BUNDLE_CONTENT_TYPE exactly when `encryption` is present. */
    contentType: typeof AGENT_MIGRATION_BUNDLE_CONTENT_TYPE | typeof AGENT_MIGRATION_ENCRYPTED_BUNDLE_CONTENT_TYPE;
    /** Bytes as stored: ciphertext when `encryption` is present. */
    totalBytes: number;
    sha256: string;
    chunkSizeBytes: number;
    chunks: AgentMigrationControlChunk[];
  };
  archive: {
    format: "tar+gzip";
    entryCount: number;
    expandedBytes: number;
    maxEntryBytes: number;
    allowedEntryTypes: ["file", "symlink"];
  };
  transferSummary: AgentMigrationTransferSummary;
  commit: {
    mode: "atomic-rename";
    markerPath: typeof AGENT_MIGRATION_COMMIT_MARKER_PATH;
    requireWholeBundleDigest: true;
    requireAllChunkDigests: true;
    existingWorkspace: "idle-or-same-commit";
  };
  /**
   * Present exactly when the bundle is encrypted (AGENT_MIGRATION_BUNDLE_ENCRYPTION_CAPABILITY).
   * `bundle.sha256`, `totalBytes` and every `chunks[].sha256` then describe ciphertext.
   */
  encryption?: AgentMigrationBundleEncryption;
  /**
   * Pass 2 of a two-pass move only (#wg-agent-migration:#32 §C4): the sha256
   * of the pass-1 control the target staged; the target merges this bundle
   * into that staging. Exactly `{ controlSha256 }`. The Server accepts it only
   * on a migration that offered precopy (so its target advertised
   * AGENT_MIGRATION_TARGET_PRECOPY_CAPABILITY at the start) and whose target
   * reported that pass-1 control staged. A control with it lists
   * AGENT_MIGRATION_TARGET_PRECOPY_CAPABILITY in `capability.required`, so a
   * target without that capability (one downgraded after it staged pass 1)
   * refuses it before extracting: every daemon checks `capability.required`
   * exactly, while unknown fields such as this one are ignored. Never on a
   * pass-1 control or a retransmit round.
   */
  precopy?: AgentMigrationPrecopyControlRef;
}

export interface AgentMigrationPrecopyControlRef {
  controlSha256: string;
}

/**
 * Two-pass move, pass 2's authoritative check (#wg-agent-migration:#32 §00.6
 * (1), PLAN-twopass PR 5): a target whose merged staging does not match the
 * source's final manifest asks for those entries again, at most this many
 * rounds, in the same downtime window; then the move fails before the flip.
 */
export const AGENT_MIGRATION_PRECOPY_RETRANSMIT_MAX_ROUNDS = 2;
/** Entries one retransmit round may ask for (indexes into the final manifest). More: the move fails before the flip. */
export const AGENT_MIGRATION_PRECOPY_RETRANSMIT_MAX_ENTRIES = 10_000;

/**
 * One retransmit round, as the Server keeps it (`agent_migrations.precopy_retransmits`).
 * Entries are indexes into the final manifest (never paths: the Server sees no
 * workspace path). Its chunks live under
 * `…/resumable/<gen>/precopy/retransmit/<round>/chunks/<i>`.
 */
export interface AgentMigrationPrecopyRetransmitRound {
  migrationGeneration: string;
  /** The generation's transport session (its chunk keys' prefix), for the chunk cleanup after a reprovision. */
  sessionId: string;
  round: number;
  /** The final manifest the indexes refer to (`precopy-delta-v1.json` `final.manifestSha256`). */
  finalManifestSha256: string;
  entries: number[];
  requestedAt: string;
  /** Every chunk a PUT URL was issued for, in index order. */
  chunks: Array<{ index: number; sizeBytes: number; sha256: string }>;
  control?: AgentMigrationControlManifest;
  controlSha256?: string;
  completedAt?: string;
}

/**
 * Why a migration moves its workspace in plaintext (#wg-agent-migration:#35
 * §6.5), the Server's count of what stands between it and encryption. Checked
 * in this order: a hosted target first, then each Computer's capability, then
 * the flag (so `flag_off` means both Computers could have encrypted;
 * `flag_unavailable` the same, but the flag could not be read, so the start
 * fell back to plaintext).
 */
export const AGENT_MIGRATION_BUNDLE_PLAINTEXT_REASONS = [
  "hosted_target",
  "source_capability_missing",
  "target_capability_missing",
  "flag_off",
  "flag_unavailable",
] as const;
export type AgentMigrationBundlePlaintextReason = typeof AGENT_MIGRATION_BUNDLE_PLAINTEXT_REASONS[number];

/**
 * The Server's bundle-encryption decision for a migration
 * (`agent_migrations.transport_bundle_encryption`), made once at its start and
 * kept across re-provisioned generations (§6.1). Encrypted: the target's
 * X25519 public key for `targetKeyGeneration` once it posted it (first one
 * stands; a key of another generation is no key). Only public values: the
 * data key and every private key stay on the Computers.
 */
export type AgentMigrationTransportBundleEncryption =
  | {
    scheme: typeof AGENT_MIGRATION_BUNDLE_ENCRYPTION_SCHEME;
    /** base64url, 32 bytes, an X25519 public key. */
    targetPublicKey?: string;
    targetKeyGeneration?: string;
  }
  | { scheme: "none"; reason: AgentMigrationBundlePlaintextReason };

export interface AgentMigrationChunkReceipt {
  migrationId: string;
  migrationGeneration: string;
  leaseId: string;
  chunkIndex: number;
  sizeBytes: number;
  sha256: string;
  role: "source" | "target";
}

export interface AgentMigrationSourceQuiesceReceipt {
  schemaVersion: "agent-migration-quiesce/v1";
  migrationId: string;
  migrationGeneration: string;
  agentId: string;
  sourceMachineId: string;
  sourceRuntimeState: "stopped";
  stoppedAt: string;
  actor: "migration";
  launchSessionIdentity: string;
  expectedRuntimeRevision: string;
}
