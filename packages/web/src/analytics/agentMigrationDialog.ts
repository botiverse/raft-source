// Move an Agent to another Computer (cindyz, 2026-11-22): the dialog's funnel
// before a move starts (RFC-067 registry: agent_migration_dialog_*). One
// `opened` per opening and at most one `closed` for it: the first close wins
// (a started move is never followed by a dismiss). None when the page goes
// away with the dialog open. The targets it offered (how many online
// computers, whether the cloud) go on the close, read then: what the person
// saw when they decided; at opening the machine list and the cloud gate may
// still be loading. Started moves and how they end are the server's
// `agent_migrations` rows; a Free server's gate is `paywall_*`. No agent,
// computer or server id is sent.

import { AGENT_MIGRATION_DIALOG_MAX_TARGET_COUNT } from "@botiverse/raft-shared";
import type { ProductEventProperties } from "@botiverse/raft-shared";
import { getProductEventServerId, trackEvent } from "./track";

export type AgentMigrationDialogEntry = ProductEventProperties<"agent_migration_dialog_opened">["entry"];
export type AgentMigrationDialogOutcome = ProductEventProperties<"agent_migration_dialog_closed">["outcome"];
export type AgentMigrationDialogStep = ProductEventProperties<"agent_migration_dialog_closed">["step"];

export interface AgentMigrationDialogSession {
  readonly entry: AgentMigrationDialogEntry;
  /** The server the dialog opened in: its close goes there too. */
  readonly serverId: string | undefined;
  closed: boolean;
}

/** Records the opening and returns the session its close is recorded against. */
export function trackAgentMigrationDialogOpened(entry: AgentMigrationDialogEntry): AgentMigrationDialogSession {
  const session: AgentMigrationDialogSession = { entry, serverId: getProductEventServerId(), closed: false };
  if (session.serverId) trackEvent("agent_migration_dialog_opened", { entry }, { serverId: session.serverId });
  return session;
}

/** What the dialog offered as targets at the close. */
export interface AgentMigrationDialogTargets {
  /** Online computers offered (the source excluded); clamped here. */
  readonly targetCount: number;
  readonly cloudOffered: boolean;
}

/** Records how the dialog closed, once per session; later calls do nothing. */
export function trackAgentMigrationDialogClosed(
  session: AgentMigrationDialogSession | null,
  outcome: AgentMigrationDialogOutcome,
  step: AgentMigrationDialogStep,
  targets: AgentMigrationDialogTargets,
): void {
  if (!session || session.closed) return;
  session.closed = true;
  if (!session.serverId) return;
  const target_count = Math.max(0, Math.min(AGENT_MIGRATION_DIALOG_MAX_TARGET_COUNT, Math.trunc(targets.targetCount)));
  trackEvent(
    "agent_migration_dialog_closed",
    { entry: session.entry, outcome, step, target_count, cloud_offered: targets.cloudOffered },
    { serverId: session.serverId },
  );
}
