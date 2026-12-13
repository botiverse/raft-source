/**
 * Worker v1 step 2: the Computer page's "Runtimes for Workers". One switch
 * per runtime the Computer reports (and any already turned on), each the
 * server's list (`workerRuntimesTurnedOn`, PUT .../worker-runtimes; rules in
 * the server's computerSettingsService.ts). An agent's Workers can always use
 * the agent's own runtime: that needs no switch, and the section says so.
 *
 * Raft DS › Forms, settings that apply at once: a switch saves itself; once
 * stored, its new value is the confirmation; when the server refuses, the
 * switch goes back (setMachineWorkerRuntimes) and the failure is said under
 * its row (ImmediateSaveStatus) until the next change.
 *
 * The switches are disabled when this viewer may not change them
 * (`canChangeWorkerRuntimes`, the server's own decision), and the last row
 * names who can (DS writing: a line that names who can act stays): the
 * Owner (or an owner or admin), or, on a Public Computer, any member, with
 * "Make it mine" for whoever connected it (the Owner row's action). Another
 * page's change arrives with `machine:updated` (the machine list reloads).
 */
import { Button, FormSection, Separator, ListRow, ListRowBody, ListRowDescription, ListRowGroup, ListRowTitle, Switch, helperText } from "@botiverse/raft-ui";
import { WORKER_V1_FEATURE_FLAG_KEY, getRuntimeDisplayName } from "@botiverse/raft-shared";
import { useCallback, useId, useMemo } from "react";
import { useIntl } from "react-intl";

import { ImmediateSaveStatus, apiErrorText, useImmediateSave } from "../../components/settings/ImmediateSetting";
import { useMachineStore } from "../../store/machineStore";
import type { Machine } from "../../store/machineStore";
import { setMachineWorkerRuntimes } from "../../store/machineWorkerRuntimes";
import { useClaimComputer } from "./useClaimComputer";
import { workerRuntimeRows } from "./workerRuntimeRows";
import { useServerFeatureFlag } from "../../store/serverFeatureFlags";
import { RuntimeBrandIcon } from "../../components/icons/RuntimeBrandIcon";

function WorkerRuntimeRow({ machine, runtime, canChange }: { machine: Machine; runtime: string; canChange: boolean }) {
  const { formatMessage } = useIntl();
  const idPrefix = useId();
  const { feedback, saving, run } = useImmediateSave();
  const checked = (machine.workerRuntimesTurnedOn ?? []).includes(runtime);
  const name = getRuntimeDisplayName(runtime);

  const handleCheckedChange = useCallback((next: boolean) => {
    // The whole list, from what the store holds now (another row's change included).
    const current = useMachineStore.getState().machines.find((m) => m.id === machine.id)?.workerRuntimesTurnedOn ?? [];
    const runtimes = next ? [...new Set([...current, runtime])] : current.filter((id) => id !== runtime);
    void run(
      () => setMachineWorkerRuntimes(machine.id, runtimes),
      (error) => apiErrorText(error, formatMessage({ id: "machine.workerRuntimes.saveFailed" }, { runtime: name })),
    );
  }, [formatMessage, machine.id, name, run, runtime]);

  return (
    <ListRow variant="plain" interactive={false} data-testid={`worker-runtime-row-${runtime}`}>
      <ListRowBody>
        <ListRowTitle id={`${idPrefix}-label`} className="flex items-center gap-2">
          <RuntimeBrandIcon runtimeId={runtime} className="size-4 text-foreground-muted" />
          <span className="truncate">{name}</span>
        </ListRowTitle>
        <ImmediateSaveStatus id={`${idPrefix}-status`} feedback={feedback} testId={`worker-runtime-status-${runtime}`} />
      </ListRowBody>
      <Switch
        checked={checked}
        disabled={!canChange || saving}
        onCheckedChange={handleCheckedChange}
        aria-labelledby={`${idPrefix}-label`}
        aria-describedby={`${idPrefix}-status`}
        data-testid={`worker-runtime-switch-${runtime}`}
      />
    </ListRow>
  );
}

/** Shown by a server that sends the list, while Workers are on for this server; nothing otherwise. */
export function MachineWorkerRuntimesSection({ machine }: { machine: Machine }) {
  const workersOn = useServerFeatureFlag(WORKER_V1_FEATURE_FLAG_KEY).enabled;
  if (!workersOn || machine.workerRuntimesTurnedOn === undefined) return null;
  return <WorkerRuntimesSection machine={machine} />;
}

function WorkerRuntimesSection({ machine }: { machine: Machine }) {
  const { formatMessage } = useIntl();
  const rows = useMemo(() => workerRuntimeRows(machine), [machine]);
  const canChange = machine.canChangeWorkerRuntimes === true;
  const { canClaim, claiming, claim } = useClaimComputer(machine);
  const ownerName = machine.owner?.name ?? null;
  const publicComputer = machine.workerRuntimesChangeBy !== "owner_or_admin" || !ownerName;
  const changeBy = publicComputer
    ? formatMessage({ id: "machine.workerRuntimes.changeBy.anyMember" })
    : formatMessage({ id: "machine.workerRuntimes.changeBy.owner" }, { name: ownerName });

  return (
    <>
    <FormSection
      className="px-(--surface-inset) py-4"
      title={formatMessage({ id: "machine.workerRuntimes.title" })}
      description={helperText(formatMessage({ id: "machine.workerRuntimes.ownRuntime" }), { why: "consequence", about: "Workers" })}
      data-testid="computer-worker-runtimes"
    >
      <ListRowGroup>
        {rows.length > 0
          ? rows.map((runtime) => <WorkerRuntimeRow key={runtime} machine={machine} runtime={runtime} canChange={canChange} />)
          : (
            <ListRow variant="plain" interactive={false} data-testid="computer-worker-runtimes-none">
              <ListRowBody>
                <ListRowDescription wrap>{formatMessage({ id: "machine.workerRuntimes.none" })}</ListRowDescription>
              </ListRowBody>
            </ListRow>
          )}
        <ListRow variant="plain" interactive={false}>
          <ListRowBody>
            <ListRowDescription wrap data-testid="computer-worker-runtimes-change-by">{changeBy}</ListRowDescription>
          </ListRowBody>
          {publicComputer && canClaim ? (
            <Button size="md" variant="default" loading={claiming} onClick={claim} data-testid="computer-worker-runtimes-make-mine">
              {formatMessage({ id: "machine.owner.makeMineButton" })}
            </Button>
          ) : null}
        </ListRow>
      </ListRowGroup>
    </FormSection>
    <Separator />
    </>
  );
}
