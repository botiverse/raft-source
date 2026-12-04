import { useCallback, useState } from "react";
import { useIntl } from "react-intl";

import { showToast } from "../../components/toastBridge";
import { useAuthStore } from "../../store/authStore";
import { useMachineStore } from "../../store/machineStore";
import type { Machine } from "../../store/machineStore";

/** Who connected it, by the server's rule: the attacher of a managed Computer, else the row's registrant. */
function isConnector(machine: Machine, userId: string | null): boolean {
  if (!userId) return false;
  return machine.isComputer ? machine.computerAttachedByCurrentUser === true : machine.userId === userId;
}

/**
 * "Make it mine" (the server's claim rule): whoever connected a Public
 * Computer may make themselves its owner. Shared by the Owner row and the
 * Runtimes for Workers section; a refusal says so in a toast.
 */
export function useClaimComputer(machine: Machine): { canClaim: boolean; claiming: boolean; claim: () => void } {
  const { formatMessage } = useIntl();
  const currentUserId = useAuthStore((s) => s.user?.id ?? null);
  const setMachineOwner = useMachineStore((s) => s.setMachineOwner);
  const [claiming, setClaiming] = useState(false);
  const canClaim = (machine.ownerUserId ?? null) === null && isConnector(machine, currentUserId);
  const run = useCallback(async () => {
    if (!currentUserId) return;
    setClaiming(true);
    try {
      await setMachineOwner(machine.id, currentUserId);
    } catch {
      showToast({ title: formatMessage({ id: "machine.owner.makeMineFailed" }), type: "error" });
    } finally {
      setClaiming(false);
    }
  }, [currentUserId, formatMessage, machine.id, setMachineOwner]);
  const claim = useCallback(() => void run(), [run]);
  return { canClaim, claiming, claim };
}

