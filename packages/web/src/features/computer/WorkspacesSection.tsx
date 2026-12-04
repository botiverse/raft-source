import { Badge, Button, Status } from "@botiverse/raft-ui";
import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { useIntl } from "react-intl";
import { RefreshCw, FolderOpen } from "lucide-react";
import Banner from "../../components/ui/Banner";
import Tooltip from "../../components/ui/Tooltip";
import { PHONE_MEDIA_QUERY } from "../../components/ui/NarrowDialog";
import { useMediaQuery } from "../../hooks/effectPrimitives";
import { useMachineStore } from "../../store/machineStore";
import type { MachineWorkspaceEntry } from "../../store/machineStore";
import ConfirmDialog from "../../components/ConfirmDialog";
import SectionHeader from "../../components/ui/SectionHeader";
import { formatFileSizeBytes } from "../../utils/fileSizePresentation";
import { WorkspaceDeleteButton } from "../../components/machine/WorkspaceDeleteButton";
import { DETAIL_EMPTY_NOTE_CLASS_NAME } from "./machineDetailClassNames";

const EMPTY_WORKSPACES: MachineWorkspaceEntry[] = [];

/** Workspace status → its Raft DS status light (active online, an orphan is
 *  the problem, stopped / deleted are offline stone). */
function workspaceStatusTone(status: MachineWorkspaceEntry["status"]): "success" | "warning" | "default" {
  if (status === "active") return "success";
  if (status === "orphan") return "warning";
  return "default";
}

// A filesystem path, not prose. Daemons before 1.0.46 do not report it and
// only ever kept workspaces under ~/.slock/agents/.
function workspaceLocation(ws: MachineWorkspaceEntry): string {
  return ws.displayPath ?? `~/.slock/agents/${ws.directoryName}/`;
}

// A partial scan (the Computer's file cap or time budget) counted less than is there.
function atLeastIfPartial(ws: MachineWorkspaceEntry, value: string, formatMessage: ReturnType<typeof useIntl>["formatMessage"]): string {
  return ws.partial ? formatMessage({ id: "machine.detail.atLeast" }, { value }) : value;
}

