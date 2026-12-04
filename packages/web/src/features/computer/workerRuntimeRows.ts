import type { Machine } from "../../store/machineStore";

/** The runtimes the section lists: those the Computer reports, then any turned on it no longer reports, in that order. */
export function workerRuntimeRows(machine: Pick<Machine, "runtimes" | "workerRuntimesTurnedOn">): string[] {
  const reported = machine.runtimes ?? [];
  const turnedOn = machine.workerRuntimesTurnedOn ?? [];
  return [...new Set([...reported, ...turnedOn.filter((runtime) => !reported.includes(runtime))])];
}
