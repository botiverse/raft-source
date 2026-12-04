import { Button, Dialog, DialogBody, DialogClose, DialogFooter, DialogHeader, DialogTitle, RadioGroup, RadioGroupItem, Spinner, helperText } from "@botiverse/raft-ui";
import { useCallback, useEffect, useId, useMemo, useState } from "react";
import { useIntl } from "react-intl";
import { useAgentStore } from "../../../store/agentStore";
import Banner from "../../ui/Banner";
import { DialogActions, DialogCommit, NarrowDialogContent } from "../../ui/NarrowDialog";
import { McpAccountAgentPicker } from "./McpAccountAgentPicker";
import { mcpDefaultFollowers, mcpPickerAgents, mcpPickerSummary } from "./mcpAccountAgentRows";
import type { McpPickerAccount, McpPickerAgent, McpPickerValue } from "./mcpAccountAgentRows";
import { fetchMcpAccountAgents } from "./mcpAccountsApi";
import { emptyOAuthClientDraft, oauthClientDraftComplete, oauthClientPayload, withOAuthClientSetup } from "./managedMcpOAuthClient";
import type { McpAppOAuthClientSettings, OAuthClientDraft } from "./managedMcpOAuthClient";
import { mcpAppErrorMessage } from "./mcpAppApi";
import type { McpAccountKind, McpAppAccountAgent } from "./mcpAppApi";
import { McpOAuthClientFields } from "./McpOAuthClientFields";
import { McpOAuthWaitingBanner } from "./McpOAuthWaitingBanner";
import type { McpOAuthStartBody } from "./useMcpOAuthSignIn";

