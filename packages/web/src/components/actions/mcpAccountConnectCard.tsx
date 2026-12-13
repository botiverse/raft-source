// An MCP account request card's Connect my account (#wg-apps-ux:#63; action-card.v1 schemaVersion 12, the open
// intent `mcp_account_connect`, capability `intent.mcp_account_connect`), the frame's part of it: the button is the
// spec's (actionCardSpecBuilder's connectMcp, on a card with an `addressee`), carries no parameters and is prefilled
// from the card's action (`mcpServerId`, `agentId`), as every `open` is.
//
// It opens the App's Connect dialog as App detail › 账号 does (McpModelConnectDialog: the same title, My account
// chosen, the card's Agent ticked and listed first); the person can still change both. A viewer who already has
// their own account on the App gets that account's 选择 Agent instead (McpModelAgentChoiceDialog, the card's Agent
// added), as App detail offers them no second one. What a connect gave says itself in a toast (the outcome lines of
// App detail's notice); the card itself is not changed here.
//
// No gate (Tenny, #wg-apps-ux:#63 54d84233): anyone who sees the card may press it, including someone from another
// Server in a joint channel. Its refusals read in plain words, never the generic line:
//   - At the press, on the card's error line: before anything is asked, a viewer looking at another Server's card
//     (they are not a member there, a guest there, or a member who should switch to it) and a guest here; once the
//     App's accounts are read, their saying this viewer can't connect their own (members can't connect, or none here).
//   - The server refusing the sign-in in the dialog: its own sentence there (McpModelConnectDialog's refusal line,
//     mcpAppErrorMessage).
//
// Nothing to open, never a dialog that can't be filled (Tenny, same message and 13a18f3c):
//   - The card names no App or no Agent: the button is drawn as the button this build can't run (Open in web; on the
//     web Reload: actionCardUnrunnableOpensInWeb).
//   - At the press the App answers 404, or its accounts (the Agents this viewer can see) don't list the Agent: gone,
//     or not theirs to see. Reloading won't help, so no Reload: the button goes and one line in the actions row says
//     which is gone.
// The agent store is not judged before the press: it can say "loaded" with one Agent in it (ensureAgentProfile) or
// after a failed read.
//
// While the Server's account model is off the button is not drawn at all on this Server's cards: the dialog is the
// model's, and the card's own Not now / Use my account (mcpAccountRequestCard.tsx) answer it. Another Server's card
// keeps it (that Server's flag isn't this one's): its press says where to go, and asks nothing.

import { useCallback, useMemo, useState } from "react";
import type { ComponentProps, ReactNode } from "react";
import { useIntl } from "react-intl";
import { MessageActionCardActions, MessageActionCardActionsNote, helperText, toast } from "@botiverse/raft-ui";
import type { ActionCardMetadata, ActionCardRenderedCard } from "@botiverse/raft-shared";
import api from "../../api/client";
import { deferredDialog } from "../../boot/deferredUi";
import { useAgentStore } from "../../store/agentStore";
import { useServerStore } from "../../store/serverStore";
import { mcpAppErrorMessage } from "../settings/mcpApps/mcpAppApi";
import { fetchMcpModelAccounts, isMcpAccountModelOff, putMcpModelAccountAgents } from "../settings/mcpApps/accountModel/mcpAccountModelApi";
import type { McpGiveOutcome, McpModelAccountsView, McpModelPersonalAccount } from "../settings/mcpApps/accountModel/mcpAccountModelApi";
import { mcpGiveOutcomeLines, mcpModelAgentLookup, mcpModelConnectKinds } from "../settings/mcpApps/accountModel/mcpAccountModelView";
import { mcpModelAgentItems } from "../settings/mcpApps/accountModel/mcpModelAgentItems";
import { useMcpAccountModelFlag } from "../settings/mcpApps/accountModel/useMcpModelRead";
import type { McpModelConnectDialog as McpModelConnectDialogComponent } from "../settings/mcpApps/accountModel/McpModelConnectDialog";
import type { McpModelAgentChoiceDialog as McpModelAgentChoiceDialogComponent } from "../settings/mcpApps/accountModel/McpModelAgentChoiceDialog";

