import {
  AGENT_MIGRATION_AGENT_RETRY_CAPABILITY,
  AGENT_MIGRATION_BUNDLE_ENCRYPTION_CAPABILITY,
  AGENT_MIGRATION_CAPABILITY,
  AGENT_MIGRATION_SOURCE_DRAIN_CAPABILITY,
  AGENT_MIGRATION_SOURCE_PRECOPY_CAPABILITY,
  AGENT_MIGRATION_SOURCE_USER_IGNORE_CAPABILITY,
  AGENT_MIGRATION_TARGET_PRECOPY_CAPABILITY,
  AGENT_MIGRATION_TARGET_IGNORE_SOURCES_CAPABILITY,
  AGENT_MIGRATION_TARGET_IGNORED_PARTIAL_CAPABILITY,
  AGENT_MIGRATION_TARGET_SKIPPED_UNREADABLE_CAPABILITY,
  AGENT_MIGRATION_TARGET_IGNORE_LINES_NOT_APPLIED_CAPABILITY,
  AGENT_MIGRATION_TARGET_INCLUDED_LARGEST_CAPABILITY,
  AGENT_MIGRATION_TARGET_PHASE0_MEASURE_CAPABILITY,
} from "@botiverse/raft-shared";

/**
 * What this daemon advertises in `ready.migrationTransport.capabilities`
 * (core.ts). Other daemon code that depends on one of them (the Cleaner's
 * size-failure reminder naming `raft migration retry`) reads it here, so
 * dropping a capability also drops what relies on it.
 */
export const DAEMON_MIGRATION_TRANSPORT_CAPABILITIES: readonly string[] = [
  AGENT_MIGRATION_CAPABILITY,
  AGENT_MIGRATION_TARGET_IGNORE_SOURCES_CAPABILITY,
  AGENT_MIGRATION_TARGET_IGNORED_PARTIAL_CAPABILITY,
  AGENT_MIGRATION_TARGET_SKIPPED_UNREADABLE_CAPABILITY,
  AGENT_MIGRATION_TARGET_IGNORE_LINES_NOT_APPLIED_CAPABILITY,
  AGENT_MIGRATION_TARGET_INCLUDED_LARGEST_CAPABILITY,
  AGENT_MIGRATION_TARGET_PHASE0_MEASURE_CAPABILITY,
  AGENT_MIGRATION_SOURCE_USER_IGNORE_CAPABILITY,
  AGENT_MIGRATION_SOURCE_DRAIN_CAPABILITY,
  // Two-pass move (#wg-agent-migration:#32 PLAN-twopass). Source: pass 1
  // while the agent runs, then /precopy/end and today's drain, then pass 2 as
  // a hashed delta of a staged pass 1. Target: stages pass 1, merges pass 2
  // into it, checks the result against the source's final manifest
  // (retransmit rounds), and refuses a delta it has no staging for (PR 5).
  AGENT_MIGRATION_SOURCE_PRECOPY_CAPABILITY,
  AGENT_MIGRATION_TARGET_PRECOPY_CAPABILITY,
  // `raft migration retry` (the bundled CLI) and the Cleaner reminder that names it.
  AGENT_MIGRATION_AGENT_RETRY_CAPABILITY,
  // Sends and receives an encrypted bundle when the lease carries `bundleEncryption`.
  AGENT_MIGRATION_BUNDLE_ENCRYPTION_CAPABILITY,
];

/**
 * Phase 2 of bundle encryption (#wg-agent-migration:#35 §6.2), off until a
 * person decides the switch: when on, this daemon refuses every migration
 * lease without `bundleEncryption` and every control manifest without an
 * `encryption` block (MIGRATION_BUNDLE_ENCRYPTION_REQUIRED), whatever the
 * lease says about the other Computer. It ships with the daemon build and no
 * Server flag can turn it off, so a Server bug or misconfiguration cannot
 * downgrade a migration to plaintext. (A Server under an attacker's control is
 * out of scope: §2.2.)
 */
export const DAEMON_REQUIRES_MIGRATION_BUNDLE_ENCRYPTION = false;

/** Whether this daemon lets its agents retry a size-failed migration themselves. */
export function daemonOffersAgentMigrationRetry(): boolean {
  return DAEMON_MIGRATION_TRANSPORT_CAPABILITIES.includes(AGENT_MIGRATION_AGENT_RETRY_CAPABILITY);
}
