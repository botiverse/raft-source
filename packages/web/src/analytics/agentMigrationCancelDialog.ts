// Cancel a running move (cindyz, 2026-11-22): the confirm's funnel (RFC-067
// registry: agent_migration_cancel_dialog_*). One `opened` per opening and at
// most one `closed` for it: the first close wins. `confirmed` is recorded once
// the cancel request was accepted (before the status re-read, which may make
// the parent stop rendering the dialog); `failed` when the request was refused
// or errored, while the dialog stays open with the error, so a Keep (or a
// confirm that works) after it records nothing more. None when the dialog goes
// away on its own: the move can no longer be canceled, or the page went away.
// Whether it is a move to the cloud is read at opening (a move keeps its kind).
// Which moves ended canceled is the server's `agent_migrations`. No agent,
// computer or server id is sent.

import type { ProductEventProperties } from "@botiverse/raft-shared";
import { getProductEventServerId, trackEvent } from "./track";

export type AgentMigrationCancelDialogOutcome = ProductEventProperties<"agent_migration_cancel_dialog_closed">["outcome"];
export type AgentMigrationLogEntry = ProductEventProperties<"agent_migration_log_opened">["entry"];

export interface AgentMigrationCancelDialogSession {
  readonly hosted: boolean;
  /** The server the dialog opened in: its close goes there too. */
  readonly serverId: string | undefined;
  closed: boolean;
}

/** Records the opening and returns the session its close is recorded against. */
export function trackAgentMigrationCancelDialogOpened(hosted: boolean): AgentMigrationCancelDialogSession {
  const session: AgentMigrationCancelDialogSession = { hosted, serverId: getProductEventServerId(), closed: false };
  if (session.serverId) trackEvent("agent_migration_cancel_dialog_opened", { hosted }, { serverId: session.serverId });
  return session;
}

/** Records how the confirm closed, once per session; later calls do nothing. */
export function trackAgentMigrationCancelDialogClosed(
  session: AgentMigrationCancelDialogSession | null,
  outcome: AgentMigrationCancelDialogOutcome,
): void {
  if (!session || session.closed) return;
  session.closed = true;
  if (!session.serverId) return;
  trackEvent("agent_migration_cancel_dialog_closed", { hosted: session.hosted, outcome }, { serverId: session.serverId });
}

/** A View migration log link was clicked (the log's route has no page_viewed). */
export function trackAgentMigrationLogOpened(entry: AgentMigrationLogEntry): void {
  trackEvent("agent_migration_log_opened", { entry });
}