// Opened by a press: out of the first download (boot/deferredUi).
const McpModelConnectDialog = deferredDialog<ComponentProps<typeof McpModelConnectDialogComponent>>(
  () => import("../settings/mcpApps/accountModel/McpModelConnectDialog").then((module) => ({ default: module.McpModelConnectDialog })),
);
const McpModelAgentChoiceDialog = deferredDialog<ComponentProps<typeof McpModelAgentChoiceDialogComponent>>(
  () => import("../settings/mcpApps/accountModel/McpModelAgentChoiceDialog").then((module) => ({ default: module.McpModelAgentChoiceDialog })),
);

/** The App as the dialog's title shows it. */
interface ConnectApp { id: string; name: string; logoUrl: string | null }

type Open =
  | { kind: "connect"; app: ConnectApp; view: McpModelAccountsView; agentId: string }
  | { kind: "give"; app: ConnectApp; view: McpModelAccountsView; account: McpModelPersonalAccount; agentId: string };

export interface McpAccountConnectCard {
  /**
   * The spec's Connect my account is not drawn: the account model is off on this Server and the card is this Server's,
   * or the press found the App or the Agent gone (`goneNote` says so instead).
   */
  hidden: boolean;
  /** No App or Agent on the card: the button is drawn as Open in web (Reload on the web). */
  fallsBack: boolean;
  /** The press found the App or the Agent gone: the line in the button's place; null otherwise. */
  goneNote: ReactNode;
  /** Connect my account pressed: reads the App's accounts, then opens its dialog or says why not. */
  open: () => Promise<void>;
  /** The open dialog, if any. */
  dialog: ReactNode;
}

/** A personal connect needs no key: no header names. */
const NO_HEADERS: readonly string[] = [];

const NO_STORE_AGENTS: ReturnType<typeof useAgentStore.getState>["agents"] = [];

const statusOf = (err: unknown) => (err as { response?: { status?: unknown } } | null)?.response?.status;
const isUsableId = (value: unknown): value is string => typeof value === "string" && value.trim() !== "";

/** The App's name as the card's title has it (the server's, at prepare time): the dialog's title while its own read fails. */
function cardAppName(card: ActionCardRenderedCard): string | null {
  const app = typeof card.title === "object" ? card.title.params?.app : undefined;
  return typeof app === "string" && app.trim() ? app.trim() : null;
}

