import { useCallback, useEffect, useRef, useState } from "react";
import type { KeyboardEvent } from "react";
import { useIntl } from "react-intl";
import { EllipsisVertical, Plus, RotateCcw, Trash2 } from "lucide-react";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger, PanelAction } from "@botiverse/raft-ui";
import type { Agent } from "../../store/agentStore";
import type { Machine } from "../../store/machineStore";
import Tooltip from "../../components/ui/Tooltip";
import { useDeferredTooltip } from "../../components/ui/DeferredTooltip";
import { CreateAgentDialog } from "../../components/agent/DeferredCreateAgentDialog";
import { trackAgentCreateOpened } from "../../analytics/journey";
import type { UpgradeCard, RestartState } from "./computersRackTypes";
import { DeleteComputerDialog } from "./DeleteComputerDialog";

type MenuOpenKey = "ArrowDown" | "ArrowUp" | "Enter" | " ";

/**
 * The row's … menu: the Computer page's own actions for this computer
 * (Create agent with this computer preselected, as the Computer page's agent
 * list does, while it is online: CreateAgentDialog would otherwise quietly
 * preselect another computer; Restart while it is online; Delete Computer, as on the Computer
 * page: DeleteComputerDialog). Absent when the viewer may do none of them.
 *
 * Mounts only the trigger button until clicked or keyboard-opened so rendering
 * dozens of rows skips mounting idle Base UI DropdownMenu trees on initial load.
 */
export function RackRowMenu({ machine, agents, canManage, canControl, upgrade, restartState }: {
  machine: Machine;
  agents: readonly Agent[];
  canManage: boolean;
  /** May restart it (canControlComputer): the server refuses a restart to the rest of canManage. */
  canControl: boolean;
  upgrade: UpgradeCard;
  restartState: RestartState;
}) {
  const { formatMessage } = useIntl();
  const { cardState } = upgrade;
  const { progress, restart } = restartState;
  const [menuState, setMenuState] = useState<{
    mounted: boolean;
    defaultOpen: boolean;
    openKey: MenuOpenKey | null;
  }>({ mounted: false, defaultOpen: false, openKey: null });
  const contentElRef = useRef<HTMLDivElement | null>(null);
  const [showDelete, setShowDelete] = useState(false);
  const openDelete = useCallback(() => setShowDelete(true), []);
  const closeDelete = useCallback(() => setShowDelete(false), []);
  const [showCreate, setShowCreate] = useState(false);
  const openCreate = useCallback(() => {
    trackAgentCreateOpened("computer_rack");
    setShowCreate(true);
  }, []);
  const closeCreate = useCallback(() => setShowCreate(false), []);
  const openMenu = useCallback(() => {
    setMenuState({ mounted: true, defaultOpen: true, openKey: null });
  }, []);
  const handleIdleKeyDown = useCallback((event: KeyboardEvent<HTMLElement>) => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp" || event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      setMenuState({ mounted: true, defaultOpen: true, openKey: event.key });
    }
  }, []);
  const handleMenuOpenChange = useCallback((open: boolean) => {
    if (!open) {
      setMenuState((current) => (
        current.defaultOpen || current.openKey !== null
          ? { ...current, defaultOpen: false, openKey: null }
          : current
      ));
    }
  }, []);
  useEffect(() => {
    if (!menuState.mounted || !menuState.openKey) return undefined;
    const focusEdge = menuState.openKey === "ArrowUp" ? "last" : "first";
    let cancelled = false;
    const focusItem = () => {
      if (cancelled) return;
      const items = contentElRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]:not([aria-disabled="true"])');
      if (!items || items.length === 0) return;
      const target = focusEdge === "last" ? items[items.length - 1] : items[0];
      if (target && document.activeElement !== target) {
        target.focus({ preventScroll: true });
      }
    };
    focusItem();
    const raf = typeof requestAnimationFrame === "function" ? requestAnimationFrame(focusItem) : null;
    return () => {
      cancelled = true;
      if (raf !== null && typeof cancelAnimationFrame === "function") cancelAnimationFrame(raf);
    };
  }, [menuState.mounted, menuState.openKey]);
  const {
    engaged: tooltipEngaged,
    defaultOpen: tooltipDefaultOpen,
    onOpenChange: handleTooltipOpenChange,
    triggerRef: tooltipTriggerRef,
    idleProps: tooltipIdleProps,
  } = useDeferredTooltip();
  if (!canManage) return <div className="size-8 shrink-0" aria-hidden="true" />;
  const canRestart = canControl && machine.isComputer === true && machine.status === "online" && cardState.kind !== "upgrading" && !progress;
  const menuLabel = formatMessage({ id: "agent.detail.moreActions" });
  const idleButton = (
    <PanelAction
      ref={tooltipTriggerRef}
      {...(tooltipEngaged ? undefined : tooltipIdleProps)}
      aria-label={menuLabel}
      aria-haspopup="menu"
      aria-expanded={false}
      data-testid={`rack-row-menu-${machine.id}`}
      onClick={openMenu}
      onKeyDown={handleIdleKeyDown}
    >
      <EllipsisVertical />
    </PanelAction>
  );
  return (
    <>
      {!menuState.mounted ? (
        tooltipEngaged
          ? <Tooltip defaultOpen={tooltipDefaultOpen} onOpenChange={handleTooltipOpenChange} content={menuLabel}>{idleButton}</Tooltip>
          : idleButton
      ) : (
        <DropdownMenu defaultOpen={menuState.defaultOpen} onOpenChange={handleMenuOpenChange}>
          <Tooltip content={menuLabel}>
            <DropdownMenuTrigger
              render={<PanelAction aria-label={menuLabel} data-testid={`rack-row-menu-${machine.id}`} />}
            >
              <EllipsisVertical />
            </DropdownMenuTrigger>
          </Tooltip>
          <DropdownMenuContent ref={contentElRef} side="bottom" align="end" sideOffset={4} aria-label={menuLabel}>
            {/* Create agent, then one divider; Restart and Delete Computer together below it. */}
            {machine.status === "online" && (
              <>
                <DropdownMenuItem onClick={openCreate} data-testid={`rack-row-create-agent-${machine.id}`}>
                  <Plus />
                  {formatMessage({ id: "machine.detail.create" })}
                </DropdownMenuItem>
                <DropdownMenuSeparator />
              </>
            )}
            {canRestart && (
              <DropdownMenuItem onClick={restart} data-testid={`rack-row-restart-${machine.id}`}>
                <RotateCcw />
                {formatMessage({ id: "machine.detail.restart" })}
              </DropdownMenuItem>
            )}
            <DropdownMenuItem onClick={openDelete} data-testid={`rack-row-delete-${machine.id}`}>
              <Trash2 />
              {formatMessage({ id: "machine.detail.deleteComputer" })}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      )}
      {showCreate && <CreateAgentDialog defaultMachineId={machine.id} onClose={closeCreate} />}
      {showDelete && <DeleteComputerDialog machine={machine} agents={agents} onClose={closeDelete} />}
    </>
  );
}
