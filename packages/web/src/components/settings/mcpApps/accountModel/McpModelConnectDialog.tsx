import { Button, Dialog, DialogBody, DialogClose, DialogFooter, DialogHeader, DialogTitle, RadioGroup, RadioGroupItem, Text, helperText } from "@botiverse/raft-ui";
import { ChoiceList } from "@botiverse/raft-ui/wip";
import { useCallback, useId, useMemo, useRef, useState } from "react";
import { useIntl } from "react-intl";
import { useAgentStore } from "../../../../store/agentStore";
import { refusalCodeOf } from "../../../../utils/apiErrorResponse";
import Banner from "../../../ui/Banner";
import { DialogActions, DialogCommit, NarrowDialogContent } from "../../../ui/NarrowDialog";
import { ConnectedAppLogo } from "../../ConnectedAppLogo";
import { HeaderValueInput } from "../McpConnectionForm";
import { McpOAuthDesktopNotice, McpOAuthOpenInBrowserButton } from "../McpOAuthDesktopNotice";
import { McpOAuthWaitingBanner } from "../McpOAuthWaitingBanner";
import { mcpAppErrorMessage } from "../mcpAppApi";
import { mcpOAuthFinishesInDesktop, useMcpOAuthDesktopHandoff, useMcpOAuthSignIn } from "../useMcpOAuthSignIn";
import type { McpOAuthOutcome } from "../useMcpOAuthSignIn";
import { createMcpModelAccount, giveOutcomeOf, isMcpModelSignInStart, isMcpSharedAccountConflict } from "./mcpAccountModelApi";
import type { McpGiveOutcome, McpModelAccountsView } from "./mcpAccountModelApi";
import { mcpModelAgentLookup, mcpModelConnectKinds } from "./mcpAccountModelView";
import { mcpModelAgentItems } from "./mcpModelAgentItems";

type Kind = "shared" | "personal";

const NO_AGENTS: readonly string[] = [];

/**
 * 「连接 Notion 账号」 (spec §2): the one way to add an account, asking two things only.
 *
 * 1. Whose account: 「共享账号」 (「再加一个共享账号」 once there is one and `can.addShared`, round 2) or 「我的账号」,
 *    only where the viewer can still connect both (mcpModelConnectKinds); otherwise the one left, with no question
 *    (the title says it for another shared account). An API-key App has shared accounts only; one already there gets a
 *    new key from its row's 「替换共享账号」 (`replaceAccountId`), an OAuth one is signed in again from its row.
 * 2. Which Agents: the App's first shared account 「所有 Agent（之后可以排除）」, no list; another one none yet (its
 *    选择 Agent opens once it is added: `onConnected`'s account id); my account a list of Agents (search from six), at
 *    least one. The owner decides: nobody else is asked. After the sign-in the outcome is what the server answers (the
 *    attempt's `result`: given, not given and why), never what was ticked (`onConnected`).
 *
 * Opened from a chat card's 「连接我的账号」 (mcpAccountConnectCard.tsx): `initialKind` personal and the card's Agent in
 * `initialAgentIds`, ticked and listed first, so in view; the person can still change both.
 *
 * No name, no OAuth client, no default. OAuth: 「用 Notion 登录」 (`POST /mcp/apps/:id/accounts`) in a popup with its
 * `authorizationUrl`, or from Raft Desktop that finishes sign-ins itself in the system browser with its `launchUrl`
 * (an older Desktop hands off to the web app); then the attempt's `result`. API key: the key's fields, write-only, and
 * 「连接」 (a shared one replaces the key). The key is never shown again or kept here once sent.
 */
