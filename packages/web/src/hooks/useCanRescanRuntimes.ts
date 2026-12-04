import { useAuthStore } from "../store/authStore";
import type { Machine } from "../store/machineStore";
import { isMachineController } from "../utils/canManageMachine";
import { useServerPermissions } from "./useServerPermissions";

/**
 * Whether the current user may ask this machine to detect its runtimes again:
 * the rescan route's rule (servers.ts: the machine's controller or the
 * editMachines capability), never the broader canManageMachine.
 */
export function useCanRescanRuntimes(machine: Machine | null | undefined): boolean {
  const { capabilities } = useServerPermissions();
  const currentUserId = useAuthStore((s) => s.user?.id ?? null);
  return !!machine && (capabilities.editMachines || isMachineController(machine, currentUserId));
}
