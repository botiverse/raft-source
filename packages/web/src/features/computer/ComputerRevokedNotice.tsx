import { CopyableCode, CopyableCodeAction, helperText } from "@botiverse/raft-ui";
import type { ComputerRevocation } from "@botiverse/raft-shared";
import { useIntl } from "react-intl";
import Banner from "../../components/ui/Banner";
import SectionEyebrow from "../../components/ui/SectionEyebrow";
import Tooltip from "../../components/ui/Tooltip";
import { CommandCopyRoot } from "../../components/machine/CommandCopyRoot";
import { computerRevokedCause, computerRevokedTitle } from "./computerRevocationCopy";
import { COMMAND_LINE_CLASS_NAME, DETAIL_HELP_CLASS_NAME, DETAIL_STEP_LABEL_CLASS_NAME } from "./machineDetailClassNames";
import type { CommandCopyTarget } from "./machineDetailTypes";

/**
 * The Computer page of a machine whose Computer was revoked (#603), in place
 * of "Migrate to Raft Computer": when and why (a Raft DS warning Banner: a
 * problem someone can fix, not an offline machine), how many agents went
 * offline, and the two ways back. Reattaching runs `raft-computer setup
 * <server> --machine <id>` on that machine, approved by an owner or admin
 * (the server re-creates the Computer on the same machine, agents included:
 * computerAdoptionService.ts, #16363); or each agent moves to another
 * computer from its own page.
 */
export function ComputerRevokedNotice({
  revocation,
  agentCount,
  setupCommand,
  copiedCommand,
  onCopy,
}: {
  revocation: ComputerRevocation;
  agentCount: number;
  setupCommand: string | null;
  copiedCommand: CommandCopyTarget | null;
  onCopy: (target: CommandCopyTarget) => void;
}) {
  const intl = useIntl();
  const { formatMessage } = intl;
  const setupLabel = formatMessage({ id: "machine.detail.setupStep" });
  return (
    <div className="stack-y-4" data-testid="computer-revoked">
      <Banner
        intent="warning"
        live={false}
        withIcon
        title={computerRevokedTitle(intl, revocation)}
        data-testid="computer-revoked-banner"
      >
        {helperText(
          agentCount > 0
            ? <>{computerRevokedCause(formatMessage, revocation)} {formatMessage({ id: "machine.revoked.agentsOffline" }, { count: agentCount })}</>
            : computerRevokedCause(formatMessage, revocation),
          { why: "consequence", about: "computer" },
        )}
      </Banner>
      <div data-testid="computer-revoked-recovery">
        <SectionEyebrow as="div" className="mb-2">
          {formatMessage({ id: "machine.revoked.recoverTitle" })}
        </SectionEyebrow>
        <p className={`mb-2 ${DETAIL_HELP_CLASS_NAME}`}>
          {formatMessage({ id: "machine.revoked.reattach" })}
        </p>
        {setupCommand && (
          <div className="mb-3">
            <div className={`mb-1 ${DETAIL_STEP_LABEL_CLASS_NAME}`}>{setupLabel}</div>
            <CommandCopyRoot target="computer-setup" copied={copiedCommand === "computer-setup"} onCopy={onCopy}>
              <CopyableCode className={COMMAND_LINE_CLASS_NAME} data-testid="computer-revoked-setup-command">
                {setupCommand}
              </CopyableCode>
              <Tooltip content={formatMessage({ id: "machine.detail.copyCommandLabel" }, { label: setupLabel })}>
                <CopyableCodeAction
                  aria-label={formatMessage({ id: "machine.detail.copyCommandLabel" }, { label: setupLabel })}
                  className="shrink-0"
                />
              </Tooltip>
            </CommandCopyRoot>
          </div>
        )}
        <p className={DETAIL_HELP_CLASS_NAME}>
          {formatMessage({ id: "machine.revoked.moveAgents" })}
        </p>
      </div>
    </div>
  );
}
