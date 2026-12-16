import { useCallback, useRef } from "react";
import type { FocusEvent } from "react";
import { Button, DescriptionDetails, DescriptionItem, DescriptionList, DescriptionTerm, Spinner } from "@botiverse/raft-ui";
import { computerPlatformName } from "../../utils/computerDevice";
import { useIntl } from "react-intl";
import { formatRuntimeLabelWithStatus } from "../../utils/runtimeAvailabilityLabel";
import { isRuntimeDeprecatedOnServer, useServerRuntimeCatalog } from "../../hooks/useServerRuntimeCatalog";
import type { Machine } from "../../store/machineStore";
import type { useProfileStore } from "../../store/profileStore";
import type { ComputerReleaseNotes } from "@botiverse/raft-shared";
import type { useComputerUpgradeCard } from "../../components/machine/useComputerUpgradeCard";
import type { RuntimeRescanState } from "../../components/machine/useRuntimeRescan";
import SectionEyebrow from "../../components/ui/SectionEyebrow";
import AvatarSlot from "../../components/ui/AvatarSlot";
import ComputerReleaseNotesAffordance from "../../components/machine/ComputerReleaseNotesAffordance";
import MachineRuntimeChips from "../../components/machine/MachineRuntimeChips";
import type { MachineRuntimeChipsUpgradeAction } from "../../components/machine/MachineRuntimeChips";
import { DETAIL_HELP_CLASS_NAME } from "./machineDetailClassNames";
import { ComputerOwnerField } from "./ComputerOwnerField";
import { ComputerHandoverButton } from "./ComputerHandoverButton";
import { ComputerHandoverNotice } from "./ComputerHandoverNotice";
import { useComputerHandover } from "./useComputerHandover";

type UpgradeCard = ReturnType<typeof useComputerUpgradeCard>;

/** Where a press left focus: on the detection line, or nowhere (its button unmounted). */
function focusLeftByPress(line: HTMLElement | null): boolean {
  const active = document.activeElement;
  return active === null || active === document.body || (line !== null && active === line);
}

/** The Computer page's Info section: OS, version, runtime detection,
 *  detected runtimes, created date, who it is attached by and owner. */
