import { Button, ListRow, ListRowBody, ListRowDescription, ListRowGroup, ListRowTitle, Text, helperText } from "@botiverse/raft-ui";
import { useCallback, useEffect, useId, useImperativeHandle, useMemo, useRef, useState } from "react";
import type { Ref } from "react";
import { useIntl } from "react-intl";
import type { McpAppReasonStep } from "../../../../features/apps/mcpAppStatusReason";
import { useAgentStore } from "../../../../store/agentStore";
import ConfirmDialog from "../../../ConfirmDialog";
import Banner from "../../../ui/Banner";
import { McpOAuthWaitingBanner } from "../McpOAuthWaitingBanner";
import type { McpAccountSteps } from "../mcpAccountSteps";
import { mcpAppErrorMessage } from "../mcpAppApi";
import { useMcpOAuthSignIn } from "../useMcpOAuthSignIn";
import type { McpOAuthOutcome } from "../useMcpOAuthSignIn";
import {
  deleteMcpModelAccount,
  deleteMcpModelAccountAgent,
  giveOutcomeOf,
  putMcpModelAccountAgents,
  putMcpModelExclusions,
  startMcpModelSignIn,
} from "./mcpAccountModelApi";
import type { McpGiveOutcome, McpModelAccountsView, McpModelPersonalAccount, McpModelSharedAccount, McpSharedAccountChange } from "./mcpAccountModelApi";
import {
  MCP_MODEL_GROUP_CLASS,
  MCP_MODEL_PERSONAL_SHOWN,
  mcpGiveOutcomeLines,
  mcpModelAfterRemoval,
  mcpModelAgentLookup,
  mcpModelConnectKinds,
  mcpModelPersonalOrder,
  mcpModelPersonName,
  mcpModelSharedAccounts,
  mcpModelSharedChangeDoneLines,
  mcpModelSignInAgainTestId,
} from "./mcpAccountModelView";
import type { McpModelSharedChangeKind } from "./mcpAccountModelView";
import { McpModelAgentChoiceDialog } from "./McpModelAgentChoiceDialog";
import { mcpModelAgentItems } from "./mcpModelAgentItems";
import { McpModelConnectDialog } from "./McpModelConnectDialog";
import { McpModelMembersCanConnectRow } from "./McpModelMembersCanConnectRow";
import { McpModelPersonalRow } from "./McpModelPersonalRow";
import { McpModelSharedChangeDialog } from "./McpModelSharedChangeDialog";
import { McpModelReach, McpModelSharedNoneRow, McpModelSharedRow } from "./McpModelSharedRow";

type OpenDialog =
  /** `replaceAccountId`: an API-key shared account's 替换共享账号, a new key for that account. */
  | { kind: "connect"; initialKind: "shared" | "personal" | null; replaceAccountId?: string }
  | { kind: "exclusions" }
  | { kind: "give"; account: McpModelPersonalAccount }
  /**
   * A named shared account's 选择 Agent, by id (an account just added may not be in the answer yet), from the Agents
   * named on it when it opened.
   */
  | { kind: "named"; accountId: string; initial: string[] }
  | { kind: "take-back"; account: McpModelPersonalAccount; agentId: string }
  | { kind: "take-off"; accountId: string; agentId: string }
  | { kind: "shared-change"; change: McpModelSharedChangeKind; account: McpModelSharedAccount }
  | { kind: "remove-personal"; account: McpModelPersonalAccount };

/** A write someone else got to first: what it was about is gone (404) or no longer the viewer's to change (403). */
function isMcpModelStaleWrite(error: unknown): boolean {
  const status = (error as { response?: { status?: unknown } } | null)?.response?.status;
  return status === 404 || status === 403;
}

/** What the last write did, said above the rows until the next one. */
interface Notice {
  lines: string[];
  warning: boolean;
}

