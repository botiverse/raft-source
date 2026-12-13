import { Button, Checkbox, Dialog, DialogBody, DialogClose, DialogFooter, DialogHeader, DialogTitle, RadioGroup, RadioGroupItem, Spinner, Text, helperText } from "@botiverse/raft-ui";
import { ChevronDown } from "lucide-react";
import { useCallback, useEffect, useId, useMemo, useState } from "react";
import { useIntl } from "react-intl";
import { useAgentStore } from "../../../store/agentStore";
import Banner from "../../ui/Banner";
import { ConnectedAppLogo } from "../ConnectedAppLogo";
import { DialogActions, DialogCommit, NarrowDialogContent } from "../../ui/NarrowDialog";
import { McpAccountAgentPicker } from "./McpAccountAgentPicker";
import { mcpAgentRowsOnly, mcpDefaultFollowers, mcpPickerAgents, mcpPickerSummary } from "./mcpAccountAgentRows";
import type { McpPickerAccount, McpPickerAgent, McpPickerValue } from "./mcpAccountAgentRows";
import { fetchMcpAccountAgents } from "./mcpAccountsApi";
import { emptyOAuthClientDraft, oauthClientDraftComplete, oauthClientPayload, withOAuthClientSetup } from "./managedMcpOAuthClient";
import type { McpAppOAuthClientSettings, OAuthClientDraft } from "./managedMcpOAuthClient";
import type { ManagedMcpOAuthClientMode } from "@botiverse/raft-shared";
import { mcpAppErrorMessage } from "./mcpAppApi";
import type { McpAccountKind, McpAppAccountAgent } from "./mcpAppApi";
import type { McpConnectAccountApp } from "./mcpAccountView";
import { McpOAuthClientFields } from "./McpOAuthClientFields";
import { McpOAuthDesktopNotice, McpOAuthOpenInBrowserButton } from "./McpOAuthDesktopNotice";
import { McpOAuthWaitingBanner } from "./McpOAuthWaitingBanner";
import type { McpOAuthBlocked } from "./mcpOAuthBlocked";
import { useMcpOAuthDesktopHandoff } from "./useMcpOAuthSignIn";
import type { McpOAuthStartBody } from "./useMcpOAuthSignIn";

/** A new account's client: the App's default choice (McpConnectionForm's add form starts the same). */
function initialClientDraft(settings: McpAppOAuthClientSettings, mode: ManagedMcpOAuthClientMode): OAuthClientDraft {
  return withOAuthClientSetup(
    emptyOAuthClientDraft(false, settings.policy, settings.raftClient, mode),
    settings.policy ? null : settings.setup,
  );
}

/** A hand-registered client's draft (Advanced › Use a registered client), with the template's setup guidance. */
function registeredClientDraft(settings: McpAppOAuthClientSettings): OAuthClientDraft {
  return withOAuthClientSetup(emptyOAuthClientDraft(false, null, false, "registered"), settings.setup);
}

/** A new account has no id yet: the picker compares against none. */
const NEW_ACCOUNT_ID = "";

/**
 * What Connect asks of the section: an OAuth sign-in with this body, and for a shared account the
 * Agents to turn the App on for once it connects.
 */
export interface McpConnectAccountRequest {
  body: McpOAuthStartBody;
  enableAgentIds: string[];
}

