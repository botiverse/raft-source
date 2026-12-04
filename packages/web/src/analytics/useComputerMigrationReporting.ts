import { useEffect } from "react";
import type { DesktopComputerBridge } from "@botiverse/raft-shared";
import { afterFirstScreen } from "../boot/deferredUi";
import { getDesktopBridge } from "../utils/desktopBridge";
import { useServerStore } from "../store/serverStore";

/**
 * Mounted once inside a server (MainLayout): off Raft Desktop nothing happens.
 * On Desktop, loads `computerMigration.ts` (and `@botiverse/raft-shared`'s
 * `PRODUCT_EVENT_REGISTRY` validator) after the first screen is done so the
 * 78 KB product-event schema stays out of the startup bundle.
 */
export function useComputerMigrationReporting(): void {
  const serverId = useServerStore((s) => s.current?.id);
  useEffect(() => {
    if (!serverId) return;
    let computer: DesktopComputerBridge | null | undefined;
    try {
      computer = getDesktopBridge()?.computer;
    } catch {
      return;
    }
    if (!computer || typeof computer.claimMigrationReports !== "function" || typeof computer.ackMigrationReports !== "function") {
      return;
    }
    let stopped = false;
    let stop: (() => void) | undefined;
    afterFirstScreen(() => {
      if (stopped) return;
      void import("./computerMigration").then(({ startComputerMigrationReporting }) => {
        if (!stopped) stop = startComputerMigrationReporting(computer, serverId);
      }).catch(() => undefined);
    }, `computer-migration:${serverId}`);
    return () => {
      stopped = true;
      stop?.();
    };
  }, [serverId]);
}