/**
 * App detail › 账号 in the account model (spec §1; the one place accounts change): one row per account, the shared
 * ones first (McpModelSharedRow, round 2: the default, then the ones named for some Agents; with no default, one line
 * above them says what that means), then people's own (McpModelPersonalRow: the viewer's first, then by owner; past five,
 * 「还有 N 个人的账号」), 「连接账号」 at the end while there is something left to connect (mcpModelConnectKinds: once
 * the viewer has their own, only a shared account they may connect), and for App managers 「成员可以连接自己的账号」. An
 * App with no sign-in has 「Agent」 instead: one row, everyone but the excluded, and 选择 Agent.
 *
 * Every button follows the server's answer (`can.*`, `canSignIn`, `canRemove`, `canEdit`, `canTakeBack`); the rows a
 * member sees are the ones the server sends. The owner of a personal account gives it to any Agent, nobody else asked:
 * a give's outcome is what the write answered (given, not given and why), or for a sign-in its attempt's `result`,
 * never what the dialog predicted. A write someone else got to first (404, 403) closes its dialog on the accounts as
 * they are now, saying the list was updated.
 *
 * 设为默认 and 移除 on a shared account ask the server what they would do first and confirm with that impact
 * (McpModelSharedChangeDialog). A shared account just added opens its 选择 Agent at once: a named account with no
 * Agents does nothing.
 *
 * The details' top notice starts its step here (`stepsRef`, McpAccountSteps): its Sign in / Add key opens the same
 * 连接账号 (the shared kind first, as 连接共享账号), its Sign in again signs the one account that ran out in again (a
 * shared one first, else the viewer's own), or with several brings the first into view, on its 重新登录.
 *
 * The request card in a conversation (spec §5) and notifications (§6) are not here. The card's 「连接我的账号」 opens
 * McpModelConnectDialog with its Agent ticked (actions/mcpAccountConnectCard.tsx).
 */