// #587 site 7: the workspace list is read by hand, never on open. A scan
// walks every agent workspace on the Computer (.git and node_modules too)
// and competes with working agents for the disk; the Computer bounds it
// (#triage:#592: 16 calls at once, 200k files, 8 s, then "at least"). So it is a Refresh: an icon button right of the title
// on a desktop; on a phone the Computer page's pull to refresh
// (MachineDetailPanel). A second press or pull while one runs starts nothing
// (machineStore). A failed scan says so, with Retry, over the last list read.
export function WorkspacesSection({ machineId, canManageMachines }: { machineId: string; canManageMachines: boolean }) {
  const { formatDate, formatMessage } = useIntl();
  const phone = useMediaQuery(PHONE_MEDIA_QUERY);
  const scanMachineWorkspaces = useMachineStore((s) => s.scanMachineWorkspaces);
  const deleteMachineWorkspace = useMachineStore((s) => s.deleteMachineWorkspace);
  const scannedList = useMachineStore((s) => s.machineWorkspaces[machineId]);
  const workspaces = scannedList ?? EMPTY_WORKSPACES;
  const loading = useMachineStore((s) => s.machineWorkspacesLoading[machineId]) ?? false;
  const failed = useMachineStore((s) => s.machineWorkspacesError[machineId]) ?? false;
  // A list read earlier in this session is still shown when the page opens
  // again; it is only as old as the last Refresh.
  const scanned = scannedList !== undefined;
  const [deleteTarget, setDeleteTarget] = useState<string | null>(null);

  const deleteEntry = deleteTarget
    ? workspaces.find((w: MachineWorkspaceEntry) => w.directoryName === deleteTarget)
    : null;

  const handleScan = useCallback(() => {
    void scanMachineWorkspaces(machineId);
  }, [machineId, scanMachineWorkspaces]);
  const refreshLabel = formatMessage({ id: "machine.detail.workspacesRefresh" });
  // Retry goes away under focus when its scan succeeds: focus moves to
  // Refresh (desktop) or the section (phone), not the page.
  const sectionRef = useRef<HTMLDivElement>(null);
  const refreshRef = useRef<HTMLButtonElement>(null);
  const retryFocusedRef = useRef(false);
  useLayoutEffect(() => {
    if (failed || !retryFocusedRef.current) return;
    retryFocusedRef.current = false;
    if (document.activeElement === null || document.activeElement === document.body) {
      (refreshRef.current ?? sectionRef.current)?.focus();
    }
  }, [failed]);
  const noteRetryFocused = useCallback(() => { retryFocusedRef.current = true; }, []);
  // Some browsers blur an element as it is removed: forget the focus only
  // after the hand-off above has had its look.
  const noteRetryBlurred = useCallback(() => {
    setTimeout(() => { retryFocusedRef.current = false; }, 0);
  }, []);

  const handleDelete = useCallback(async () => {
    if (!deleteTarget) return;
    await deleteMachineWorkspace(machineId, deleteTarget);
    setDeleteTarget(null);
  }, [deleteMachineWorkspace, deleteTarget, machineId]);
  const closeDeleteDialog = useCallback(() => setDeleteTarget(null), []);

  const formatWorkspaceStatus = (status: MachineWorkspaceEntry["status"]) => {
    switch (status) {
      case "active":
        return formatMessage({ id: "machine.detail.workspaceStatus.active" });
      case "stopped":
        return formatMessage({ id: "machine.detail.workspaceStatus.stopped" });
      case "deleted":
        return formatMessage({ id: "machine.detail.workspaceStatus.deleted" });
      case "orphan":
        return formatMessage({ id: "machine.detail.workspaceStatus.orphan" });
      default:
        return status;
    }
  };

  const sortedWorkspaces = [...workspaces].sort((a: MachineWorkspaceEntry, b: MachineWorkspaceEntry) => {
    const order: Record<string, number> = { orphan: 0, deleted: 1, stopped: 2, active: 3 };
    return (order[a.status] ?? 3) - (order[b.status] ?? 3);
  });

  const orphanCount = workspaces.filter((w: MachineWorkspaceEntry) => w.status === "orphan").length;
  const deletedCount = workspaces.filter((w: MachineWorkspaceEntry) => w.status === "deleted").length;

  return (
    <div ref={sectionRef} tabIndex={-1} className="outline-none" data-testid="machine-workspaces">
      <SectionHeader
        className="mb-2"
        icon={<FolderOpen size={14} className="text-foreground-muted" />}
        label={formatMessage({ id: "machine.detail.agentWorkspaces" })}
        action={phone ? undefined : (
          <Tooltip content={refreshLabel}>
            <Button
              ref={refreshRef}
              variant="ghost"
              size="icon-md"
              onClick={handleScan}
              loading={loading}
              loadingLabel={formatMessage({ id: "common.refreshing" })}
              aria-label={formatMessage({ id: "machine.detail.workspacesRefreshLabel" })}
              data-testid="machine-workspaces-refresh"
            >
              <RefreshCw aria-hidden="true" />
            </Button>
          </Tooltip>
        )}
      />

      {failed && (
        // Raft's own request failed: a recoverable problem, in the list's
        // place, with Retry. It answers the person's own press, so it is
        // announced.
        <Banner
          intent="warning"
          density="sm"
          className="mb-2"
          data-testid="machine-workspaces-error"
          title={formatMessage({ id: "machine.detail.workspacesScanFailed" })}
          actions={(
            <Button
              variant="ghost"
              size="sm"
              onClick={handleScan}
              onFocus={noteRetryFocused}
              onBlur={noteRetryBlurred}
              loading={loading}
              loadingLabel={formatMessage({ id: "common.refreshing" })}
            >
              {formatMessage({ id: "statusLine.retry" })}
            </Button>
          )}
        />
      )}

      {!scanned && loading && !failed && (
        // A first scan: on a phone nothing else says it is running.
        <div className={DETAIL_EMPTY_NOTE_CLASS_NAME} data-testid="machine-workspaces-first-scan">
          {formatMessage({ id: "common.refreshing" })}
        </div>
      )}

      {!scanned && !loading && !failed && (
        <div className={DETAIL_EMPTY_NOTE_CLASS_NAME}>
          {formatMessage({ id: phone ? "machine.detail.workspacesPromptPull" : "machine.detail.workspacesPromptRefresh" })}
        </div>
      )}

      {scanned && workspaces.length === 0 && (
        <div className={DETAIL_EMPTY_NOTE_CLASS_NAME}>
          {formatMessage({ id: "machine.detail.noWorkspaceDirectories" })}
        </div>
      )}

      {scanned && orphanCount > 0 && (
        <Banner intent="warning" density="sm" className="mb-2">
          {formatMessage(
            { id: "machine.detail.orphanWorkspaceBanner" },
            { count: orphanCount, strong: (chunks) => <strong key="strong">{chunks}</strong> },
          )}
        </Banner>
      )}

      {scanned && deletedCount > 0 && (
        <Banner intent="info" density="sm" live={false} className="mb-2">
          {formatMessage(
            { id: "machine.detail.deletedWorkspaceBanner" },
            { count: deletedCount, strong: (chunks) => <strong key="strong">{chunks}</strong> },
          )}
        </Banner>
      )}

      {sortedWorkspaces.length > 0 && (
        // One row per workspace (surface, hairline, container radius). A row
        // with no matching agent is the problem: orange-soft; a retained
        // deleted agent's row sits on the sunken surface.
        <div className="stack-y-1.5">
          {sortedWorkspaces.map((ws: MachineWorkspaceEntry) => (
            <div
              key={ws.directoryName}
              className={`flex items-center gap-3 rounded-container border border-line-hairline px-3 py-2.5 ${
                ws.status === "orphan"
                  ? "bg-warning-soft"
                  : ws.status === "deleted"
                    ? "bg-fill-muted"
                    : "bg-layer-card"
              }`}
            >
              <FolderOpen size={16} className="shrink-0 text-foreground-muted" aria-hidden="true" />
              <div className="flex-1 min-w-0">
                <div className="flex min-w-0 items-center gap-2">
                  <span className="truncate text-callout font-semibold text-foreground">
                    {ws.agentName || ws.directoryName}
                  </span>
                  {/* Raft DS StatusChip: soft wash + square pixel + one word. */}
                  <Badge appearance="soft" variant={workspaceStatusTone(ws.status)}>
                    <Status size="md" variant={workspaceStatusTone(ws.status)} aria-hidden="true" />
                    {formatWorkspaceStatus(ws.status)}
                  </Badge>
                </div>
                <div className="mt-0.5 break-all font-mono text-mono-meta text-foreground-hint">
                  {workspaceLocation(ws)}
                </div>
                {ws.status === "deleted" && (
                  <div className="mt-0.5 text-caption text-foreground-muted">
                    {formatMessage({ id: "machine.detail.agentDeletedWorkspaceRetained" })}
                  </div>
                )}
                {ws.status === "orphan" && (
                  <div className="mt-0.5 text-caption font-semibold text-warning-strong">
                    {formatMessage({ id: "machine.detail.noMatchingAgentRecord" })}
                  </div>
                )}
                <div className="mt-0.5 flex items-center gap-3 font-mono text-mono-meta text-foreground-hint">
                  <span>{atLeastIfPartial(ws, formatFileSizeBytes(ws.totalSizeBytes, formatMessage), formatMessage)}</span>
                  <span>{atLeastIfPartial(ws, formatMessage({ id: "machine.detail.fileCount" }, { count: ws.fileCount }), formatMessage)}</span>
                  <span>
                    {formatMessage(
                      { id: "machine.detail.modifiedDate" },
                      {
                        date: formatDate(ws.lastModified, {
                          month: "short",
                          day: "numeric",
                        }),
                      },
                    )}
                  </span>
                </div>
              </div>
              {canManageMachines && (
                <WorkspaceDeleteButton directoryName={ws.directoryName} onRequestDelete={setDeleteTarget} />
              )}
            </div>
          ))}
        </div>
      )}

      {deleteTarget && (
        <ConfirmDialog
          title={formatMessage({ id: "machine.detail.deleteWorkspaceConfirmTitle" })}
          message={formatMessage(
            { id: "machine.detail.deleteWorkspaceMessage" },
            { name: deleteEntry?.agentName || deleteTarget },
          )}
          confirmLabel={formatMessage({ id: "machine.detail.deleteWorkspaceTitle" })}
          loadingLabel={formatMessage({ id: "machine.detail.deleting" })}
          onConfirm={handleDelete}
          onClose={closeDeleteDialog}
        />
      )}
    </div>
  );
}
