import { useEffect } from "react";
import { useMachineStore } from "../../store/machineStore";
import type { Machine } from "../../store/machineStore";
import { startVisiblePoll } from "../../utils/visiblePoll";
import type { ServerSetupRuntimeStatus, ServerSetupSurface } from "./serverSetupProjection";

/**
 * Polling cadence on `computer_runtime` once a computer is connected:
 * - Fast (3 s) while runtime detection has not settled (`checking`, `unknown`,
 *   or Computer-reported `pending`), matching `CONNECT_POLL_INTERVAL_MS`.
 * - Moderate (5 s) when the server answered `not_ready`/`error`, so installing
 *   a runtime or pressing "Check again" (10 s timeout) on the standalone Native
 *   WebView (which mounts no realtime socket bridge) resolves promptly.
 */
export const RUNTIME_DETECT_POLL_INTERVAL_MS = 3_000;
export const RUNTIME_RECHECK_POLL_INTERVAL_MS = 5_000;

export function buildMachineSetupSignature(machines: readonly Machine[]): string {
  return machines
    .map((machine) => {
      const detection = machine.runtimeDetection;
      const detectionKey = detection ? `${detection.status}@${detection.updatedAtMs ?? ""}` : "";
      return `${machine.id}:${machine.status}:${machine.runtimes.join(",")}:${detectionKey}`;
    })
    .sort()
    .join("|");
}

export function isServerSetupRuntimeReady(status: ServerSetupRuntimeStatus): boolean {
  return status === "ready_recommended" || status === "ready_other";
}

export function isServerSetupRuntimePending(
  status: ServerSetupRuntimeStatus,
  detectionStatus: "pending" | "complete" | "incomplete" | null | undefined,
): boolean {
  return status === "checking" || status === "unknown" || detectionStatus === "pending";
}

/**
 * Keeps the `computer_runtime` onboarding step synchronized with live machine
 * capabilities and `setup-projection` across both the main Web app (where a
 * `machine:updated` push can be missed across app/tab switches) and the
 * standalone Native WebView (`/s/:slug/onboarding`, which mounts no socket
 * bridge).
 *
 * 1. Re-reads `setup-projection` (holding `create_agent` in pending state so
 *    the connect log can tick off runtimes before Next) whenever the machine
 *    signature changes — including `runtimeDetection` transitions even when
 *    `runtimes` itself stays empty.
 * 2. Once a computer is connected on `computer_runtime` (where
 *    `useComputerConnectionWatch` stops polling), continues visible polling of
 *    `loadMachines()` + `refreshProjection(true)` while runtime readiness is
 *    not yet ready, and refreshes immediately on `visibilitychange` / `focus`.
 *    Stops as soon as the server reports a ready runtime or the step leaves
 *    `computer_runtime`.
 */
export function useComputerRuntimeSetupSync({
  gateStep,
  machines,
  computerConnected,
  runtimeStatus,
  runtimeDetectionStatus,
  loadMachines,
  refreshProjection,
}: {
  gateStep: ServerSetupSurface | null;
  machines: readonly Machine[];
  computerConnected: boolean;
  runtimeStatus: ServerSetupRuntimeStatus;
  runtimeDetectionStatus: "pending" | "complete" | "incomplete" | null | undefined;
  loadMachines: () => Promise<void>;
  refreshProjection: (holdCreateAgent?: boolean) => Promise<boolean>;
}): void {
  const machineSignature = buildMachineSetupSignature(machines);

  // Re-read the projection whenever the machines change OR the step we are standing on
  // changes. Watching the machines alone had a hole: the effect also runs on mount, when
  // the projection has not arrived yet, and its guard made it return without doing
  // anything. If the computer was already online by then, the signature never changed
  // again — so nothing ever re-fetched, and Next stayed dead while the log cheerfully
  // ticked "connected / runtimes detected" (which reads the machine list, not the
  // projection). Resuming a deferred setup lands in exactly that shape.
  useEffect(() => {
    if (gateStep !== "computer_runtime") return;
    void refreshProjection(true);
  }, [machineSignature, gateStep, refreshProjection]);

  const runtimeReady = isServerSetupRuntimeReady(runtimeStatus);
  const pollIntervalMs = isServerSetupRuntimePending(runtimeStatus, runtimeDetectionStatus)
    ? RUNTIME_DETECT_POLL_INTERVAL_MS
    : RUNTIME_RECHECK_POLL_INTERVAL_MS;

  useEffect(() => {
    if (gateStep !== "computer_runtime" || !computerConnected || runtimeReady) return;

    let cancelled = false;
    let inFlight = false;

    const tick = () => {
      if (cancelled || inFlight) return;
      inFlight = true;
      const sigBefore = buildMachineSetupSignature(useMachineStore.getState().machines);
      void loadMachines()
        .catch(() => undefined)
        .then(async () => {
          if (cancelled) return;
          const sigAfter = buildMachineSetupSignature(useMachineStore.getState().machines);
          // When machines changed, the machineSignature effect above already triggers
          // refreshProjection(true). Refresh directly when the signature did not change
          // (e.g., server verdict settled or a previous projection read failed transiently).
          if (sigAfter === sigBefore) {
            await refreshProjection(true);
          }
        })
        .finally(() => {
          inFlight = false;
        });
    };

    const stopPoll = startVisiblePoll(tick, {
      intervalMs: pollIntervalMs,
      refreshOnFocus: true,
    });
    return () => {
      cancelled = true;
      stopPoll();
    };
  }, [gateStep, computerConnected, runtimeReady, pollIntervalMs, loadMachines, refreshProjection]);
}