/** A new account's client: the App's default choice (McpConnectionForm's add form starts the same). */
function initialClientDraft(settings: McpAppOAuthClientSettings): OAuthClientDraft {
  return withOAuthClientSetup(
    emptyOAuthClientDraft(false, settings.policy, settings.raftClient, settings.mode ?? "either"),
    settings.policy ? null : settings.setup,
  );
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
 *   to choose; `either` (or an App added by URL) defaults to automatic registration with "Use a registered client" beside it; a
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
  canConnectShared,
  currentDefault = null,
  clientSettings,
  error,
  starting,
  waiting,
  blockedUrl,
  onOpenSignInPage,
  onCancelSignIn,
  onConnect,
  onClose,
}: {
  appId: string;
  appName: string;
  /** An admin: The team's is offered too. Without it the dialog is a member's, personal only. */
  canConnectShared: boolean;
  /** The App's default account now (its row's label), else null: All agents then starts on. */
  currentDefault?: string | null;
  /** The App's sign-in client settings (`mcpAppOAuthClientSettings`). */
  clientSettings: McpAppOAuthClientSettings;
  error: string;
  starting: boolean;
  waiting: boolean;
  blockedUrl: string | null;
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
  const [kind, setKind] = useState<McpAccountKind>("personal");
  const [personalValue, setPersonalValue] = useState<McpPickerValue>({ allAgents: false, agentIds: [] });
  const [sharedValue, setSharedValue] = useState<McpPickerValue>(() => ({ allAgents: currentDefault === null, agentIds: [] }));
  const [rows, setRows] = useState<McpAppAccountAgent[] | null>(null);
  const [loadError, setLoadError] = useState("");
  const busy = starting || waiting;
  // A member's dialog: their own account only, as design `m-connect-linear`.
  const personalOnly = !canConnectShared;
  // The server refuses sign-in until it can confirm the template's mode; say so instead of a choice it would reject.
  const clientModeUnknown = clientSettings.mode === null;
  const clientMode = clientSettings.mode ?? "either";
  // One choice for whichever account type: the client belongs to the Connection, not to its kind.
  // Settings that change while open (a reload: mode read at last, Raft's client gone) start it over.
  const settingsKey = JSON.stringify([clientSettings.mode, clientSettings.policy?.apiService ?? null, clientSettings.raftClient, clientSettings.setup]);
  const [draftKey, setDraftKey] = useState(settingsKey);
  const [oauthClient, setOAuthClient] = useState<OAuthClientDraft>(() => initialClientDraft(clientSettings));
  if (draftKey !== settingsKey) {
    setDraftKey(settingsKey);
    setOAuthClient(initialClientDraft(clientSettings));
  }
  // Nothing to choose for an automatic-only App; a provider policy always has its own client fields.
  const showClient = clientModeUnknown || clientSettings.policy !== null || clientMode !== "automatic";
  const clientReady = !clientModeUnknown && oauthClientDraftComplete(oauthClient);

  useEffect(() => {
    let live = true;
    fetchMcpAccountAgents(appId)
      .then((view) => { if (live) setRows(view.agents); })
      .catch((fetchError: unknown) => { if (live) setLoadError(mcpAppErrorMessage(fetchError, formatMessage)); });
    return () => { live = false; };
  }, [appId, formatMessage]);

  const agents = useMemo((): McpPickerAgent[] => (rows ? mcpPickerAgents(rows, storeAgents) : []), [rows, storeAgents]);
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

  const title = formatMessage({ id: personalOnly ? "settings.mcpApp.accounts.useMyAccountTitle" : "settings.mcpApp.accounts.connectTitle" }, { app: appName });
  const closeLabel = formatMessage({ id: "common.confirm.closeDialog" });
  const shown = error || loadError;
  // Whose account it is (#proj-apps:#121): the owner is what differs, not who uses it. Each answer
  // says who acts, who decides which Agents use it, and what happens when someone leaves.
  const options: Array<{ value: McpAccountKind; title: string; hint: string }> = [
    {
      value: "personal",
      title: formatMessage({ id: "settings.mcpApp.accounts.whoseMine" }),
      hint: formatMessage({ id: "settings.mcpApp.accounts.whoseMineHint" }),
    },
    ...(canConnectShared
      ? [{ value: "shared" as const, title: formatMessage({ id: "settings.mcpApp.accounts.whoseTeam" }), hint: formatMessage({ id: "settings.mcpApp.accounts.whoseTeamHint" }) }]
      : []),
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
          <DialogTitle id={titleId}>{title}</DialogTitle>
          <DialogClose aria-label={closeLabel} />
        </DialogActions>
        <DialogBody className="stack-y-4">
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
          {/* Taking over the default: said right above Connect, with how many Agents move to it. */}
          {kind === "shared" && sharedValue.allAgents && currentDefault !== null && rows !== null ? (
            <Banner intent="info" density="sm" withIcon live={false} data-testid="mcp-connect-account-replaces-default">
              {helperText(formatMessage({ id: "settings.mcpApp.accounts.connectReplacesDefault" }, { account: currentDefault, count: mcpDefaultFollowers(rows).length }), { why: "consequence", about: "default account" })}
            </Banner>
          ) : null}
          {waiting ? (
            <McpOAuthWaitingBanner blockedUrl={blockedUrl} onOpenSignInPage={onOpenSignInPage} onCancel={onCancelSignIn} data-testid="mcp-connect-account-waiting" />
          ) : null}
        </DialogBody>
        <DialogActions as={DialogFooter}>
          <Button type="button" variant="ghost" size="lg" onClick={onClose} data-testid="mcp-connect-account-cancel">
            {formatMessage({ id: "settings.mcpApp.cancel" })}
          </Button>
          <DialogCommit>
            {(inHead) => (
              <Button
                type="button"
                variant="primary"
                size={inHead ? "md" : "lg"}
                loading={starting}
                disabled={busy || rows === null || !clientReady}
                onClick={handleConnect}
                data-testid="mcp-connect-account-submit"
              >
                {personalOnly
                  ? formatMessage({ id: "settings.mcpApp.accounts.signInWith" }, { app: appName })
                  : formatMessage({ id: "settings.mcpApp.accounts.connectAction" })}
              </Button>
            )}
          </DialogCommit>
        </DialogActions>
      </NarrowDialogContent>
    </Dialog>
  );
}