export function McpModelAccountsSection({
  appId,
  appName,
  logoUrl,
  view,
  headerNames,
  onReload,
  focusAccountId = null,
  headingRef,
  stepsRef,
}: {
  appId: string;
  appName: string;
  logoUrl: string | null;
  view: McpModelAccountsView;
  /** An API-key App's header names (the App's own view), for a shared account's key. */
  headerNames: readonly string[];
  onReload: () => Promise<void>;
  /** An account to bring into view, from an Agent's 「›」 (`shared`, or a personal account's id). */
  focusAccountId?: string | null;
  headingRef?: Ref<HTMLHeadingElement>;
  /** The details' top notice's step, started from here (McpAccountSteps). */
  stepsRef?: Ref<McpAccountSteps>;
}) {
  const intl = useIntl();
  const { formatMessage, formatList, locale } = intl;
  const titleId = useId();
  const sectionRef = useRef<HTMLElement>(null);
  const storeAgents = useAgentStore((state) => state.agents);
  const lookup = useMemo(() => mcpModelAgentLookup(storeAgents), [storeAgents]);
  const nameOf = useCallback((agentId: string) => lookup(agentId).name, [lookup]);
  const [dialog, setDialog] = useState<OpenDialog | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [error, setError] = useState("");
  const [showAll, setShowAll] = useState(false);
  const noSignIn = view.authMode === "none";
  const oauth = view.authMode === "oauth";

  const showOutcome = useCallback((outcome: McpGiveOutcome | null) => {
    const { lines, warning } = outcome ? mcpGiveOutcomeLines(outcome, nameOf, intl) : { lines: [], warning: false };
    // Nothing given or refused to say (a shared account, a sign-in that chose no Agents): only that it connected.
    setNotice(lines.length > 0 ? { lines, warning } : { lines: [formatMessage({ id: "mcpModel.outcome.connected" })], warning: false });
  }, [formatMessage, intl, nameOf]);

  const handleSignInOutcome = useCallback((outcome: McpOAuthOutcome) => {
    if (outcome.kind === "connected") {
      // Signing an account in again: what it gave, if the server says (a personal sign-in's attempt `result`).
      if (outcome.result) showOutcome(giveOutcomeOf(outcome.result));
      void onReload();
    } else if (outcome.kind !== "closed") setError(formatMessage({ id: "mcpModel.connect.signInFailed" }));
  }, [formatMessage, onReload, showOutcome]);
  const handleSignInError = useCallback((signInError: unknown) => setError(mcpAppErrorMessage(signInError, formatMessage)), [formatMessage]);
  const signIn = useMcpOAuthSignIn({ appId, onOutcome: handleSignInOutcome, onStartError: handleSignInError, onLateResult: onReload });
  const busy = signIn.starting || signIn.waiting;

  const sharedAccounts = useMemo(() => mcpModelSharedAccounts(view), [view]);
  const ordered = useMemo(() => mcpModelPersonalOrder(view.personal, locale), [locale, view.personal]);
  const focusHidden = focusAccountId !== null && ordered.findIndex((account) => account.accountId === focusAccountId) >= MCP_MODEL_PERSONAL_SHOWN;
  const folded = !showAll && !focusHidden && ordered.length > MCP_MODEL_PERSONAL_SHOWN;
  const shownPersonal = folded ? ordered.slice(0, MCP_MODEL_PERSONAL_SHOWN) : ordered;
  const allAgentIds = useMemo(() => {
    const ids = view.agents.map((agent) => agent.agentId);
    const known = new Set(ids);
    return [...ids, ...view.excludedAgentIds.filter((id) => !known.has(id))];
  }, [view.agents, view.excludedAgentIds]);

  // Bring the account an Agent's 「›」 named into view, once its row is drawn.
  useEffect(() => {
    if (!focusAccountId) return;
    const rows = sectionRef.current ? [...sectionRef.current.querySelectorAll<HTMLElement>("[data-account-id], [data-testid='mcp-model-shared-row']")] : [];
    const row = rows.find((element) => (focusAccountId === "shared"
      ? element.dataset.testid === "mcp-model-shared-row" && element.dataset.state !== "none" && element.dataset.default === "true"
      : element.dataset.accountId === focusAccountId)) ?? (focusAccountId === "shared" ? rows.find((element) => element.dataset.testid === "mcp-model-shared-row") : undefined);
    row?.scrollIntoView?.({ block: "center" });
  }, [focusAccountId]);

  const reloadAfter = useCallback(async (write: () => Promise<void>) => {
    setError("");
    setNotice(null);
    await write();
    await onReload();
  }, [onReload]);

  const openConnect = useCallback(() => setDialog({ kind: "connect", initialKind: null }), []);
  const openConnectShared = useCallback(() => setDialog({ kind: "connect", initialKind: "shared" }), []);
  const openReplaceShared = useCallback((accountId: string) => setDialog({ kind: "connect", initialKind: "shared", replaceAccountId: accountId }), []);
  const openExclusions = useCallback(() => setDialog({ kind: "exclusions" }), []);
  const openGive = useCallback((account: McpModelPersonalAccount) => setDialog({ kind: "give", account }), []);
  const openNamed = useCallback((account: McpModelSharedAccount) => setDialog({ kind: "named", accountId: account.accountId, initial: account.agents.map((agent) => agent.agentId) }), []);
  const openMakeDefault = useCallback((account: McpModelSharedAccount) => {
    setError("");
    setNotice(null);
    setDialog({ kind: "shared-change", change: "make-default", account });
  }, []);
  const openRemoveShared = useCallback((account: McpModelSharedAccount) => {
    setError("");
    setNotice(null);
    setDialog({ kind: "shared-change", change: account.isDefault ? "remove-default" : "remove-named", account });
  }, []);
  const openTakeOff = useCallback((accountId: string, agentId: string) => setDialog({ kind: "take-off", accountId, agentId }), []);
  const openRemovePersonal = useCallback((account: McpModelPersonalAccount) => setDialog({ kind: "remove-personal", account }), []);
  const openTakeBack = useCallback((accountId: string, agentId: string) => {
    const account = view.personal.find((item) => item.accountId === accountId);
    if (account) setDialog({ kind: "take-back", account, agentId });
  }, [view.personal]);
  const closeDialog = useCallback(() => setDialog(null), []);
  const handleShowAll = useCallback(() => setShowAll(true), []);
  const handleSignIn = useCallback((accountId: string) => {
    setError("");
    void signIn.startWith((appCompletion) => startMcpModelSignIn(accountId, appCompletion));
  }, [signIn]);

  // Two admins connecting the shared account at once: the later one is told and sees the accounts as they are now.
  const handleSharedTaken = useCallback(() => {
    setDialog(null);
    setError("");
    setNotice({ lines: [formatMessage({ id: "mcpModel.connect.sharedTaken" })], warning: true });
    void onReload();
  }, [formatMessage, onReload]);
  const handleLateResult = useCallback(() => { void onReload(); }, [onReload]);
  const handleConnected = useCallback((outcome: McpGiveOutcome | null, addedSharedAccountId?: string) => {
    // A shared account just added goes to no Agent until some are chosen: choose them now (cancel leaves it with none).
    setDialog(addedSharedAccountId ? { kind: "named", accountId: addedSharedAccountId, initial: [] } : null);
    setError("");
    showOutcome(outcome);
    void onReload();
  }, [onReload, showOutcome]);

  // A refusal stays in its dialog, in words (mcpAppErrorMessage); a write someone else got to first closes it on the
  // accounts as they are now, with 「列表已更新」.
  const staleOrThrow = useCallback(async (writeError: unknown) => {
    if (!isMcpModelStaleWrite(writeError)) throw new Error(mcpAppErrorMessage(writeError, formatMessage));
    setError("");
    setNotice({ lines: [formatMessage({ id: "mcpModel.listUpdated" })], warning: false });
    await onReload();
  }, [formatMessage, onReload]);
  // A shared-account change's dry run someone else got to first: close it on the accounts as they are now.
  const handleSharedChangeStale = useCallback(async () => {
    setDialog(null);
    setError("");
    setNotice({ lines: [formatMessage({ id: "mcpModel.listUpdated" })], warning: false });
    await onReload();
  }, [formatMessage, onReload]);
  const handleSharedChangeDone = useCallback((kind: McpModelSharedChangeKind, change: McpSharedAccountChange) => {
    setNotice({ lines: mcpModelSharedChangeDoneLines(kind, change, appName, intl), warning: false });
    void onReload();
  }, [appName, intl, onReload]);

  const saveExclusions = useCallback(async (included: string[]) => {
    const kept = new Set(included);
    try {
      await reloadAfter(async () => { await putMcpModelExclusions(appId, allAgentIds.filter((id) => !kept.has(id))); });
    } catch (saveError) {
      await staleOrThrow(saveError);
    }
  }, [allAgentIds, appId, reloadAfter, staleOrThrow]);
  const giveAccountId = dialog?.kind === "give" ? dialog.account.accountId : null;
  const saveGive = useCallback(async (agentIds: string[]) => {
    if (!giveAccountId) return;
    let outcome: McpGiveOutcome | null = null;
    try {
      outcome = await putMcpModelAccountAgents(giveAccountId, agentIds);
    } catch (saveError) {
      await staleOrThrow(saveError);
      return;
    }
    const { lines, warning } = mcpGiveOutcomeLines(outcome, nameOf, intl);
    setNotice(lines.length > 0 ? { lines, warning } : null);
    await onReload();
  }, [giveAccountId, intl, nameOf, onReload, staleOrThrow]);
  // A named shared account's list, in full (admins): what the server named, what it didn't and why.
  const namedAccountId = dialog?.kind === "named" ? dialog.accountId : null;
  const saveNamed = useCallback(async (agentIds: string[]) => {
    if (!namedAccountId) return;
    let outcome: McpGiveOutcome | null = null;
    try {
      outcome = await putMcpModelAccountAgents(namedAccountId, agentIds);
    } catch (saveError) {
      await staleOrThrow(saveError);
      return;
    }
    const { lines, warning } = mcpGiveOutcomeLines(outcome, nameOf, intl);
    setNotice(lines.length > 0 ? { lines, warning } : null);
    await onReload();
  }, [intl, nameOf, namedAccountId, onReload, staleOrThrow]);

  const confirmTakeBack = useCallback(async () => {
    const target = dialog?.kind === "take-back" ? { accountId: dialog.account.accountId, agentId: dialog.agentId }
      : dialog?.kind === "take-off" ? { accountId: dialog.accountId, agentId: dialog.agentId }
        : null;
    if (!target) return;
    try {
      await reloadAfter(() => deleteMcpModelAccountAgent(target.accountId, target.agentId));
    } catch (writeError) {
      await staleOrThrow(writeError);
    }
  }, [dialog, reloadAfter, staleOrThrow]);
  const confirmRemove = useCallback(async () => {
    if (dialog?.kind !== "remove-personal") return;
    const { accountId } = dialog.account;
    try {
      await reloadAfter(async () => { await deleteMcpModelAccount(accountId); });
    } catch (writeError) {
      await staleOrThrow(writeError);
    }
  }, [dialog, reloadAfter, staleOrThrow]);

  const names = (ids: readonly string[]) => formatList(ids.map(nameOf), { type: "conjunction" });
  // Where Agents go once an account is off them: said in the confirmation, from what the answer says now.
  const afterLines = (agentIds: readonly string[], leaving: string | null = null): string[] => {
    const { toShared, toNone } = mcpModelAfterRemoval(view, agentIds, leaving);
    const lines: string[] = [];
    if (toShared.length > 0) lines.push(formatMessage({ id: "mcpModel.remove.toShared" }, { names: names(toShared) }));
    if (toNone.length > 0) lines.push(formatMessage({ id: "mcpModel.remove.toNone" }, { names: names(toNone), app: appName }));
    return lines;
  };

  const giveInitial = useMemo(() => (dialog?.kind === "give" ? dialog.account.agents.map((agent) => agent.agentId) : []), [dialog]);
  const namedInitial = useMemo(() => (dialog?.kind === "named" ? dialog.initial : []), [dialog]);
  const exclusionsInitial = useMemo(() => {
    const excluded = new Set(view.excludedAgentIds);
    return allAgentIds.filter((id) => !excluded.has(id));
  }, [allAgentIds, view.excludedAgentIds]);
  // Who turned the App off for an Agent, where its creator did (AppFather e3b7a7ad): 「创建者关闭」 under its name.
  const setByLine = useCallback((agentId: string) => {
    const uses = view.agents.find((agent) => agent.agentId === agentId)?.uses;
    const setBy = view.exclusions
      ? view.exclusions.find((exclusion) => exclusion.agentId === agentId)?.setBy
      : uses?.kind === "none" && uses.reason === "excluded" ? uses.setBy : undefined;
    return setBy === "creator" ? formatMessage({ id: "mcpModel.exclusions.byCreator" }) : null;
  }, [formatMessage, view.agents, view.exclusions]);
  const choiceItems = useMemo(() => {
    if (dialog?.kind === "exclusions") return mcpModelAgentItems(allAgentIds, lookup, new Set(exclusionsInitial), setByLine);
    if (dialog?.kind === "give") return mcpModelAgentItems(allAgentIds, lookup, new Set(giveInitial));
    if (dialog?.kind === "named") return mcpModelAgentItems(allAgentIds, lookup, new Set(namedInitial));
    return [];
  }, [allAgentIds, dialog, exclusionsInitial, giveInitial, lookup, namedInitial, setByLine]);

  const empty = !noSignIn && sharedAccounts.length === 0 && view.personal.length === 0;
  // Shared accounts but none of them the default: new Agents, and those not named on one, can't use the App.
  const noDefault = !noSignIn && sharedAccounts.length > 0 && !sharedAccounts.some((account) => account.isDefault);
  const canFixDefault = sharedAccounts.some((account) => account.canMakeDefault);
  const connectKinds = mcpModelConnectKinds(view);
  const canConnect = connectKinds.shared || connectKinds.personal;
  // My account's own row has 选择 Agent: the footer says only what else there is to connect, or nothing.
  const footerButton = noSignIn || empty || !canConnect ? null : (
    <Button type="button" variant="outline" size="md" className="self-start" disabled={busy} onClick={openConnect} data-testid="mcp-model-connect">
      {formatMessage({ id: "mcpModel.action.connect" })}
    </Button>
  );

  // The top notice's step, through the same flows as the rows and 连接账号 below (#proj-workspace:#507).
  const startStep = useCallback((step: McpAppReasonStep): boolean => {
    if (noSignIn || busy) return false;
    if (step === "signInAgain") {
      if (!oauth) return false;
      const expiredShared = sharedAccounts.filter((account) => account.status === "needs_sign_in" && account.canSignIn);
      const expired: Array<McpModelSharedAccount | McpModelPersonalAccount> = expiredShared.length > 0
        ? expiredShared
        : view.personal.filter((account) => account.isMine && account.status === "needs_sign_in" && account.canSignIn);
      const [first] = expired;
      if (!first) return false;
      if (expired.length === 1) {
        handleSignIn(first.accountId);
        return true;
      }
      // Several ran out: the first one's 重新登录 (its row's one button while it ran out), in view; the person picks.
      const button = sectionRef.current?.querySelector<HTMLElement>(`[data-testid="${mcpModelSignInAgainTestId(first)}"]`);
      if (!button) return false;
      button.scrollIntoView?.({ block: "center" });
      button.focus();
      return true;
    }
    // An API-key App's default shared account that is there but can't take another: its 替换共享账号, a new key.
    const sharedDefault = sharedAccounts.find((account) => account.isDefault);
    if (step === "addKey" && !connectKinds.shared && view.authMode === "headers" && view.can.connectShared && sharedDefault) {
      openReplaceShared(sharedDefault.accountId);
      return true;
    }
    if (!canConnect) return false;
    if (connectKinds.shared) openConnectShared();
    else openConnect();
    return true;
  }, [busy, canConnect, connectKinds.shared, handleSignIn, noSignIn, oauth, openConnect, openConnectShared, openReplaceShared, sharedAccounts, view.authMode, view.can.connectShared, view.personal]);
  useImperativeHandle(stepsRef, () => ({ start: startStep }), [startStep]);

  const rows = (() => {
    if (noSignIn) {
      return (
        <ListRowGroup className={MCP_MODEL_GROUP_CLASS} data-testid="mcp-model-agents-group">
          <ListRow variant="plain" interactive={false} data-testid="mcp-model-no-sign-in-row">
            <ListRowBody>
              <ListRowTitle><McpModelReach excludedAgentIds={view.excludedAgentIds} nameOf={nameOf} /></ListRowTitle>
            </ListRowBody>
            {view.can.manageExclusions ? (
              <Button
                type="button"
                size="md"
                variant="outline"
                onClick={openExclusions}
                aria-label={formatMessage({ id: "mcpModel.action.chooseAgentsNoSignIn" }, { app: appName })}
                data-testid="mcp-model-no-sign-in-edit"
              >
                {formatMessage({ id: "mcpModel.action.chooseAgents" })}
              </Button>
            ) : null}
          </ListRow>
        </ListRowGroup>
      );
    }
    if (empty) {
      return (
        <ListRowGroup className={MCP_MODEL_GROUP_CLASS} data-testid="mcp-model-accounts-group">
          <ListRow variant="plain" interactive={false} data-testid="mcp-model-empty">
            <ListRowBody>
              <ListRowDescription wrap>{formatMessage({ id: "mcpModel.empty" }, { app: appName })}</ListRowDescription>
            </ListRowBody>
            {canConnect ? (
              <Button type="button" size="md" variant="outline" disabled={busy} onClick={openConnect} data-testid="mcp-model-connect">
                {formatMessage({ id: "mcpModel.action.connect" })}
              </Button>
            ) : null}
          </ListRow>
        </ListRowGroup>
      );
    }
    return (
      <ListRowGroup className={MCP_MODEL_GROUP_CLASS} data-testid="mcp-model-accounts-group">
        {sharedAccounts.length === 0 ? <McpModelSharedNoneRow view={view} appName={appName} busy={busy} onConnect={openConnectShared} /> : null}
        {sharedAccounts.map((account) => (
          <McpModelSharedRow
            key={account.accountId}
            account={account}
            view={view}
            appName={appName}
            lookup={lookup}
            busy={busy}
            onEditExclusions={openExclusions}
            onEditNamed={openNamed}
            onMakeDefault={openMakeDefault}
            onSignIn={handleSignIn}
            onReplace={openReplaceShared}
            onRemove={openRemoveShared}
            onTakeOff={openTakeOff}
          />
        ))}
        {shownPersonal.map((account) => (
          <McpModelPersonalRow
            key={account.accountId}
            account={account}
            appName={appName}
            oauth={oauth}
            lookup={lookup}
            busy={busy}
            onEdit={openGive}
            onSignIn={handleSignIn}
            onRemove={openRemovePersonal}
            onTakeBack={openTakeBack}
          />
        ))}
        {folded ? (
          <ListRow variant="plain" onClick={handleShowAll} data-testid="mcp-model-show-all">
            <ListRowBody>
              <ListRowTitle>{formatMessage({ id: "mcpModel.personal.more" }, { count: ordered.length - MCP_MODEL_PERSONAL_SHOWN })}</ListRowTitle>
            </ListRowBody>
          </ListRow>
        ) : null}
      </ListRowGroup>
    );
  })();

  const takeBack = dialog?.kind === "take-back" ? dialog : null;
  const takeOff = dialog?.kind === "take-off" ? dialog : null;
  const ownerName = (account: McpModelPersonalAccount) => mcpModelPersonName(account.owner.displayName, intl);
  const removing = dialog?.kind === "remove-personal" ? dialog : null;

  return (
    <section ref={sectionRef} aria-labelledby={titleId} className="stack-y-3" data-testid="mcp-model-accounts" data-auth-mode={view.authMode}>
      <h3 ref={headingRef} id={titleId} tabIndex={-1} className="scroll-mt-4 text-subhead font-semibold text-foreground outline-none">
        {formatMessage({ id: noSignIn ? "mcpModel.section.agents" : "mcpModel.section.accounts" })}
      </h3>
      {error ? <Banner intent="warning" density="sm" data-testid="mcp-model-error">{error}</Banner> : null}
      {notice ? (
        <Banner intent={notice.warning ? "warning" : "info"} density="sm" live data-testid="mcp-model-outcome">
          {notice.lines.map((line) => <span key={line} className="block" data-testid="mcp-model-outcome-line">{line}</span>)}
        </Banner>
      ) : null}
      {signIn.waiting ? (
        <McpOAuthWaitingBanner
          blocked={signIn.blocked}
          inBrowser={signIn.inBrowser}
          onOpenSignInPage={signIn.openSignInPage}
          onCancel={signIn.cancel}
          data-testid="mcp-model-sign-in-waiting"
        />
      ) : null}
      {noDefault ? (
        <Text.Sans size="small" variant="muted" render={<p />} data-testid="mcp-model-no-default">
          {helperText(
            formatMessage({ id: canFixDefault ? "mcpModel.shared.noDefaultAdmin" : "mcpModel.shared.noDefault" }, { app: appName }),
            { why: "consequence", about: "mcp default shared account" },
          )}
        </Text.Sans>
      ) : null}
      {rows}
      {footerButton}
      {!noSignIn && view.can.manageExclusions ? (
        <McpModelMembersCanConnectRow appId={appId} value={view.membersCanConnect} onSaved={onReload} />
      ) : null}

      {dialog?.kind === "connect" ? (
        <McpModelConnectDialog
          appId={appId}
          appName={appName}
          logoUrl={logoUrl}
          view={view}
          headerNames={headerNames}
          initialKind={dialog.initialKind}
          replaceAccountId={dialog.replaceAccountId ?? null}
          onConnected={handleConnected}
          onSharedTaken={handleSharedTaken}
          onLateResult={handleLateResult}
          onClose={closeDialog}
        />
      ) : null}
      {dialog?.kind === "exclusions" ? (
        <McpModelAgentChoiceDialog
          title={noSignIn ? formatMessage({ id: "mcpModel.exclusions.titleNoSignIn" }, { app: appName }) : formatMessage({ id: "mcpModel.exclusions.title" })}
          note={helperText(noSignIn ? formatMessage({ id: "mcpModel.exclusions.hintNoSignIn" }, { app: appName }) : formatMessage({ id: "mcpModel.exclusions.hint" }), { why: "consequence", about: "mcp exclusions" })}
          items={choiceItems}
          initial={exclusionsInitial}
          onSave={saveExclusions}
          onClose={closeDialog}
          testId="mcp-model-exclusions-dialog"
        />
      ) : null}
      {dialog?.kind === "give" ? (
        <McpModelAgentChoiceDialog
          title={formatMessage({ id: "mcpModel.give.title" })}
          note={helperText(formatMessage({ id: "mcpModel.connect.actsAsYou" }), { why: "consequence", about: "mcp account" })}
          items={choiceItems}
          initial={giveInitial}
          onSave={saveGive}
          onClose={closeDialog}
          testId="mcp-model-give-dialog"
        />
      ) : null}
      {dialog?.kind === "named" ? (
        <McpModelAgentChoiceDialog
          title={formatMessage({ id: "mcpModel.named.title" })}
          note={helperText(formatMessage({ id: "mcpModel.named.hint" }), { why: "consequence", about: "mcp named shared account" })}
          items={choiceItems}
          initial={namedInitial}
          onSave={saveNamed}
          onClose={closeDialog}
          testId="mcp-model-named-dialog"
        />
      ) : null}
      {dialog?.kind === "shared-change" ? (
        <McpModelSharedChangeDialog
          kind={dialog.change}
          account={dialog.account}
          view={view}
          appName={appName}
          nameOf={nameOf}
          onDone={handleSharedChangeDone}
          onStale={handleSharedChangeStale}
          onClose={closeDialog}
        />
      ) : null}
      {takeOff ? (
        <ConfirmDialog
          title={formatMessage({ id: "mcpModel.takeOff.title" }, { agent: nameOf(takeOff.agentId) })}
          message={afterLines([takeOff.agentId], takeOff.accountId).join(" ")}
          confirmLabel={formatMessage({ id: "mcpModel.action.takeBack" })}
          confirmVariant="warning"
          confirmTestId="mcp-model-take-off-confirm"
          initialFocus="cancel"
          size="sm"
          onConfirm={confirmTakeBack}
          onClose={closeDialog}
        />
      ) : null}
      {takeBack ? (
        <ConfirmDialog
          title={formatMessage({ id: "mcpModel.takeBack.title" }, { agent: nameOf(takeBack.agentId), owner: ownerName(takeBack.account) })}
          message={[formatMessage({ id: "mcpModel.takeBack.ownerTold" }, { owner: ownerName(takeBack.account) }), ...afterLines([takeBack.agentId])].join(" ")}
          confirmLabel={formatMessage({ id: "mcpModel.action.takeBack" })}
          confirmVariant="warning"
          confirmTestId="mcp-model-take-back-confirm"
          initialFocus="cancel"
          size="sm"
          onConfirm={confirmTakeBack}
          onClose={closeDialog}
        />
      ) : null}
      {removing ? (
        <ConfirmDialog
          title={removing.account.isMine
            ? formatMessage({ id: "mcpModel.remove.mineTitle" }, { app: appName })
            : formatMessage({ id: "mcpModel.remove.ownerTitle" }, { app: appName, owner: ownerName(removing.account) })}
          message={afterLines(removing.account.agents.map((agent) => agent.agentId)).join(" ") || formatMessage({ id: "mcpModel.remove.noAgents" })}
          confirmLabel={formatMessage({ id: "mcpModel.action.remove" })}
          confirmTestId="mcp-model-remove-confirm"
          initialFocus="cancel"
          size="sm"
          onConfirm={confirmRemove}
          onClose={closeDialog}
        />
      ) : null}
    </section>
  );
}
