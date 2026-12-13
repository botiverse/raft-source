import { useCallback, useEffect, useRef, useState } from "react";
import { reportContextViewClicked, reportContextViewMenuOpened } from "../../utils/contextViewTrace";
import type { ContextViewMenuStatus } from "../../utils/contextViewTrace";
import { loadAgentContextViewStatus, useAgentContextViewStatus } from "./agentContextViewStatus";
import type { AgentContextViewStatusEntry } from "./agentContextViewStatus";

/** The check's state as the trace names it (`undefined` entry: not asked yet, so still pending). */
function menuStatus(entry: AgentContextViewStatusEntry | undefined): ContextViewMenuStatus {
  if (entry?.status) return "allowed";
  if (entry?.status === null) return "not_allowed";
  if (entry?.failed && !entry.pending) return "failed";
  return "pending";
}

export type ViewContextMenuActionState =
  | { kind: "hidden" }
  | { kind: "open"; onOpen: () => void }
  | { kind: "retry"; retrying: boolean; onRetry: () => void };

/**
 * Shared headless state & telemetry hook for the "View context" action in both
 * the desktop `ContextMenu` (`ViewContextMenuGroup`) and the phone bottom sheet
 * (`MessageActionSheet`). Mount only while the menu/sheet is open so the check
 * runs once per opening and reports `slock.context_view` accurately.
 */
export function useViewContextMenuAction(agentId: string, onOpen: () => void): ViewContextMenuActionState {
  const entry = useAgentContextViewStatus(agentId);
  const [openedAt] = useState(() => Date.now());
  const reported = useRef(false);
  const status = menuStatus(entry);

  useEffect(() => {
    void loadAgentContextViewStatus(agentId);
  }, [agentId]);

  useEffect(() => {
    if (reported.current || status === "pending") return;
    reported.current = true;
    reportContextViewMenuOpened(status, Date.now() - openedAt);
  }, [openedAt, status]);

  useEffect(() => () => {
    if (!reported.current) reportContextViewMenuOpened("pending", Date.now() - openedAt);
  }, [openedAt]);

  const handleOpen = useCallback(() => {
    reportContextViewClicked();
    onOpen();
  }, [onOpen]);

  const handleRetry = useCallback(() => {
    void loadAgentContextViewStatus(agentId, { force: true });
  }, [agentId]);

  if (entry?.status?.state === "unavailable" && entry.status.reason === "unsupported_runtime") {
    return { kind: "hidden" };
  }
  if (entry?.status) {
    return { kind: "open", onOpen: handleOpen };
  }
  if (entry?.failed) {
    return { kind: "retry", retrying: entry.pending === true, onRetry: handleRetry };
  }
  return { kind: "hidden" };
}
