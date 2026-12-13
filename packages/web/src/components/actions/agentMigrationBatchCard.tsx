// An agent:migrate_batch card (#wg-agent-migration:#31), the frame's part of
// it. Its spec's one button, Check and confirm (intent migrate_agent_batch),
// opens the confirm page (AgentMigrationBatchDialog). A person's confirm there
// is what marks the card executed, on the server: the web never calls
// mark-executed for this type. While the batch runs (executed, result
// `running`) the card stays open, reads Running, and, as a done card shows no
// spec button, the frame draws its own View progress, which opens the same
// page with each move's state and Stop. Since action-card.v1 schemaVersion 11
// the result can hold that button itself (`open` of intent
// migrate_agent_batch_progress, which runs `open` below): the frame then draws
// none (today's builder does not put it in the result yet). Who may press: as for any card
// (useActionCardAccess: a guest never, the type's authority being
// migrateAgents); confirm checks every move's agent and the page marks the
// ones this person may not move.

import { useCallback, useMemo, useState } from "react";
import type { ComponentProps, ReactNode } from "react";
import { useIntl } from "react-intl";
import { Button, MessageActionCardActions } from "@botiverse/raft-ui";
import type { ActionCardMetadata } from "@botiverse/raft-shared";
import { lazyDialog } from "../../boot/deferredUi";
import type { AgentMigrationBatchDialog as AgentMigrationBatchDialogComponent } from "./AgentMigrationBatchDialog";
import type { ActionCardDialogFunnel } from "./actionCardIntentFlows";

// Opened from a card on a click, by few people: loaded only then.
const AgentMigrationBatchDialog = lazyDialog<ComponentProps<typeof AgentMigrationBatchDialogComponent>>(
  () => import("./AgentMigrationBatchDialog").then((module) => ({ default: module.AgentMigrationBatchDialog })),
);

export interface AgentMigrationBatchCard {
  /** The batch runs: the header says Running and the card does not fold. */
  running: boolean;
  /**
   * The header's word for a confirmed batch, in place of the success-green
   * Done: Running (information) while it runs; stopped on a failure (warning)
   * or by a person (muted) when it ended without every move done. Null
   * otherwise (completed reads Done).
   */
  headerStatus: { variant: "information" | "warning" | "muted"; label: string } | null;
  /** Whether the card is a batch card: the spec's migrate_agent_batch(_progress) has a page to open. */
  available: boolean;
  /** Opens the confirm page (the spec button's intent; on a running batch, its progress). */
  open: () => void;
  /** View progress, while the batch runs, for a viewer who may act on the card; null otherwise. */
  actions: ReactNode;
  /** The confirm page, while it is open. */
  dialog: ReactNode;
}

export function useAgentMigrationBatchCard({ metadata, canOperateCard, dialogFunnel, resultHasProgress }: {
  metadata: ActionCardMetadata;
  canOperateCard: boolean;
  dialogFunnel: ActionCardDialogFunnel;
  /** The card's result has its own View progress (`open` migrate_agent_batch_progress): the frame draws none. */
  resultHasProgress: boolean;
}): AgentMigrationBatchCard {
  const { formatMessage } = useIntl();
  const action = metadata.action.type === "agent:migrate_batch" ? metadata.action : null;
  const result = metadata.result?.kind === "agent-migration-batch" ? metadata.result : null;
  const running = action !== null && metadata.state === "executed" && result?.state === "running";
  const [isOpen, setIsOpen] = useState(false);
  const executed = action !== null && metadata.state === "executed";
  const headerStatus = running ? { variant: "information" as const, label: formatMessage({ id: "agent.migrationBatch.status.running" }) }
    : executed && result?.state === "stopped_on_failure"
    ? { variant: "warning" as const, label: formatMessage({ id: "agent.migrationBatch.state.stoppedOnFailure" }) }
    : executed && result?.state === "cancelled"
      ? { variant: "muted" as const, label: formatMessage({ id: "agent.migrationBatch.state.cancelled" }) }
      : null;

  const open = useCallback(() => {
    if (!action) return;
    dialogFunnel.open();
    setIsOpen(true);
  }, [action, dialogFunnel]);
  const close = useCallback(() => {
    dialogFunnel.close();
    setIsOpen(false);
  }, [dialogFunnel]);

  const actions = running && canOperateCard && !resultHasProgress ? (
    <MessageActionCardActions data-action-card-stack="actions">
      <Button type="button" size="md" variant="outline" className="max-w-full" onClick={open} data-action-card-frame-button="view-progress">
        {formatMessage({ id: "agent.migrationBatch.viewProgress" })}
      </Button>
    </MessageActionCardActions>
  ) : null;

  const revision = useMemo(() => [metadata.state, metadata.result], [metadata.state, metadata.result]);
  const dialog = action && isOpen ? (
    <AgentMigrationBatchDialog
      batchId={action.batchId}
      // The server redraws the card as moves finish (result) and on withdraw or expiry (state only): the page reads the batch again.
      revision={revision}
      onClose={close}
      onConfirmStart={dialogFunnel.submitStart}
      onConfirmed={dialogFunnel.succeeded}
      onConfirmFailed={dialogFunnel.submitError}
    />
  ) : null;

  return { running, headerStatus, available: action !== null, open, actions, dialog };
}
