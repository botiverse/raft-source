import { useCallback, useEffect, useRef } from "react";
import { useIntl } from "react-intl";
import api from "../../api/client";
import { trackAgentMigrationCancelDialogClosed, trackAgentMigrationCancelDialogOpened } from "../../analytics/agentMigrationCancelDialog";
import type { AgentMigrationCancelDialogSession } from "../../analytics/agentMigrationCancelDialog";
import ConfirmDialog from "../ConfirmDialog";
import type { Machine } from "../../store/machineStore";
import { migrationSupportRef, migrationTargetLabel } from "./presentation";
import type { AgentMigrationNotice, AgentMigrationStatusResponse } from "./realtime";
import { canCancelMigration, isHostedMigration } from "./state";
import { MigrationReference } from "./MigrationReference";
import { refusalSentenceOf } from "../../utils/apiErrorResponse";

// A running migration bumps its revision at every step, so the revision the
// dialog opened with is often already stale when the user confirms. A stale
// rejection re-reads the status and retries for the same migration while it
// is still cancellable; anything else is surfaced as before.
const MAX_CANCEL_ATTEMPTS = 3;

function migrationErrorCode(error: unknown): string | undefined {
  return (error as { response?: { data?: { code?: string } } }).response?.data?.code;
}

export function AgentMigrationCancelDialog({
  agentId,
  notice,
  machines,
  onClose,
  onRefresh,
}: {
  agentId: string;
  notice: AgentMigrationNotice;
  machines: Machine[];
  onClose: () => void;
  onRefresh: () => Promise<void>;
}) {
  const { formatMessage } = useIntl();
  const source = migrationTargetLabel(formatMessage, machines, notice.sourceMachineId);
  const target = migrationTargetLabel(formatMessage, machines, notice.targetMachineId);
  const ref = migrationSupportRef(notice);
  // A move to the cloud is canceled only before the switch, and only the source computer has to confirm.
  const hosted = isHostedMigration(notice);

  // Product events (agent_migration_cancel_dialog_*): the section opens this
  // by mounting it (a move's Cancel), so being displayed is the opening:
  // recorded once on mount, the ref keeping a re-run of the effect
  // (StrictMode) from sending it twice. The close is recorded at most once:
  // `confirmed` or `failed` by the request, `kept` by a close without one.
  // When the section stops rendering it (the move can no longer be
  // canceled), nothing is recorded.
  const eventSession = useRef<AgentMigrationCancelDialogSession | null>(null);
  useEffect(() => {
    if (eventSession.current) return;
    eventSession.current = trackAgentMigrationCancelDialogOpened(hosted);
  }, [hosted]);
  // ConfirmDialog calls onClose for Keep, ×, Escape and after a confirm that
  // worked; after `confirmed` (or `failed`) this records nothing more.
  const close = useCallback(() => {
    trackAgentMigrationCancelDialogClosed(eventSession.current, "kept");
    onClose();
  }, [onClose]);

  const submit = useCallback(async () => {
    if (!canCancelMigration(notice)) return;
    let expectedRevision = notice.revision;
    for (let attempt = 1; ; attempt += 1) {
      try {
        await api.post(`/agents/${agentId}/migration/cancel`, {
          migrationRef: ref,
          expectedRevision,
        });
        // Accepted: recorded before the re-read, which may unmount the dialog.
        trackAgentMigrationCancelDialogClosed(eventSession.current, "confirmed");
        await onRefresh();
        return;
      } catch (nextError: unknown) {
        const code = migrationErrorCode(nextError);
        if (code === "MIGRATION_REVISION_STALE" && attempt < MAX_CANCEL_ATTEMPTS) {
          const latest = await api.get<AgentMigrationStatusResponse>(`/agents/${agentId}/migration`)
            .then(({ data }) => data.migration)
            .catch(() => null);
          if (latest && latest.migrationRef === ref && canCancelMigration(latest)) {
            expectedRevision = latest.revision;
            continue;
          }
        }
        // Refused for good (a confirm that worked and then failed to re-read stays `confirmed`):
        // recorded before the re-read, which may unmount the dialog.
        trackAgentMigrationCancelDialogClosed(eventSession.current, "failed");
        await onRefresh();
        // The server's sentence; without one, MIGRATION_REVISION_STALE (listed) still says "changed meanwhile".
        const message = refusalSentenceOf(nextError) ?? formatMessage({ id: code === "MIGRATION_REVISION_STALE" ? "agent.migration.cancelDialogStaleError" : "agent.migration.cancelDialogGenericError" });
        const technicalCode = code && /^[A-Za-z][A-Za-z0-9_-]{1,127}$/.test(code) ? code : null;
        throw new Error(technicalCode ? `${message} (${technicalCode})` : message);
      }
    }
  }, [agentId, formatMessage, notice, onRefresh, ref]);

  return (
    <ConfirmDialog
      title={formatMessage({ id: "agent.migration.cancelDialogTitle" })}
      confirmLabel={formatMessage({ id: "agent.migration.cancelDialogConfirm" })}
      loadingLabel={formatMessage({ id: "agent.migration.cancelDialogRequesting" })}
      cancelLabel={formatMessage({ id: "agent.migration.cancelDialogKeepAction" })}
      confirmVariant="warning"
      confirmDisabled={!canCancelMigration(notice)}
      maxWidthClass="max-w-md"
      plainMessage
      chromeLocale="active"
      onClose={close}
      onConfirm={submit}
      message={
        <div className="stack-y-3">
          {hosted ? (
            <>
              <p>{formatMessage({ id: "agent.migration.hosted.cancelDialogSafeMessage" }, { source })}</p>
              <p>{formatMessage({ id: "agent.migration.hosted.cancelDialogExplanation" }, { source })}</p>
            </>
          ) : (
            <p>{formatMessage({ id: "agent.migration.cancelDialogMessage" }, { source, target })}</p>
          )}
          <MigrationReference notice={notice} />
        </div>
      }
    />
  );
}
