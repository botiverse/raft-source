// Worker v1 step 2: turning runtimes on for Workers on a Computer (PUT
// /servers/:id/machines/:machineId/worker-runtimes; the server's
// computerSettingsService.ts). Kept beside machineStore (which holds the
// Computer), not in it.
import api from "../api/client";
import { useMachineStore } from "./machineStore";
import type { Machine } from "./machineStore";
import { useServerStore } from "./serverStore";

/**
 * Turn on exactly `runtimes` for Workers on a Computer: shown at once, put
 * back as it was when the server refuses (the error is thrown for the caller
 * to say), then the Computer as the server answers it.
 */
export async function setMachineWorkerRuntimes(machineId: string, runtimes: string[]): Promise<void> {
  const serverId = useServerStore.getState().current?.id;
  if (!serverId) throw new Error("No server selected");
  const previous = useMachineStore.getState().machines.find((m) => m.id === machineId)?.workerRuntimesTurnedOn;
  const apply = (update: (machine: Machine) => Machine) => useMachineStore.setState((state) => ({
    machines: state.machines.map((m) => (m.id === machineId ? update(m) : m)),
  }));
  apply((m) => ({ ...m, workerRuntimesTurnedOn: runtimes }));
  try {
    const { data } = await api.put<{ machine: Machine | null }>(`/servers/${serverId}/machines/${machineId}/worker-runtimes`, { runtimes });
    const machine = data?.machine ?? null;
    if (machine) apply((m) => ({ ...m, ...machine }));
  } catch (error) {
    apply((m) => ({ ...m, workerRuntimesTurnedOn: previous }));
    throw error;
  }
}