/**
 * "Connect another {App} account" (RFC 087 §7.1, D1; design `settings-add`, `m-settings-add`), from
 * the Accounts section of an OAuth App:
 *
 * - "Whose account is this?" (#proj-apps:#121, Kirby's mock v2): "Mine" (the default; Agents act as
 *   the viewer, only they choose which, it disconnects when they leave) or, for an admin, "The
 *   team's" (admins manage it, it can be the default or given to any Agent, nobody leaving affects
 *   it). The values stay `personal` / `shared`. An admin may always connect their own, whatever
 *   "Members can connect their own account" says (slock #16142); a member gets the dialog only while
 *   it is on, without the question.
 * - Which Agents: the W1 picker, for both. Mine: a personal picker; the team's: "All agents" (be the
 *   default) starts on only while the App has no default. Turned on while it has one, an info Banner
 *   right above Connect says it replaces that account and how many Agents move to the new one
 *   (`mcpDefaultFollowers`).
 * - OAuth client, last, above Connect, for either account type (the server keeps one per
 *   Connection): McpOAuthClientFields on the App's client settings. An `automatic` App has nothing
 *   to choose; `either` (or an App added by URL) registers automatically with no choice shown, "Use a
 *   registered client" under a collapsed Advanced at the end (cindyz / AppFather), unless its server's
 *   check said `manual_required`: then the choice shows, starting on a registered client. A
 *   `registered` App, or a provider without automatic registration (Google), defaults to Raft's own
 *   client where it has one, else asks for the client directly. Settings that can't be read are
 *   explained and Connect stays off, as the add form does (the server would refuse the sign-in).
 * - Connect: my account signs in with `kind: "personal"` and names the chosen Agents in the intent;
 *   a shared one with `kind: "shared"`, as the default when All agents is on, else naming its Agents
 *   (the App is turned on for those without it once it connects). Both send the chosen client
 *   (`oauthClient`: null for automatic registration or Raft's client, else the one typed in), and
 *   Connect waits until a typed-in client has what it needs.
 *
 * A member's (no team account to offer; design `m-connect-linear`) is "Use your {App} account":
 * no account type, the personal picker, "They act as you", and Sign in with {App}.
 *
 * The sign-in waits in its popup with the dialog open; the section closes it when it connects.
 */
