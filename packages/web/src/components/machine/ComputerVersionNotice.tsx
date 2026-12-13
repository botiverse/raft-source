import { Button } from "@botiverse/raft-ui";
import { useCallback, useEffect } from "react";
import { useIntl } from "react-intl";
import Banner from "../ui/Banner";
import type { ComputerCommandPlatform, ComputerCommands } from "../../utils/computerSetupCommand";
import type { ResolvedComputerVersionTier } from "../../hooks/useComputerVersionTier";
import { ComputerManualInstall } from "./ComputerManualInstall";
import { computerVersionTierTitle } from "./computerVersionTierTitle";
import { reportComputerVersionNoticeAction, reportComputerVersionNoticeShown } from "../../utils/computerVersionNoticeTrace";
import type { ComputerVersionNoticeAction } from "../../utils/computerVersionNoticeTrace";

type NoticeTier = Exclude<ResolvedComputerVersionTier, { kind: "none" }>;

/**
 * The always-on notice at the top of a Computer's page when its version is
 * below the floor (computerVersionTier). Raft DS Banner, warning: something to
 * fix that can be recovered from, part of the page rather than news.
 *
 * - upgrade: please upgrade, with the same one-click upgrade the Computer card
 *   offers (only when the card offers it), or the manual install where the
 *   card gives that instead (server remoteUpgradeSupported: false).
 * - reinstall: below the built-in floor (computer_version_unsupported) or
 *   reporting no version (computer_version_unknown), so the server refuses it
 *   at connect and the web cannot upgrade it, so it is usually offline (and
 *   the machine list sends no `computerVersion` then). It shows while the
 *   machine was refused at connect recently: `computerVersion` here is
 *   noticeComputerVersion, the version it was refused with
 *   (`refusedComputerVersion`) when known; without one the notice says it
 *   reports no version. Each says
 *   why, and both give the Add Computer dialog's install command for this
 *   machine's platform (re-running it keeps the same Computer and its agents),
 *   the npm / Homebrew note (the installer will not overwrite those) and the
 *   install guide.
 *
 * The Upgrade button stays after enforcement of a raised floor: a held
 * Computer at or above the built-in floor still takes web upgrade commands.
 *
 * The reinstall notice reports itself (slock.computer.version_notice, #proj-raft-computer:#148):
 * shown once per page load per Computer, and each copy of its command or open
 * of the install guide.
 */
export default function ComputerVersionNotice({
  machineId,
  tier,
  computerVersion,
  canManage,
  platform,
  commands,
  upgradeTargetVersion,
  manualUpgrade,
  onUpgrade,
}: {
  machineId: string;
  tier: NoticeTier;
  computerVersion: string | null;
  canManage: boolean;
  platform: ComputerCommandPlatform;
  /** getComputerCommands for this machine's platform (what Add Computer shows). */
  commands: ComputerCommands | null;
  /** Set when the Computer card offers its one-click upgrade. */
  upgradeTargetVersion: string | null;
  /** The Computer card gives the manual install instead of one-click (the
   *  server says remoteUpgradeSupported: false): the notice shows it too. */
  manualUpgrade: boolean;
  onUpgrade: () => void;
}) {
  const intl = useIntl();
  const { formatMessage } = intl;
  const unknown = tier.reason === "computer_version_unknown";
  const title = computerVersionTierTitle(tier, intl);

  const reinstall = tier.kind === "reinstall";
  const reason = tier.reason;
  useEffect(() => {
    if (!reinstall) return;
    reportComputerVersionNoticeShown({ machineId, computerVersion, reason, canManage });
  }, [reinstall, machineId, computerVersion, reason, canManage]);
  const handleAction = useCallback((action: ComputerVersionNoticeAction) => {
    if (!reinstall) return;
    reportComputerVersionNoticeAction({ machineId, computerVersion, reason, canManage }, action);
  }, [reinstall, machineId, computerVersion, reason, canManage]);

  const body = tier.kind === "upgrade"
    ? formatMessage(
      { id: "machine.versionNotice.upgradeBody" },
      { version: computerVersion ?? "", floor: tier.minVersion },
    )
    : unknown || !computerVersion
      ? formatMessage({ id: "machine.versionNotice.unknownBody" })
      : formatMessage({ id: "machine.versionNotice.reinstallBody" }, { version: computerVersion });

  const showUpgradeButton = tier.kind === "upgrade" && canManage && upgradeTargetVersion !== null;

  return (
    <Banner
      intent="warning"
      live={false}
      withIcon
      title={title}
      data-testid="computer-version-notice"
      data-tier={tier.kind}
      data-reason={tier.reason}
      actions={showUpgradeButton ? (
        <Button size="md" variant="default" onClick={onUpgrade} data-testid="computer-version-notice-upgrade">
          {formatMessage({ id: "machine.detail.upgradeToVersion" }, { version: upgradeTargetVersion })}
        </Button>
      ) : undefined}
    >
      <p>{body}</p>
      {!canManage && (
        <p>
          {formatMessage({
            id: tier.kind === "upgrade" ? "machine.versionNotice.askAdminUpgrade" : "machine.versionNotice.askAdminReinstall",
          })}
        </p>
      )}
      {canManage && tier.kind === "reinstall" && (
        <p data-testid="computer-version-notice-package-manager">
          {formatMessage({ id: "machine.versionNotice.packageManagerFirst" })}
        </p>
      )}
      {canManage && (tier.kind === "reinstall" || manualUpgrade) && (
        <ComputerManualInstall platform={platform} commands={commands} testId="computer-version-notice-reinstall" onAction={handleAction} />
      )}
    </Banner>
  );
}
