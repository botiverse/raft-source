import { useCallback, useEffect, useState } from "react";
import { useIntl } from "react-intl";
import ConfirmDialog from "../../../ConfirmDialog";
import Banner from "../../../ui/Banner";
import { useListSkeletonShown } from "../../../ui/useListSkeletonShown";
import { mcpAppErrorMessage } from "../mcpAppApi";
import { deleteMcpModelAccount, putMcpModelDefaultAccount } from "./mcpAccountModelApi";
import type { McpModelAccountsView, McpModelSharedAccount, McpSharedAccountChange } from "./mcpAccountModelApi";
import { mcpModelImpactLines, mcpModelSharedAccountName, mcpModelSharedAccounts } from "./mcpAccountModelView";
import type { McpModelSharedChangeKind } from "./mcpAccountModelView";

const NO_IMPACT = { changedAccount: 0, changedAccountAgentIds: [], lostAccess: 0, lostAccessAgentIds: [] };

type DryRun =
  | { state: "loading" }
  | { state: "ready"; change: McpSharedAccountChange }
  | { state: "failed"; message: string };

/** A write someone else got to first: what it was about is gone (404) or no longer the viewer's to change (403). */
function isStaleWrite(error: unknown): boolean {
  const status = (error as { response?: { status?: unknown } } | null)?.response?.status;
  return status === 404 || status === 403;
}

/**
 * 设为默认 or 移除 on a shared account (round 2; Kirby's design §4): asks the server first what it would do (`?dryRun=1`),
 * then confirms with that impact in sentences (mcpModelImpactLines: who moves to which account, who can no longer use
 * the App, the Agents the viewer can see by name and the rest counted). Nothing affected: the plain question alone.
 * The write itself runs on confirm and its answer is handed to `onDone`.
 *
 * Its title names the account the way its row's ⋯ does (mcpModelSharedAccountName). While the dry run runs, nothing for
 * the first second, then 「加载中…」 (raft-design Feedback). The confirm button is the warning one only when Agents would
 * lose the App.
 *
 * A dry run or write that fails stays in the dialog in words; one someone else got to first (404, 403) goes to
 * `onStale`, which closes the dialog on the accounts as they are now.
 */
export function McpModelSharedChangeDialog({
  kind,
  account,
  view,
  appName,
  nameOf,
  onDone,
  onStale,
  onClose,
}: {
  kind: McpModelSharedChangeKind;
  account: McpModelSharedAccount;
  view: Pick<McpModelAccountsView, "authMode" | "shared" | "sharedAccounts">;
  appName: string;
  nameOf: (agentId: string) => string;
  onDone: (kind: McpModelSharedChangeKind, change: McpSharedAccountChange) => void;
  /** A refusal because it changed meanwhile: say so and re-read. */
  onStale: () => Promise<void>;
  onClose: () => void;
}) {
  const intl = useIntl();
  const { formatMessage } = intl;
  const [dryRun, setDryRun] = useState<DryRun>({ state: "loading" });
  // The dry run starts as the dialog opens, so the wait is timed from then.
  const loadingShown = useListSkeletonShown();
  const accountId = account.accountId;
  const makeDefault = kind === "make-default";

  const write = useCallback(
    (dry: boolean) => (makeDefault ? putMcpModelDefaultAccount(accountId, { dryRun: dry }) : deleteMcpModelAccount(accountId, { dryRun: dry })),
    [accountId, makeDefault],
  );

  useEffect(() => {
    let live = true;
    write(true)
      .then((change) => {
        if (!live) return;
        // A shared account always answers its change; none (an older server) reads as nothing to say.
        setDryRun({ state: "ready", change: change ?? { accountId, dryRun: true, impact: NO_IMPACT } });
      })
      .catch((error: unknown) => {
        if (!live) return;
        if (isStaleWrite(error)) {
          void onStale();
          return;
        }
        setDryRun({ state: "failed", message: mcpAppErrorMessage(error, formatMessage) });
      });
    return () => { live = false; };
  }, [accountId, formatMessage, onStale, write]);

  const handleConfirm = useCallback(async () => {
    let change: McpSharedAccountChange | null;
    try {
      change = await write(false);
    } catch (error) {
      if (!isStaleWrite(error)) throw new Error(mcpAppErrorMessage(error, formatMessage));
      await onStale();
      return;
    }
    onDone(kind, change ?? { accountId, dryRun: false, impact: NO_IMPACT });
  }, [accountId, formatMessage, kind, onDone, onStale, write]);

  const accounts = mcpModelSharedAccounts(view);
  const lines = dryRun.state === "ready"
    ? mcpModelImpactLines({
      kind,
      change: dryRun.change,
      appName,
      hasDefault: accounts.some((item) => item.isDefault && item.accountId !== accountId),
      othersRemain: accounts.some((item) => item.accountId !== accountId),
      leavesWithoutAccount: account.removalLeavesWithoutAccount,
      nameOf,
      intl,
    })
    : [];
  const loses = dryRun.state === "ready" && dryRun.change.impact.lostAccess > 0;
  const { name: accountName } = mcpModelSharedAccountName(account, accounts, view.authMode, nameOf, intl);
  const message = dryRun.state === "loading"
    ? (loadingShown ? formatMessage({ id: "common.loading" }) : null)
    : dryRun.state === "failed"
      ? <Banner intent="warning" density="sm" data-testid="mcp-model-shared-change-failed">{dryRun.message}</Banner>
      : lines.length > 0
        ? <>{lines.map((line) => <span key={line} className="block" data-testid="mcp-model-impact-line">{line}</span>)}</>
        : null;

  return (
    <ConfirmDialog
      title={formatMessage({ id: makeDefault ? "mcpModel.makeDefault.title" : "mcpModel.remove.sharedAccountTitle" }, { account: accountName })}
      message={message}
      plainMessage={dryRun.state === "failed"}
      confirmLabel={formatMessage({ id: makeDefault ? "mcpModel.action.makeDefault" : "mcpModel.action.remove" })}
      confirmVariant={makeDefault ? (loses ? "warning" : "primary") : "danger"}
      confirmDisabled={dryRun.state !== "ready"}
      confirmTestId={makeDefault ? "mcp-model-make-default-confirm" : "mcp-model-remove-confirm"}
      initialFocus="cancel"
      size="sm"
      onConfirm={handleConfirm}
      onClose={onClose}
    />
  );
}