export function McpConnectAccountDialog({
  appId,
  appName,
  app = null,
  canConnectShared,
  initialKind = "personal",
  currentDefault = null,
  clientSettings,
  error,
  registrationRefused = false,
  starting,
  waiting,
  blocked,
  inBrowser,
  onOpenSignInPage,
  onCancelSignIn,
  onConnect,
  onClose,
}: {
  appId: string;
  appName: string;
  /** Its icon, maker, server and summary for the head (`mcpConnectAccountApp`); absent: the title alone. */
  app?: McpConnectAccountApp | null;
  /** An admin: The team's is offered too. Without it the dialog is a member's, personal only. */
  canConnectShared: boolean;
  /** Whose account is chosen first: an admin's own (Connect account), or the team's (the details' notice's Sign in). */
  initialKind?: McpAccountKind;
  /** The App's default account now (its row's label), else null: All agents then starts on. */
  currentDefault?: string | null;
  /** The App's sign-in client settings (`mcpAppOAuthClientSettings`). */
  clientSettings: McpAppOAuthClientSettings;
  error: string;
  /**
   * `error` is the provider refusing automatic registration (`mcpOAuthRegistrationRefused`): Advanced opens with "Use a
   * registered client" ticked and the error right above it (cindyz, accounts-08).
   */
  registrationRefused?: boolean;
  starting: boolean;
  waiting: boolean;
  blocked: McpOAuthBlocked | null;
  /** Raft Desktop's sign-in waiting in the system browser (useMcpOAuthSignIn `inBrowser`). */
  inBrowser: boolean;
  onOpenSignInPage: () => void;
  onCancelSignIn: () => void;
  onConnect: (request: McpConnectAccountRequest) => void;
  onClose: () => void;
}) {
  const { formatMessage, formatList } = useIntl();
  const storeAgents = useAgentStore((state) => state.agents);
  const titleId = useId();
  const typeId = useId();
  const pickerId = useId();
  const clientId = useId();
  const [kind, setKind] = useState<McpAccountKind>(() => (initialKind === "shared" && canConnectShared ? "shared" : "personal"));
  const [personalValue, setPersonalValue] = useState<McpPickerValue>({ allAgents: false, agentIds: [] });
  const [sharedValue, setSharedValue] = useState<McpPickerValue>(() => ({ allAgents: currentDefault === null, agentIds: [] }));
  const [rows, setRows] = useState<McpAppAccountAgent[] | null>(null);
  const [loadError, setLoadError] = useState("");
  const busy = starting || waiting;
  // Raft Desktop: the sign-in goes on in the web app, so the choices below are never asked (nothing to redo there).
  const handoff = useMcpOAuthDesktopHandoff(appId);
  // A member's dialog: their own account only, as design `m-connect-linear`.
  const personalOnly = !canConnectShared;
  // The server refuses sign-in until it can confirm the template's mode; say so instead of a choice it would reject.
  const clientModeUnknown = clientSettings.mode === null;
  const clientMode: ManagedMcpOAuthClientMode = clientSettings.mode ?? "either";
  // An App that takes either client whose server's check said a client must be registered by hand: automatic
  // registration won't work there, so its choice is shown and starts on a registered client.
  const manualRequired = clientSettings.mode === "either" && clientSettings.policy === null && app?.manualClientRequired === true;
  const startDraft = useCallback(
    () => (manualRequired ? registeredClientDraft(clientSettings) : initialClientDraft(clientSettings, clientMode)),
    [clientMode, clientSettings, manualRequired],
  );
  // One choice for whichever account type: the client belongs to the Connection, not to its kind.
  // Settings that change while open (a reload: mode read at last, Raft's client gone) start it over.
  const settingsKey = JSON.stringify([clientSettings.mode, manualRequired, clientSettings.policy?.apiService ?? null, clientSettings.raftClient, clientSettings.setup]);
  const [draftKey, setDraftKey] = useState(settingsKey);
  const [oauthClient, setOAuthClient] = useState<OAuthClientDraft>(startDraft);
  if (draftKey !== settingsKey) {
    setDraftKey(settingsKey);
    setOAuthClient(startDraft());
  }
  // The OAuth client (cindyz / AppFather, 2026-11-30, accounts-08). Where automatic registration can't be used (a
  // registered-only template, a provider policy, a server whose check said a client must be registered by hand, or
  // settings that can't be read, explained) the choice is shown as it was. Where it can (`either`), Raft registers
  // itself and "Use a registered client" waits under a collapsed Advanced at the dialog's end; folding Advanced goes
  // back to automatic registration, so nothing hidden is sent. An automatic-only App has nothing to choose.
  const showClient = clientModeUnknown || clientSettings.policy !== null || clientMode === "registered" || manualRequired;
  const advanced = !showClient && clientMode === "either";
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const advancedId = useId();
  const usesRegistered = advanced && oauthClient.mode === "custom";
  const toggleAdvanced = useCallback(() => {
    if (advancedOpen) setOAuthClient(initialClientDraft(clientSettings, "either"));
    setAdvancedOpen(!advancedOpen);
  }, [advancedOpen, clientSettings]);
  // Automatic registration refused or unsupported: open Advanced on a registered client, once per such error.
  const [refusedFor, setRefusedFor] = useState("");
  const refusedHere = advanced && registrationRefused && error !== "";
  if (refusedHere && error !== refusedFor) {
    setRefusedFor(error);
    setAdvancedOpen(true);
    setOAuthClient(registeredClientDraft(clientSettings));
  }
  const handleUseRegistered = useCallback((checked: boolean) => {
    setOAuthClient(checked ? registeredClientDraft(clientSettings) : initialClientDraft(clientSettings, "either"));
  }, [clientSettings]);
  const clientReady = !clientModeUnknown && oauthClientDraftComplete(oauthClient);

  useEffect(() => {
    let live = true;
    fetchMcpAccountAgents(appId)
      .then((view) => { if (live) setRows(view.agents); })
      .catch((fetchError: unknown) => { if (live) setLoadError(mcpAppErrorMessage(fetchError, formatMessage)); });
    return () => { live = false; };
  }, [appId, formatMessage]);

  // Agents only (accounts-09, mcpPickerAgents); the default's followers the banner counts are the same agents.
  const agents = useMemo((): McpPickerAgent[] => (rows ? mcpPickerAgents(rows, storeAgents) : []), [rows, storeAgents]);
  const followers = useMemo(() => (rows ? mcpDefaultFollowers(mcpAgentRowsOnly(rows, storeAgents)) : []), [rows, storeAgents]);
  const account = useMemo((): McpPickerAccount => ({ kind, connectionId: NEW_ACCOUNT_ID }), [kind]);
  const value = kind === "shared" ? sharedValue : personalValue;
  // What connecting does besides the choice: the App turned on for those without it, and who moves here.
  const summary = useMemo(() => mcpPickerSummary(account, agents, value), [account, agents, value]);
  const names = useCallback((list: readonly McpPickerAgent[]) => formatList(list.map((agent) => agent.name), { type: "conjunction" }), [formatList]);

  const handleKind = useCallback((next: unknown) => setKind(next === "shared" ? "shared" : "personal"), []);
  const handleChange = useCallback((next: McpPickerValue) => {
    if (kind === "shared") setSharedValue(next);
    else setPersonalValue(next);
  }, [kind]);
  const handleOpenChange = useCallback((open: boolean) => {
    if (!open) onClose();
  }, [onClose]);

  const handleConnect = useCallback(() => {
    if (!clientReady) return;
    const client = oauthClientPayload(oauthClient);
    const clientBody = client === undefined ? {} : { oauthClient: client };
    if (kind === "personal") {
      onConnect({ body: { kind: "personal", name: appName, makeDefault: false, ...clientBody, intent: { agentIds: personalValue.agentIds } }, enableAgentIds: [] });
      return;
    }
    const { allAgents, agentIds } = sharedValue;
    const enable = mcpPickerSummary(account, agents, sharedValue).needsEnable.map((agent) => agent.agentId);
    onConnect({
      body: { kind: "shared", name: appName, makeDefault: allAgents, ...clientBody, ...(!allAgents && agentIds.length > 0 ? { intent: { agentIds } } : {}) },
      enableAgentIds: allAgents ? [] : enable,
    });
  }, [account, agents, appName, clientReady, kind, oauthClient, onConnect, personalValue.agentIds, sharedValue]);

  const title = formatMessage({
    id: personalOnly
      ? "settings.mcpApp.accounts.useMyAccountTitle"
      : app?.firstAccount ? "settings.mcpApp.accounts.connectFirstTitle" : "settings.mcpApp.accounts.connectTitle",
  }, { app: appName });
  const source = app?.maker && app.host
    ? formatMessage({ id: "settings.mcpApp.accounts.connectSource" }, { maker: app.maker, host: app.host })
    : app?.maker ?? app?.host ?? null;
  const closeLabel = formatMessage({ id: "common.confirm.closeDialog" });
  // The refusal is said right above the registered client it points to, not at the top.
  const shown = refusedHere ? loadError : error || loadError;
  // Whose account it is (#proj-apps:#121): the owner is what differs, not who uses it. Each answer
  // says who acts, who decides which Agents use it, and what happens when someone leaves.
  // The team's first, as v33 C2 (accounts-09); Mine stays the default choice.
  const options: Array<{ value: McpAccountKind; title: string; hint: string }> = [
    ...(canConnectShared
      ? [{ value: "shared" as const, title: formatMessage({ id: "settings.mcpApp.accounts.whoseTeam" }), hint: formatMessage({ id: "settings.mcpApp.accounts.whoseTeamHint" }) }]
      : []),
    {
      value: "personal",
      title: formatMessage({ id: "settings.mcpApp.accounts.whoseMine" }),
      hint: formatMessage({ id: "settings.mcpApp.accounts.whoseMineHint" }),
    },
  ];

  return (
    <Dialog open onOpenChange={handleOpenChange}>
      <NarrowDialogContent
        narrow="sheet"
        layer={1}
        size="md"
        aria-labelledby={titleId}
        data-testid="mcp-connect-account-dialog"
        title={title}
        titleId={titleId}
        closeLabel={closeLabel}
        header={null}
      >
        <DialogActions as={DialogHeader}>
          <DialogTitle id={titleId} className="flex min-w-0 items-center gap-2">
            {app ? <span aria-hidden className="contents"><ConnectedAppLogo name={appName} logoUrl={app.logoUrl} seed={appId} size="xs" /></span> : null}
            <span className="min-w-0">{title}</span>
          </DialogTitle>
          <DialogClose aria-label={closeLabel} />
        </DialogActions>
        <DialogBody className="stack-y-4">
          {source || app?.summary ? (
            <div className="stack-y-1" data-testid="mcp-connect-account-about">
              {source ? <Text.Sans size="small" variant="note" render={<p />} data-testid="mcp-connect-account-source">{source}</Text.Sans> : null}
              {app?.summary ? <p className="break-words text-callout text-foreground" data-testid="mcp-connect-account-summary">{app.summary}</p> : null}
            </div>
          ) : null}
          {handoff ? <McpOAuthDesktopNotice data-testid="mcp-connect-account-desktop" /> : (
            <>
            {shown ? <Banner intent="warning" density="sm" data-testid="mcp-connect-account-error">{shown}</Banner> : null}
            {personalOnly ? null : (
              <div className="stack-y-2">
                <div id={typeId} className="text-subhead font-bold text-foreground">{formatMessage({ id: "settings.mcpApp.accounts.whoseAccount" })}</div>
                <RadioGroup value={kind} onValueChange={handleKind} disabled={busy} aria-labelledby={typeId} className="gap-2" data-testid="mcp-connect-account-type">
                  {options.map((option) => (
                    <label key={option.value} className="flex items-start gap-2">
                      <RadioGroupItem value={option.value} aria-label={option.title} className="mt-0.5 shrink-0" data-testid={`mcp-connect-account-type-${option.value}`} />
                      <span className="min-w-0">
                        <span className="block text-subhead font-bold text-foreground">{option.title}</span>
                        <span className="mt-0.5 block text-caption text-foreground-muted">{option.hint}</span>
                      </span>
                    </label>
                  ))}
                </RadioGroup>
              </div>
            )}
            <div className="stack-y-2">
              <div id={pickerId} className="text-subhead font-bold text-foreground">
                {formatMessage({ id: kind === "shared" ? "settings.mcpApp.accounts.whichAgents" : "settings.mcpApp.accounts.whichAgentsYours" })}
              </div>
              {rows === null ? (
                loadError ? null : <div className="flex justify-center py-6"><Spinner /></div>
              ) : (
                <>
                  {/* Keyed by kind: each picker keeps its own search. */}
                  <McpAccountAgentPicker key={kind} account={account} agents={agents} value={value} onChange={handleChange} disabled={busy} aria-labelledby={pickerId} />
                  {summary.needsEnable.length > 0 ? (
                    <p className="text-caption text-foreground-muted" data-testid="mcp-connect-account-enables">
                      {formatMessage({ id: "settings.mcpApp.accounts.alsoTurnsOn" }, { app: appName, names: names(summary.needsEnable) })}
                    </p>
                  ) : null}
                  {summary.moved.length > 0 ? (
                    <p className="text-caption text-foreground-muted" data-testid="mcp-connect-account-moves">
                      {formatMessage({ id: "settings.mcpApp.accounts.willMove" }, { names: names(summary.moved) })}
                    </p>
                  ) : null}
                  {personalOnly ? (
                    <p className="text-caption text-foreground-muted" data-testid="mcp-connect-account-acts-as-you">
                      {formatMessage({ id: "settings.mcpApp.accounts.actsAsYou" })}
                    </p>
                  ) : null}
                </>
              )}
            </div>
            {showClient ? (
              <div className="stack-y-2" data-testid="mcp-connect-account-client">
                <div id={clientId} className="text-subhead font-bold text-foreground">{formatMessage({ id: "settings.mcpApp.oauthClient.label" })}</div>
                {clientModeUnknown ? (
                  <Banner intent="warning" density="sm" data-testid="mcp-oauth-client-mode-unavailable">
                    {formatMessage({ id: "settings.mcpApp.connections.clientModeUnavailable" })}
                  </Banner>
                ) : (
                  <McpOAuthClientFields
                    value={oauthClient}
                    onChange={setOAuthClient}
                    policy={clientSettings.policy}
                    raftClient={clientSettings.raftClient}
                    clientMode={clientMode}
                    setup={clientSettings.setup}
                    labelledBy={clientId}
                    disabled={busy}
                  />
                )}
              </div>
            ) : null}
            {advanced ? (
              <div className="stack-y-3" data-testid="mcp-connect-account-advanced">
                {refusedHere ? <Banner intent="warning" density="sm" data-testid="mcp-connect-account-error">{error}</Banner> : null}
                <Button
                  type="button"
                  variant="ghost"
                  size="md"
                  className="-ms-2.5 self-start"
                  onClick={toggleAdvanced}
                  aria-expanded={advancedOpen}
                  aria-controls={advancedOpen ? advancedId : undefined}
                  disabled={busy}
                  data-testid="mcp-connect-account-advanced-toggle"
                >
                  {formatMessage({ id: "settings.mcpApp.accounts.advanced" })}
                  <ChevronDown aria-hidden className={advancedOpen ? "rotate-180" : undefined} />
                </Button>
                {advancedOpen ? (
                  <div id={advancedId} className="ms-1 stack-y-3 border-l border-line-hairline ps-3">
                    <label className="flex items-center gap-2 text-subhead text-foreground">
                      <Checkbox checked={usesRegistered} onCheckedChange={handleUseRegistered} disabled={busy} data-testid="mcp-connect-account-use-registered" />
                      {formatMessage({ id: "settings.mcpApp.oauthClient.custom" })}
                    </label>
                    {usesRegistered ? (
                      <McpOAuthClientFields
                        value={oauthClient}
                        onChange={setOAuthClient}
                        clientMode="registered"
                        setup={clientSettings.setup}
                        disabled={busy}
                      />
                    ) : null}
                  </div>
                ) : null}
              </div>
            ) : null}
            {/* Taking over the default: said right above Connect, with how many Agents move to it. */}
            {kind === "shared" && sharedValue.allAgents && currentDefault !== null && rows !== null ? (
              <Banner intent="info" density="sm" withIcon live={false} data-testid="mcp-connect-account-replaces-default">
                {helperText(formatMessage({ id: "settings.mcpApp.accounts.connectReplacesDefault" }, { account: currentDefault, count: followers.length }), { why: "consequence", about: "default account" })}
              </Banner>
            ) : null}
            {waiting ? (
              <McpOAuthWaitingBanner blocked={blocked} inBrowser={inBrowser} onOpenSignInPage={onOpenSignInPage} onCancel={onCancelSignIn} data-testid="mcp-connect-account-waiting" />
            ) : null}
            </>
          )}
        </DialogBody>
        <DialogActions as={DialogFooter}>
          <Button type="button" variant="ghost" size="lg" onClick={onClose} data-testid="mcp-connect-account-cancel">
            {formatMessage({ id: handoff ? "common.close" : "settings.mcpApp.cancel" })}
          </Button>
          <DialogCommit>
            {(inHead) => handoff ? (
              <McpOAuthOpenInBrowserButton onOpen={handoff.open} size={inHead ? "md" : "lg"} data-testid="mcp-connect-account-open-browser" />
            ) : (
              <Button
                type="button"
                variant="primary"
                size={inHead ? "md" : "lg"}
                loading={starting}
                disabled={busy || rows === null || !clientReady}
                onClick={handleConnect}
                data-testid="mcp-connect-account-submit"
              >
                {/* Either account type signs in with the service (v33 C2: "Sign in with Notion", accounts-08). */}
                {formatMessage({ id: "settings.mcpApp.accounts.signInWith" }, { app: appName })}
              </Button>
            )}
          </DialogCommit>
        </DialogActions>
      </NarrowDialogContent>
    </Dialog>
  );
}
