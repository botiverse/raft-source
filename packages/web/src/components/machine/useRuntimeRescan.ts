import { useCallback, useEffect, useRef, useState } from "react";
import { clearClockTimeout, setClockTimeout } from "@botiverse/raft-shared";
import type { MachineRuntimeDetection } from "../../store/machineStore";

/**
 * task #1268 / #587: asking a Computer to detect its runtimes again (the
 * Computer page's Retry, onboarding's Check again).
 *
 * One `running` state from the press until the Computer answers: the request
 * in flight, then the wait for its next report. An answer is a change of
 * `answerKey` from what the press saw; callers build it from what the
 * Computer reports (runtimeDetectionAnswerKey), never from object identity:
 * a machine-list refetch replaces every machine object with the same data.
 * Exits:
 * - 403 → `forbidden`, 409 → `offline`, no HTTP response → `not_sent`, any
 *   other HTTP failure → `failed`, straight away;
 * - 200 but no answer within RESCAN_NO_RESULT_MS → `no_result`; from a
 *   Computer that never reports detection (`answers: false`, an older one:
 *   no `runtimeDetection`) no answer can come, so the wait ends `idle`
 *   instead: done, not a failure.
 * An answer clears a failure too (an offline Computer that comes back reports
 * its new state). State is never written after unmount.
 */
export const RESCAN_NO_RESULT_MS = 10_000;

export type RuntimeRescanError = "forbidden" | "offline" | "not_sent" | "failed" | "no_result";

export type RuntimeRescanState =
  | { status: "idle" }
  | { status: "running" }
  | { status: "failed"; error: RuntimeRescanError };

// refusal-ok: status only: 403 not allowed, 409 the Computer offline, any other answer a failure.
export function describeRescanError(error: unknown): RuntimeRescanError {
  const status = (error as { response?: { status?: number } } | null)?.response?.status;
  if (status === 403) return "forbidden";
  if (status === 409) return "offline";
  if (typeof status === "number") return "failed";
  return "not_sent";
}

/** What the Computer last reported about detection: the server stamps each report (`updatedAtMs`). */
export function runtimeDetectionAnswerKey(detection: Pick<MachineRuntimeDetection, "status" | "updatedAtMs"> | null | undefined): string {
  return detection ? `${detection.status}@${detection.updatedAtMs ?? ""}` : "none";
}

export function useRuntimeRescan(
  answerKey: string,
  request: () => Promise<unknown>,
  { answers = true }: { answers?: boolean } = {},
): { state: RuntimeRescanState; rescan: () => void } {
  // What the press saw: a different answer since then is the Computer's
  // answer, so whatever was running or failed is over (derived, not stored).
  const [pressed, setPressed] = useState<{ state: RuntimeRescanState; answerKey: string } | null>(null);
  const mounted = useRef(true);
  // Each press gets a number; a newer press makes older answers moot.
  const attempt = useRef(0);
  const timer = useRef<unknown>(null);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      clearClockTimeout(timer.current);
      timer.current = null;
    };
  }, []);

  const rescan = useCallback(() => {
    const mine = ++attempt.current;
    clearClockTimeout(timer.current);
    timer.current = null;
    const set = (state: RuntimeRescanState) => {
      if (mounted.current && attempt.current === mine) setPressed({ state, answerKey });
    };
    set({ status: "running" });
    void Promise.resolve().then(request).then(
      () => {
        if (!mounted.current || attempt.current !== mine) return;
        timer.current = setClockTimeout(() => {
          timer.current = null;
          set(answers ? { status: "failed", error: "no_result" } : { status: "idle" });
        }, RESCAN_NO_RESULT_MS);
      },
      (error: unknown) => set({ status: "failed", error: describeRescanError(error) }),
    );
  }, [answerKey, answers, request]);

  const state: RuntimeRescanState = pressed && pressed.answerKey === answerKey ? pressed.state : { status: "idle" };
  return { state, rescan };
}