export function useMcpAccountConnectCard({ metadata, card, sourceReadOnly, setError }: {
  metadata: ActionCardMetadata;
  card: ActionCardRenderedCard;
  /** Another Server's card (useActionCardAccess): nothing is read from here. */
  sourceReadOnly: boolean;
  /** The frame's error line. */
  setError: (error: string | null) => void;
}): McpAccountConnectCard {
  const intl = useIntl();
  const { formatMessage } = intl;
  const accountModel = useMcpAccountModelFlag();
  const action = metadata.action.type === "integration:connect_mcp" ? metadata.action : null;
  const appId = isUsableId(action?.mcpServerId) ? action.mcpServerId : null;
  const agentId = isUsableId(action?.agentId) ? action.agentId.toLowerCase() : null;
  const role = useServerStore((state) => state.current?.role);
  // The card's Server as the viewer's own list has it (null: not a member there).
  const cardServer = useServerStore((state) => (sourceReadOnly && metadata.sourceServerId
    ? state.servers.find((server) => server.id === metadata.sourceServerId) ?? null
    : null));
  const cardServerName = cardServer?.name ?? metadata.targetServerName ?? null;
  const fallbackName = cardAppName(card);
  /** What the press found gone, if anything. */
  const [gone, setGone] = useState<"app" | "agent" | null>(null);
  const [opened, setOpened] = useState<Open | null>(null);
  // Names for the outcome lines and the agent choice: read only while a dialog is open, so no other card follows the store.
  const storeAgents = useAgentStore((state) => (opened ? state.agents : NO_STORE_AGENTS));

  /** Why this viewer can't connect their own account, from the App's accounts (the server decided `can`; this picks words). */
  // "Members can't connect" only for a member: an owner or admin isn't held by that setting, so it isn't their reason.
  const cannotConnectText = useCallback((view: McpModelAccountsView, app: string) => {
    if (view.authMode === "oauth" && role === "guest") return formatMessage({ id: "actionCard.mcpAccountConnect.guest" }, { app });
    if (view.authMode === "oauth" && !view.membersCanConnect && role === "member") return formatMessage({ id: "actionCard.mcpAccountConnect.membersCannotConnect" }, { app });
    return formatMessage({ id: "actionCard.mcpAccountConnect.noPersonal" }, { app });
  }, [formatMessage, role]);

  /** A guest's own account can't be connected: said with the App's name where the card has it. */
  const guestText = useCallback(() => (fallbackName
    ? formatMessage({ id: "actionCard.mcpAccountConnect.guest" }, { app: fallbackName })
    : formatMessage({ id: "actionCard.mcpAccountConnect.guestUnnamed" })), [fallbackName, formatMessage]);

  const open = useCallback(async () => {
    setError(null);
    // No App or Agent on the card: the button is Open in web already (fallsBack), so a press never gets here.
    if (!appId || !agentId) return;
    // Another Server's card: its Apps are that Server's, so say so before anything is asked.
    if (sourceReadOnly) {
      setError(cardServer?.role === "guest"
        ? guestText()
        : cardServer
          ? formatMessage({ id: "actionCard.mcpAccountConnect.switchServer" }, { server: cardServer.name })
          : cardServerName
            ? formatMessage({ id: "actionCard.mcpAccountConnect.otherServer" }, { server: cardServerName })
            : formatMessage({ id: "actionCard.mcpAccountConnect.otherServerUnnamed" }));
      return;
    }
    // A guest can't connect their own account: said before anything is asked (the App's accounts are no guest's to read).
    if (role === "guest") {
      setError(guestText());
      return;
    }
    const [accounts, appView] = await Promise.allSettled([
      fetchMcpModelAccounts(appId),
      api.get<{ profile?: { name?: unknown; logoUrl?: unknown } }>(`/mcp/apps/${appId}`),
    ]);
    if (accounts.status === "rejected") {
      const err: unknown = accounts.reason;
      // The App is gone (or not this viewer's to see): nothing to fill the dialog with.
      if (statusOf(err) === 404 && !isMcpAccountModelOff(err)) setGone("app");
      else setError(mcpAppErrorMessage(err, formatMessage) || formatMessage({ id: "settings.mcpApp.error.generic" }));
      return;
    }
    const view = accounts.value;
    if (!view.agents.some((agent) => agent.agentId.toLowerCase() === agentId)) {
      setGone("agent");
      return;
    }
    const profile = appView.status === "fulfilled" ? appView.value.data?.profile : undefined;
    const name = (typeof profile?.name === "string" && profile.name.trim() ? profile.name.trim() : null) ?? fallbackName;
    // No name for the title from either: say why the App's read failed rather than open a dialog without one.
    if (!name) {
      setError((appView.status === "rejected" ? mcpAppErrorMessage(appView.reason, formatMessage) : "") || formatMessage({ id: "settings.mcpApp.error.generic" }));
      return;
    }
    const app: ConnectApp = { id: appId, name, logoUrl: typeof profile?.logoUrl === "string" ? profile.logoUrl : null };
    // The view's own id for the Agent (the card's may differ in case).
    const viewAgentId = view.agents.find((agent) => agent.agentId.toLowerCase() === agentId)!.agentId;
    const mine = view.personal.find((account) => account.isMine);
    if (mine) {
      setOpened({ kind: "give", app, view, account: mine, agentId: viewAgentId });
      return;
    }
    if (!mcpModelConnectKinds(view).personal) {
      setError(cannotConnectText(view, app.name));
      return;
    }
    setOpened({ kind: "connect", app, view, agentId: viewAgentId });
  }, [agentId, appId, cannotConnectText, cardServer, cardServerName, fallbackName, formatMessage, guestText, role, setError, sourceReadOnly]);

  const close = useCallback(() => setOpened(null), []);
  const lookup = useMemo(() => mcpModelAgentLookup(storeAgents), [storeAgents]);
  const nameOf = useCallback((id: string) => lookup(id).name, [lookup]);
  /** What a connect or a give did, said as App detail's notice says it. */
  const tell = useCallback((outcome: McpGiveOutcome | null) => {
    const { lines, warning } = outcome ? mcpGiveOutcomeLines(outcome, nameOf, intl) : { lines: [], warning: false };
    const text = lines.length > 0 ? lines.join(" ") : formatMessage({ id: "mcpModel.outcome.connected" });
    if (warning) toast.warning(text);
    else toast.success(text);
  }, [formatMessage, intl, nameOf]);
  const connected = useCallback((outcome: McpGiveOutcome | null) => {
    setOpened(null);
    tell(outcome);
  }, [tell]);
  // An admin who switched the dialog to the shared account lost the race to another admin: said, as App detail says it.
  const sharedTaken = useCallback(() => {
    setOpened(null);
    toast.warning(formatMessage({ id: "mcpModel.connect.sharedTaken" }));
  }, [formatMessage]);
  // A Desktop sign-in that finished after the dialog closed: only that it connected (no outcome comes with it).
  const lateResult = useCallback(() => { toast.success(formatMessage({ id: "mcpModel.outcome.connected" })); }, [formatMessage]);

  const giveAccountId = opened?.kind === "give" ? opened.account.accountId : null;
  const saveGive = useCallback(async (agentIds: string[]) => {
    if (!giveAccountId) return;
    let outcome: McpGiveOutcome;
    try {
      outcome = await putMcpModelAccountAgents(giveAccountId, agentIds);
    } catch (saveError) {
      // The dialog keeps it, in the server's words.
      throw new Error(mcpAppErrorMessage(saveError, formatMessage));
    }
    tell(outcome);
  }, [formatMessage, giveAccountId, tell]);

  const giveInitial = useMemo(() => (opened?.kind === "give"
    ? [...new Set([...opened.account.agents.map((agent) => agent.agentId), opened.agentId])]
    : []), [opened]);
  // The card's Agent first, so it is in view; the rest in the server's order.
  const giveItems = useMemo(() => {
    if (opened?.kind !== "give") return [];
    const ids = opened.view.agents.map((agent) => agent.agentId);
    return mcpModelAgentItems([opened.agentId, ...ids.filter((id) => id !== opened.agentId)], lookup, new Set(giveInitial));
  }, [giveInitial, lookup, opened]);
  const connectInitial = useMemo(() => (opened?.kind === "connect" ? [opened.agentId] : []), [opened]);

  const dialog = opened?.kind === "connect" ? (
    <McpModelConnectDialog
      appId={opened.app.id}
      appName={opened.app.name}
      logoUrl={opened.app.logoUrl}
      view={opened.view}
      headerNames={NO_HEADERS}
      initialKind="personal"
      initialAgentIds={connectInitial}
      onConnected={connected}
      onSharedTaken={sharedTaken}
      onLateResult={lateResult}
      onClose={close}
    />
  ) : opened?.kind === "give" ? (
    <McpModelAgentChoiceDialog
      title={formatMessage({ id: "mcpModel.give.title" })}
      note={helperText(formatMessage({ id: "mcpModel.connect.actsAsYou" }), { why: "consequence", about: "mcp account" })}
      items={giveItems}
      initial={giveInitial}
      onSave={saveGive}
      onClose={close}
      testId="mcp-model-give-dialog"
    />
  ) : null;

  const goneNote = gone ? (
    <MessageActionCardActions data-action-card-stack="actions">
      <MessageActionCardActionsNote role="status" data-mcp-account-connect-gone={gone}>
        {helperText(formatMessage({ id: gone === "app" ? "actionCard.mcpAccountConnect.appGone" : "actionCard.mcpAccountConnect.agentGone" }), { why: "consequence", about: "mcp account request" })}
      </MessageActionCardActionsNote>
    </MessageActionCardActions>
  ) : null;

  return {
    hidden: (!accountModel && !sourceReadOnly) || gone !== null,
    fallsBack: !appId || !agentId,
    goneNote,
    open,
    dialog,
  };
}
