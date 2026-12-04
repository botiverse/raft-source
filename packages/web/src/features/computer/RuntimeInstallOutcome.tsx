import { CodeBlock, CodeBlockBody, CodeBlockPre } from "@botiverse/raft-ui";
import { getRuntimeDisplayName } from "@botiverse/raft-shared";
import { useIntl } from "react-intl";
import { RuntimeInstallSteps } from "./RuntimeInstallDialog";
import { runtimeInstallCopy } from "./runtimeInstallCopy";
import type { RuntimeInstallState } from "./runtimeInstallCopy";

/**
 * What the last Install on this Computer is doing or learned, one plain
 * sentence under the runtime chips (the chip itself moves to the detected
 * ones once the Computer finds the runtime): "Installing…" while the
 * installer runs, then `runtimeInstallCopy`; nothing otherwise. Ink once it
 * helped, orange-strong when the person has something to do (Raft DS: a
 * problem is orange, never red). A failed install says why as far as the
 * exit code tells, then the last lines of the installer's output when the
 * Computer sent them (redacted there; only this person's page gets them),
 * then the plan's steps to run on the Computer by hand (their output there
 * says what went wrong) and the vendor's page, so a person is not left
 * pressing Install again.
 */
export function RuntimeInstallOutcome({ state, machineName }: { state: RuntimeInstallState; machineName: string }) {
  const { formatMessage } = useIntl();
  if (state.kind === "running") {
    return (
      <p className="w-full text-caption text-foreground-muted" role="status" data-testid="runtime-install-outcome">
        {formatMessage({ id: "machine.runtimeInstall.runningStatus" }, { runtime: getRuntimeDisplayName(state.runtime) })}
      </p>
    );
  }
  const copy = runtimeInstallCopy(state);
  if (!copy || state.kind === "idle") return null;
  const failed = state.kind === "done" && state.result.kind === "failed" ? state.result : undefined;
  const manual = failed && state.kind === "done" ? state.plan : undefined;
  return (
    <>
      <p
        className={copy.tone === "success" ? "w-full text-caption text-foreground" : "w-full text-caption text-warning-strong"}
        role="status"
        data-testid="runtime-install-outcome"
      >
        {formatMessage({ id: copy.id }, { runtime: getRuntimeDisplayName(state.runtime), ...copy.values })}
      </p>
      {failed?.outputTail ? (
        <div className="grid w-full min-w-0 gap-2 text-caption text-foreground" data-testid="runtime-install-failed-output">
          <p>{formatMessage({ id: "machine.runtimeInstall.failed.outputTail" })}</p>
          <CodeBlock className="flex min-w-0 max-w-full flex-col">
            <CodeBlockBody>
              <CodeBlockPre className="whitespace-pre-wrap wrap-break-word" data-testid="runtime-install-failed-output-tail">
                {failed.outputTail}
              </CodeBlockPre>
            </CodeBlockBody>
          </CodeBlock>
        </div>
      ) : null}
      {manual ? (
        <div className="grid w-full min-w-0 gap-2 text-caption text-foreground" data-testid="runtime-install-failed-manual">
          <p>{formatMessage({ id: "machine.runtimeInstall.failed.manual" }, { computer: machineName })}</p>
          <RuntimeInstallSteps steps={manual.steps} source={manual.source} testIdPrefix="runtime-install-failed" />
        </div>
      ) : null}
    </>
  );
}
