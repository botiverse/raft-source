import { useCallback, useEffect, useRef } from "react";
import { useCanRescanRuntimes } from "../../hooks/useCanRescanRuntimes";
import type { RuntimeFormV2State } from "../../hooks/useRuntimeFormV2";
import { useMachineStore } from "../../store/machineStore";
import { runtimeDetectionAnswerKey, useRuntimeRescan } from "../machine/useRuntimeRescan";

/**
 * The runtime field's rescan (↻). RuntimeConfigFields calls it itself with its
 * `machineId`, so every agent form (create, onboarding's Create Cindy, Edit
 * runtime config) has it without wiring it. The Computer is read from the
 * machine store; no id, or one the store does not hold, means no ↻.
 * Offered while the Computer is online to whoever the rescan route lets ask
 * (useCanRescanRuntimes: its controller, or editMachines); otherwise no ↻.
 *
 * Busy from the press until the Computer has answered and finished detecting
 * (useRuntimeRescan, then no `pending` detection). The runtime list follows on
 * its own: the Computer's capabilities push changes `machine.runtimes`, which
 * keys the runtime-options read. The model list is asked again with
 * `?refresh=1` once it is over, as after an Upgrade
 * (RuntimeFormV2OutdatedUpgrade), so a model a new CLI lists shows, once the
 * form is ready and the model source is not already being fetched; not after
 * a press the server refused or never got.
 */
export function useRuntimeFormRescan(
  machineId: string | null,
  form: RuntimeFormV2State | undefined,
): { rescan: (() => void) | undefined; rescanning: boolean } {
  const machine = useMachineStore((s) => (machineId ? s.machines.find((candidate) => candidate.id === machineId) : undefined));
  const rescanRuntimes = useMachineStore((s) => s.rescanRuntimes);
  const canRescan = useCanRescanRuntimes(machine) && machine?.status === "online";
  const request = useCallback(async () => {
    if (machineId) await rescanRuntimes(machineId);
  }, [machineId, rescanRuntimes]);
  const detection = machine?.runtimeDetection ?? null;
  // An older Computer reports no detection: the wait running out is done (and refreshes the models), not a failure.
  const { state, rescan } = useRuntimeRescan(runtimeDetectionAnswerKey(detection), request, { answers: detection !== null });
  const rescanning = state.status === "running" || detection?.status === "pending";
  // The request refused or never sent; a Computer that did not answer in time may still have detected again.
  const refused = state.status === "failed" && state.error !== "no_result";

  // Set by a press, cleared once its model refresh is sent (or the press was
  // refused). Until the form is ready and no model source is already being
  // fetched, it keeps waiting: a reload asked for meanwhile would be dropped
  // (useRuntimeFormV2's reloadSource skips a source in flight), and the first
  // load's answer may predate the new CLI.
  const awaitingModels = useRef(false);
  const press = useCallback(() => {
    awaitingModels.current = true;
    rescan();
  }, [rescan]);
  const retrySource = form?.status === "ready" ? form.retrySource : undefined;
  const modelSourceIds = form?.status === "ready"
    ? Object.values(form.sources).filter((source) => source.pointer === "/model").map((source) => source.sourceId).join("\0")
    : "";
  const modelSourceLoading = form?.status === "ready"
    && (form.retryingSourceIds ?? []).some((sourceId) => modelSourceIds.split("\0").includes(sourceId));
  useEffect(() => {
    if (!awaitingModels.current || rescanning) return;
    if (refused) {
      awaitingModels.current = false;
      return;
    }
    if (!retrySource || modelSourceLoading) return;
    awaitingModels.current = false;
    for (const sourceId of modelSourceIds ? modelSourceIds.split("\0") : []) retrySource(sourceId);
  }, [modelSourceIds, modelSourceLoading, refused, rescanning, retrySource]);

  return { rescan: canRescan ? press : undefined, rescanning: canRescan && rescanning };
}