export function McpModelConnectDialog({
  appId,
  appName,
  logoUrl,
  view,
  headerNames,
  initialKind = null,
  initialAgentIds = NO_AGENTS,
  replaceAccountId = null,
  onConnected,
  onSharedTaken,
  onLateResult,
  onClose,
}: {
  appId: string;
  appName: string;
  logoUrl: string | null;
  view: McpModelAccountsView;
  /** An API-key App's header names, for the shared account's key. */
  headerNames: readonly string[];
  /** Opened from the shared row's 连接: that kind first; from a chat card's 连接我的账号, personal. */
  initialKind?: Kind | null;
  /** My account's Agents ticked when it opens (a chat card's Agent). */
  initialAgentIds?: readonly string[];
  /** An API-key shared account's 替换共享账号: a new key for this account, nothing else asked. */
  replaceAccountId?: string | null;
  /**
   * Connected: what giving it did (my account), or null (a shared account); `addedSharedAccountId` for another shared
   * account just added, which goes to no Agent until some are chosen.
   */
  onConnected: (outcome: McpGiveOutcome | null, addedSharedAccountId?: string) => void;
  /** A shared connect lost a race (409): someone else just set the shared account up. */
  onSharedTaken: () => void;
  /**
   * A Desktop sign-in that completed after the dialog closed (it goes on once the browser came back): the accounts
   * are re-read, so the account shows without a reload.
   */
  onLateResult: () => void;
  onClose: () => void;
}) {
  const intl = useIntl();
  const { formatMessage } = intl;
  const titleId = useId();
  const whoseId = useId();
  const whichId = useId();
  const storeAgents = useAgentStore((state) => state.agents);
  const lookup = useMemo(() => mcpModelAgentLookup(storeAgents), [storeAgents]);
  const headers = view.authMode === "headers";
  const kinds = mcpModelConnectKinds(view);
  const replacing = replaceAccountId !== null;
  const canShared = replacing || kinds.shared;
  const canPersonal = !replacing && kinds.personal;
  // Another shared account next to the ones there (not the App's first, which is the default).
  const adding = !replacing && kinds.addShared;
  const [kind, setKind] = useState<Kind>(() => (initialKind === "shared" && canShared) || !canPersonal ? "shared" : "personal");
  // The account an added OAuth shared account's sign-in started on, for its 选择 Agent once it is signed in.
  const startedAccountId = useRef<string | null>(null);
  const [agentIds, setAgentIds] = useState<string[]>(() => [...initialAgentIds]);
  const [keys, setKeys] = useState<Record<string, string>>({});
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  // An older Raft Desktop: an OAuth sign-in goes on in the web app (an API key needs no sign-in). One that finishes
  // sign-ins itself keeps the form and signs in from here.
  const desktopHandoff = useMcpOAuthDesktopHandoff(appId);
  const handoff = headers || mcpOAuthFinishesInDesktop() ? null : desktopHandoff;

  const handleOutcome = useCallback((outcome: McpOAuthOutcome) => {
    if (outcome.kind === "connected") {
      if (kind === "personal") onConnected(outcome.result ? giveOutcomeOf(outcome.result) : null);
      else onConnected(null, adding ? (outcome.connectionId ?? startedAccountId.current ?? undefined) : undefined);
      return;
    }
    if (outcome.kind !== "closed") setError(formatMessage({ id: "mcpModel.connect.signInFailed" }));
  }, [adding, formatMessage, kind, onConnected]);
  const handleStartError = useCallback((startError: unknown) => {
    if (kind === "shared" && isMcpSharedAccountConflict(startError)) {
      onSharedTaken();
      return;
    }
    const code = refusalCodeOf((startError as { response?: { data?: unknown } } | null)?.response?.data);
    setError(code === "managed_mcp_account_exists"
      ? formatMessage({ id: "mcpModel.connect.exists" }, { app: appName })
      : mcpAppErrorMessage(startError, formatMessage));
  }, [appName, formatMessage, kind, onSharedTaken]);
  const signIn = useMcpOAuthSignIn({ appId, onOutcome: handleOutcome, onStartError: handleStartError, onLateResult });
  const busy = saving || signIn.starting || signIn.waiting;

  // An Agent ticked on opening comes first, so it is in view without scrolling, and stays a row even when it is an
  // App's own bot, so it can be unticked. The rest keep the server's order.
  const items = useMemo(() => {
    const ticked = new Set(initialAgentIds);
    const ids = view.agents.map((agent) => agent.agentId);
    return mcpModelAgentItems([...ids.filter((id) => ticked.has(id)), ...ids.filter((id) => !ticked.has(id))], lookup, ticked);
  }, [initialAgentIds, lookup, view.agents]);

  const handleKind = useCallback((next: unknown) => setKind(next === "shared" ? "shared" : "personal"), []);
  const handleKey = useCallback((name: string, value: string) => setKeys((current) => ({ ...current, [name]: value })), []);
  const handleOpenChange = useCallback((open: boolean) => {
    if (!open) {
      signIn.cancel();
      onClose();
    }
  }, [onClose, signIn]);
  const handleCancel = useCallback(() => {
    signIn.cancel();
    onClose();
  }, [onClose, signIn]);

  const keysReady = headerNames.length > 0 && headerNames.every((name) => (keys[name] ?? "").trim() !== "");
  const ready = kind === "shared" ? (!headers || keysReady) : agentIds.length > 0;

  const handleSubmit = useCallback(async () => {
    setError("");
    if (headers) {
      setSaving(true);
      try {
        const sent = Object.fromEntries(headerNames.map((name) => [name, keys[name] ?? ""]));
        const answer = await createMcpModelAccount(appId, {
          kind: "shared",
          headers: sent,
          ...(replaceAccountId !== null ? { accountId: replaceAccountId } : adding ? { add: true } : {}),
        });
        // Write-only: the key leaves this dialog's state once the server has it.
        setKeys({});
        onConnected(null, adding && "accountId" in answer && typeof answer.accountId === "string" ? answer.accountId : undefined);
      } catch (saveError) {
        handleStartError(saveError);
        setSaving(false);
      }
      return;
    }
    const body = kind === "personal" ? { kind, agentIds } : adding ? { kind, add: true } : { kind };
    startedAccountId.current = null;
    await signIn.startWith(async (appCompletion) => {
      const answer = await createMcpModelAccount(appId, body, appCompletion);
      if (!isMcpModelSignInStart(answer)) throw new Error("unexpected_account_answer");
      startedAccountId.current = answer.accountId ?? answer.connectionId ?? null;
      return answer;
    });
  }, [adding, agentIds, appId, handleStartError, headerNames, headers, keys, kind, onConnected, replaceAccountId, signIn]);

  const sharedLabel = formatMessage({ id: replacing ? "mcpModel.connect.replaceShared" : adding ? "mcpModel.connect.addShared" : "mcpModel.shared.title" });
  // With no question to ask, a new key or another shared account says so in the title.
  const title = canPersonal || !(replacing || adding) ? formatMessage({ id: "mcpModel.connect.title" }, { app: appName }) : sharedLabel;
  const closeLabel = formatMessage({ id: "common.confirm.closeDialog" });

  return (
    <Dialog open onOpenChange={handleOpenChange}>
      <NarrowDialogContent
        narrow="sheet"
        layer={1}
        size="md"
        aria-labelledby={titleId}
        data-testid="mcp-model-connect-dialog"
        title={title}
        titleId={titleId}
        closeLabel={closeLabel}
        closeDisabled={saving}
        header={null}
      >
        <DialogActions as={DialogHeader}>
          <DialogTitle id={titleId} className="flex min-w-0 items-center gap-2">
            <span aria-hidden className="contents"><ConnectedAppLogo name={appName} logoUrl={logoUrl} seed={appId} size="xs" /></span>
            <span className="min-w-0">{title}</span>
          </DialogTitle>
          <DialogClose disabled={saving} aria-label={closeLabel} />
        </DialogActions>
        <DialogBody className="stack-y-4">
          {handoff ? <McpOAuthDesktopNotice data-testid="mcp-model-connect-desktop" /> : (
            <>
              {error ? <Banner intent="warning" density="sm" data-testid="mcp-model-connect-error">{error}</Banner> : null}
              {canShared && canPersonal ? (
                <div className="stack-y-2">
                  <div id={whoseId} className="text-subhead font-semibold text-foreground">{formatMessage({ id: "mcpModel.connect.whose" })}</div>
                  <RadioGroup value={kind} onValueChange={handleKind} disabled={busy} aria-labelledby={whoseId} className="gap-2" data-testid="mcp-model-connect-kind">
                    <label className="flex items-center gap-2 text-subhead text-foreground">
                      <RadioGroupItem value="shared" data-testid="mcp-model-connect-kind-shared" />
                      {sharedLabel}
                    </label>
                    <label className="flex items-center gap-2 text-subhead text-foreground">
                      <RadioGroupItem value="personal" data-testid="mcp-model-connect-kind-personal" />
                      {formatMessage({ id: "mcpModel.personal.mine" })}
                    </label>
                  </RadioGroup>
                </div>
              ) : null}
              {kind === "shared" && replacing ? null : (
                <div className="stack-y-2">
                  <div id={whichId} className="text-subhead font-semibold text-foreground">{formatMessage({ id: "mcpModel.connect.which" })}</div>
                  {kind === "shared" ? (
                    <p className="text-callout text-foreground" data-testid={adding ? "mcp-model-connect-add-shared" : "mcp-model-connect-all-agents"}>
                      {formatMessage({ id: adding ? "mcpModel.connect.addSharedAgents" : "mcpModel.connect.allAgentsLater" })}
                    </p>
                  ) : (
                    <>
                      <ChoiceList
                        multiple
                        aria-labelledby={whichId}
                        searchLabel={formatMessage({ id: "mcpModel.agents.search" })}
                        searchPlaceholder={formatMessage({ id: "mcpModel.agents.search" })}
                        clearSearchLabel={formatMessage({ id: "mcpModel.agents.clearSearch" })}
                        noMatchLabel={formatMessage({ id: "mcpModel.agents.noMatch" })}
                        empty={formatMessage({ id: "mcpModel.agents.none" })}
                        items={items}
                        value={agentIds}
                        onValueChange={setAgentIds}
                        disabled={busy}
                      />
                      <Text.Sans size="small" variant="muted" render={<p />} data-testid="mcp-model-connect-acts-as-you">
                        {helperText(formatMessage({ id: "mcpModel.connect.actsAsYou" }), { why: "consequence", about: "mcp account" })}
                      </Text.Sans>
                    </>
                  )}
                </div>
              )}
              {headers && kind === "shared" ? (
                <div className="stack-y-2" data-testid="mcp-model-connect-key">
                  {headerNames.map((name) => <HeaderValueInput key={name} name={name} value={keys[name] ?? ""} onChange={handleKey} />)}
                  <Text.Sans size="small" variant="muted" render={<p />}>
                    {helperText(formatMessage({ id: "mcpModel.connect.keyHint" }), { why: "audience", about: "mcp api key" })}
                  </Text.Sans>
                </div>
              ) : null}
              {signIn.waiting ? (
                <McpOAuthWaitingBanner
                  blocked={signIn.blocked}
                  inBrowser={signIn.inBrowser}
                  onOpenSignInPage={signIn.openSignInPage}
                  onCancel={signIn.cancel}
                  data-testid="mcp-model-connect-waiting"
                />
              ) : null}
            </>
          )}
        </DialogBody>
        <DialogActions as={DialogFooter}>
          <Button type="button" variant="ghost" size="lg" onClick={handleCancel} disabled={saving} data-testid="mcp-model-connect-cancel">
            {formatMessage({ id: handoff ? "common.close" : "settings.mcpApp.cancel" })}
          </Button>
          <DialogCommit>
            {(inHead) => handoff ? (
              <McpOAuthOpenInBrowserButton onOpen={handoff.open} size={inHead ? "md" : "lg"} data-testid="mcp-model-connect-open-browser" />
            ) : (
              <Button
                type="button"
                variant="primary"
                size={inHead ? "md" : "lg"}
                loading={saving || signIn.starting}
                disabled={busy || !ready}
                onClick={handleSubmit}
                data-testid="mcp-model-connect-submit"
              >
                {headers
                  ? formatMessage({ id: "mcpModel.connect.save" })
                  : formatMessage({ id: "mcpModel.connect.signInWith" }, { app: appName })}
              </Button>
            )}
          </DialogCommit>
        </DialogActions>
      </NarrowDialogContent>
    </Dialog>
  );
}