export function MachineInfoSection({
  machine,
  computerVersionFact,
  releaseNotesForUpdate,
  versionTier,
  canManageMachines,
  runtimeDetection,
  canRescanRuntimes,
  rescanState,
  onRescanRuntimes,
  serverId,
  canViewRuntimeAccountUsage,
  runtimeChipsUpgradeAction,
  createdDate,
  openProfile,
}: {
  machine: Machine;
  computerVersionFact: UpgradeCard["computerVersionFact"];
  releaseNotesForUpdate: ComputerReleaseNotes | null;
  versionTier: UpgradeCard["versionTier"];
  canManageMachines: boolean;
  runtimeDetection: NonNullable<Machine["runtimeDetection"]> | null;
  canRescanRuntimes: boolean;
  rescanState: RuntimeRescanState;
  onRescanRuntimes: () => void;
  serverId: string | null;
  canViewRuntimeAccountUsage: boolean;
  runtimeChipsUpgradeAction: MachineRuntimeChipsUpgradeAction | null;
  createdDate: string;
  openProfile: ReturnType<typeof useProfileStore.getState>["openProfile"];
}) {
  const { formatMessage } = useIntl();
  // "(deprecated)" is this server's answer, as in the Detected runtimes chips below.
  const runtimeCatalog = useServerRuntimeCatalog(serverId);
  // Hand over (#599 PR B): read for managed Computers only; a raw daemon has no Attached by.
  const handover = useComputerHandover(serverId, machine.id, machine.isComputer === true);
  const detectionIncomplete = runtimeDetection !== null && runtimeDetection.status !== "complete";
  const detecting = runtimeDetection?.status === "pending" || rescanState.status === "running";
  const failure = !detecting && rescanState.status === "failed" ? rescanState.error : null;
  // The detection line: while detecting, incomplete, or a rescan failed. While
  // it shows, its Retry (or whom to ask) is the one control; Rescan in
  // Detected runtimes stands only while it does not.
  const detectionLineShown = machine.status === "online" && (detectionIncomplete || detecting || failure !== null);
  const canRetry = canRescanRuntimes && failure !== "forbidden" && failure !== "offline";
  const rescanShown = machine.status === "online" && canRescanRuntimes && !detectionLineShown;
  // A pressed Retry or Rescan unmounts as the line turns to "detecting": focus
  // moves to the line (which stays, or appears), and to Retry or Rescan when
  // one comes back (failure, an incomplete answer, a complete one). Where
  // none comes back, focus stays on the line. Focus only follows from where
  // the press left it (the line, or nowhere once the button unmounted): never
  // from a field the person moved on to, and never after the press ended
  // with no control to come back to (403, offline).
  const detectionLine = useRef<HTMLDivElement | null>(null);
  const focusFollowsPress = useRef(false);
  const detectionLineRef = useCallback((line: HTMLDivElement | null) => {
    detectionLine.current = line;
    if (line && focusFollowsPress.current && focusLeftByPress(null)) line.focus();
  }, []);
  const leaveLine = useCallback((event: FocusEvent<HTMLDivElement>) => {
    if (event.relatedTarget instanceof Node && !event.currentTarget.contains(event.relatedTarget)) focusFollowsPress.current = false;
  }, []);
  const retry = useCallback(() => {
    focusFollowsPress.current = true;
    detectionLine.current?.focus();
    onRescanRuntimes();
  }, [onRescanRuntimes]);
  const retryRef = useCallback((button: HTMLButtonElement | null) => {
    if (!button || !focusFollowsPress.current) return;
    focusFollowsPress.current = false;
    if (focusLeftByPress(detectionLine.current)) button.focus();
  }, []);
  // A press that ends with no control to come back to (offline, 403): its
  // reason mounting ends the press, so a later Rescan does not take focus.
  const pressEndedRef = useCallback((reason: HTMLSpanElement | null) => {
    if (reason) focusFollowsPress.current = false;
  }, []);
  return (
    <div className="px-(--surface-inset) py-4">
      <SectionEyebrow as="div" className="mb-3">
        {formatMessage({ id: "machine.detail.info" })}
      </SectionEyebrow>
      {/* Raft DS PropertyList (stacked): label 13/18 500 ink-3 above each
          value; what machines write (OS, versions, runtimes, dates) in
          Space Mono. Each fact is a raft-ui DescriptionList (vertical);
          a gap, not stack-y, spaces them: a DescriptionList sets its own
          margin to 0. */}
      <div className="flex flex-col gap-3">
        {/* OS */}
        {machine.os && (
          <DescriptionList>
            <DescriptionItem>
              <DescriptionTerm>{formatMessage({ id: "machine.detail.osLabel" })}</DescriptionTerm>
              <DescriptionDetails className="font-mono text-mono-meta">{computerPlatformName(machine.os)}</DescriptionDetails>
            </DescriptionItem>
          </DescriptionList>
        )}
        {/* Version — a managed Computer shows its `@botiverse/raft-computer`
            version (computerVersion), which is the one release number
            (docs/operations/computer-release-version.md). Rows connected
            with the retired standalone daemon show no version: there is no
            daemon release line left to compare against. */}
        {machine.isComputer && (
          <DescriptionList>
            <DescriptionItem>
              <DescriptionTerm>{formatMessage({ id: "machine.detail.computerVersion" })}</DescriptionTerm>
              <DescriptionDetails>
                {machine.computerVersion ? (
                  <div>
                    {/* An update needs handling, so both are orange; the words
                        keep them apart: "Update required" below the version
                        floor (what it takes is in the notice above), else
                        "Update available" (its target in the title). */}
                    <span className={`font-mono ${versionTier.kind !== "none" || computerVersionFact.kind === "outdated" ? "font-bold text-warning-strong" : "text-foreground"}`}>
                      v{machine.computerVersion}
                    </span>
                    {versionTier.kind !== "none" ? (
                      <>
                        {" "}
                        <span className="text-caption font-bold text-warning-strong" data-testid="computer-version-update-required">
                          · {formatMessage({ id: "machine.versionNotice.chipRequired" })}
                        </span>
                      </>
                    ) : null}
                    {versionTier.kind === "none" && computerVersionFact.kind === "outdated" && (
                      <>
                        {" "}
                        <span
                          className="text-caption font-bold text-warning-strong"
                          data-testid="computer-version-update-available"
                          title={formatMessage({ id: "machine.rack.version" }, { version: computerVersionFact.availableVersion })}
                        >
                          · {formatMessage({ id: "machine.detail.updateAvailable" })}
                        </span>
                      </>
                    )}
                    {releaseNotesForUpdate && machine.status !== "online" && (
                      <>
                        {" "}
                        <ComputerReleaseNotesAffordance notes={releaseNotesForUpdate} />
                      </>
                    )}
                  </div>
                ) : machine.status === "online" && versionTier.kind !== "none" ? (
                  /* Still silent after the wait: the version notice above
                     says it doesn't report one, so this line agrees. */
                  <span className="text-foreground-hint" data-testid="computer-version-not-reported">
                    {formatMessage({ id: "machine.detail.versionNotReported" })}
                  </span>
                ) : machine.status === "online" ? (
                  <span className="text-foreground-hint">
                    {formatMessage({ id: "machine.detail.readingVersion" })}
                  </span>
                ) : (
                  <span className="text-foreground-hint">—</span>
                )}
              </DescriptionDetails>
            </DescriptionItem>
          </DescriptionList>
        )}
        {/* Online, not a manager, newer version exists: say who can act
            (the offline card has its own admin-only line). */}
        {machine.isComputer && !canManageMachines && machine.status === "online" && computerVersionFact.kind === "outdated" && (
          <p className={DETAIL_HELP_CLASS_NAME} data-testid="computer-upgrade-ask-admin">
            {formatMessage(
              { id: "machine.detail.upgradeStatus.askAdmin" },
              { version: computerVersionFact.availableVersion },
            )}
          </p>
        )}
        {/* task #1268 / #587: detection state. pending / incomplete keep the
            last confirmed list below. A pressed Retry is the same "detecting"
            line as a pending push, until the Computer's answer is pushed (or
            the request fails, or no answer comes: useRuntimeRescan). One
            button, at the end of the line, only where the line can be fixed
            by pressing it again. After a complete detection, the line of a
            Rescan pressed in Detected runtimes. */}
        {detectionLineShown && (() => {
          return (
            <div className={`flex flex-wrap items-center gap-2 outline-none ${DETAIL_HELP_CLASS_NAME}`} data-testid="machine-runtime-detection" aria-live="polite" ref={detectionLineRef} onBlur={leaveLine} tabIndex={-1}>
              {detecting && <Spinner size="sm" aria-hidden="true" />}
              {(detecting || detectionIncomplete) && <span>
                {detecting
                  ? formatMessage({ id: "machine.detail.runtimeDetection.pending" })
                  : (runtimeDetection?.unfinishedRuntimes ?? []).length > 0
                    ? formatMessage(
                        { id: "machine.detail.runtimeDetection.incomplete" },
                        { runtimes: (runtimeDetection?.unfinishedRuntimes ?? []).map((id) => formatRuntimeLabelWithStatus(id, formatMessage, isRuntimeDeprecatedOnServer(id, runtimeCatalog))).join(", ") },
                      )
                    : formatMessage({ id: "machine.detail.runtimeDetection.incompleteNone" })}
              </span>}
              {failure && failure !== "forbidden" && (
                <span className="text-warning-strong" data-testid="machine-runtime-detection-rescan-error" ref={failure === "offline" ? pressEndedRef : undefined}>
                  {formatMessage({ id: failure === "offline" ? "machine.detail.runtimeDetection.rescanFailed.offline"
                    : "machine.detail.runtimeDetection.rescanFailed.generic" })}
                </span>
              )}
              {/* No permission, or the server said so (403): whom to ask instead of a button. */}
              {!detecting && ((detectionIncomplete && !canRescanRuntimes) || failure === "forbidden") && (
                <span className={failure === "forbidden" ? "text-warning-strong" : undefined} ref={failure === "forbidden" ? pressEndedRef : undefined} data-testid={failure === "forbidden" ? "machine-runtime-detection-rescan-error" : "machine-runtime-detection-rescan-hint"}>
                  {formatMessage({ id: "machine.detail.runtimeDetection.rescanNotAllowed" })}
                </span>
              )}
              {!detecting && canRetry && (
                <Button size="compact" variant="outline" type="button" onClick={retry} ref={retryRef}
                  data-testid="machine-runtime-detection-rescan">
                  {formatMessage({ id: "statusLine.retry" })}
                </Button>
              )}
            </div>
          );
        })()}
        {/* Detected Runtimes — Raft DS runtime tags drawn by the badge
            recipe: cyan-soft when detected, warning-soft when the computer
            predates an in-process runtime, stone-soft (on request) when
            not installed. */}
        <DescriptionList>
          <DescriptionItem>
            <DescriptionTerm>
              {formatMessage({ id: "machine.detail.detectedRuntimes" })}
              {/* Rescan stands here whenever it can be pressed and the
                  detection line above is not showing its own control (a CLI
                  upgraded outside Raft): a status-line action, as Retry on
                  that line, 8px after the label. The span keeps the term's
                  pull for an icon help button (-5px) off this outlined one. */}
              {rescanShown && (
                <span className="ms-0.5 inline-flex">
                  <Button size="compact" variant="outline" type="button" onClick={retry} ref={retryRef}
                    data-testid="machine-runtime-rescan">
                    {formatMessage({ id: "machine.detail.runtimeDetection.rescan" })}
                  </Button>
                </span>
              )}
            </DescriptionTerm>
            <DescriptionDetails>
              <MachineRuntimeChips
                // A Show All choice belongs to the Computer it was made on.
                key={machine.id}
                machineId={machine.id}
                machineRuntimeIds={machine.runtimes}
                runtimeVersions={machine.runtimeVersions}
                serverId={serverId}
                canViewRuntimeAccountUsage={canViewRuntimeAccountUsage}
                upgradeAction={runtimeChipsUpgradeAction}
                testId="machine-detected-runtimes"
              />
            </DescriptionDetails>
          </DescriptionItem>
        </DescriptionList>
        <div className="flex flex-wrap gap-x-8 gap-y-3">
          {/* Created */}
          <DescriptionList>
            <DescriptionItem>
              <DescriptionTerm>{formatMessage({ id: "machine.detail.created" })}</DescriptionTerm>
              <DescriptionDetails className="font-mono text-mono-meta">{createdDate}</DescriptionDetails>
            </DescriptionItem>
          </DescriptionList>
          {/* Attached by (授权人): the person whose sign-in attached it and who
              answers for it (`creator` is the attacher). Managed Computers only;
              raw daemon rows preserve their existing Created-only presentation. */}
          {machine.isComputer && (
            <DescriptionList>
              <DescriptionItem>
                <DescriptionTerm>{formatMessage({ id: "machine.detail.attachedBy" })}</DescriptionTerm>
                <DescriptionDetails className="gap-2">
                  {machine.creator ? (
                    <>
                      <button
                        type="button"
                        onClick={() => openProfile("human", machine.creator!.id)}
                        className="-mx-1.5 flex min-w-0 items-center gap-1.5 rounded-chip px-1.5 py-0.5 text-callout text-foreground outline-none hover:bg-fill-medium focus-visible:shadow-focus"
                      >
                        <AvatarSlot
                          context="creator-link"
                          type="human"
                          humanAvatarUrl={machine.creator.avatarUrl}
                        />
                        <span className="truncate font-semibold">{machine.creator.displayName || machine.creator.name}</span>
                        <span className="font-mono text-mono-meta text-foreground-hint">
                          {formatMessage({ id: "common.handle" }, { name: machine.creator.name })}
                        </span>
                      </button>
                      <ComputerHandoverButton machine={machine} handover={handover} />
                    </>
                  ) : (
                    <span className="text-foreground-hint">
                      {formatMessage({ id: "machine.detail.noAttacher" })}
                    </span>
                  )}
                </DescriptionDetails>
              </DescriptionItem>
            </DescriptionList>
          )}
          {/* Owner (Computer owner v1): who Raft records as its owner, or Public. */}
          <ComputerOwnerField machine={machine} openProfile={openProfile} />
        </div>
      </div>
      {machine.isComputer && <ComputerHandoverNotice handover={handover} />}
    </div>
  );
}
