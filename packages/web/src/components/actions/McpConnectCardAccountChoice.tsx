/**
 * The Connect card's account choice (RFC 087 §7.1, D6; design `m-connect`, `a-connect`,
 * `a-connect-shared`, `a-connect-new`), shown while the Server flag `mcp_personal_accounts` is on
 * (the view carries `options`). It is only about the Agent that asked:
 *
 * - The viewer's own accounts come first, and the first one is chosen. Then, for a server manager,
 *   the shared accounts. Then a new sign-in: the viewer's own account (when the App lets members
 *   connect theirs and signs in with OAuth) or, for a manager, a new shared one.
 * - Allow on an existing account gives it to this Agent (PUT `/mcp/connections/:id/agents/:agentId`).
 *   A shared one also turns the App on for the Agent, as today's Grant does (`enabled: true`); a
 *   personal one counts as access by itself (RFC 087 §5). The shared "All agents" account is not
 *   pinned: the Agent follows the default (`connectionId: null`), so it moves with it later.
 * - A new sign-in names this Agent in its intent; the callback gives it the account and closes the
 *   card, so there is no "Ready to grant" step here (a new shared one also turns the App on).
 * - Nothing to choose: "Ask an admin", no buttons (the Agent decides whom to ask, Q22).
 *
 * Reasons and states are words on the row (R34), never a tooltip.
 */
import { Button, RadioGroup, RadioGroupItem } from "@botiverse/raft-ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useIntl } from "react-intl";
import { useAgentStore } from "../../store/agentStore";
import Banner from "../ui/Banner";
import { CONNECTION_STATUS_MESSAGE_ID } from "../agent/mcpConnectionStatusMessages";
import { addMcpConnectionAgent, ensureMcpAppEnabled, followMcpDefaultAccount } from "../settings/mcpApps/mcpAccountsApi";
import { mcpAppErrorMessage } from "../settings/mcpApps/mcpAppApi";
import type { McpAccountKind, McpConnectionAuthorizationView } from "../settings/mcpApps/mcpAppApi";
import { McpOAuthWaitingBanner } from "../settings/mcpApps/McpOAuthWaitingBanner";
import { useMcpOAuthSignIn } from "../settings/mcpApps/useMcpOAuthSignIn";
import type { McpOAuthOutcome } from "../settings/mcpApps/useMcpOAuthSignIn";
import { initialMcpCardChoice, mcpCardAccountChoices, mcpCardChoiceUsable } from "./mcpCardAccountChoices";
import type { McpCardAccountChoice as Choice } from "./mcpCardAccountChoices";

/** "Also used by" names this many Agents, then "and N more". */
const ALSO_USED_BY_NAMES = 3;

export function McpConnectCardAccountChoice({
  view,
  appId,
  agentId,
  agentName,
  actionCardMessageId,
  onGranted,
  onReload,
}: {
  view: McpConnectionAuthorizationView;
  appId: string;
  agentId: string;
  agentName: string;
  actionCardMessageId: string;
  /** The Agent was given an account; the caller marks the card executed. */
  onGranted: () => Promise<void> | void;
  /** Re-read the card's view. */
  onReload: () => Promise<void>;
}) {
  const { formatMessage, formatList } = useIntl();
  const agents = useAgentStore((state) => state.agents);
  const choices = useMemo(() => mcpCardAccountChoices(view), [view]);
  const [picked, setPicked] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const appName = view.app?.name ?? "";
  const unnamed = formatMessage({ id: "settings.mcpApp.connections.unnamed" });
  const selectedKey = picked ?? initialMcpCardChoice(choices, view, agentId);
  const selected = choices.find((choice) => choice.key === selectedKey) ?? null;

  /** The kind of the sign-in in progress, for its outcome. */
  const startedKindRef = useRef<McpAccountKind | null>(null);

  const finishSignIn = useCallback(async (kind: McpAccountKind | null) => {
    try {
      // The callback gave this Agent the account and closed the card. Pinning to a shared account
      // never turns the App on, so a shared one does that too; marking the card is the same close
      // from this tab (a refusal there is shown on the card).
      if (kind === "shared") await ensureMcpAppEnabled(appId, [agentId]);
      await onGranted();
    } catch (err) {
      setError(mcpAppErrorMessage(err, formatMessage));
    } finally {
      void onReload();
    }
  }, [agentId, appId, formatMessage, onGranted, onReload]);

  const handleOAuthOutcome = useCallback((outcome: McpOAuthOutcome) => {
    const kind = startedKindRef.current;
    startedKindRef.current = null;
    if (outcome.kind === "connected") {
      setError("");
      void finishSignIn(kind);
      return;
    }
    setError(formatMessage({
      id: outcome.kind === "expired"
        ? "settings.mcpApp.connections.signInExpired"
        : outcome.kind === "closed" ? "settings.mcpApp.connections.signInWindowClosed" : "agent.mcpApps.drawer.signInFailed",
    }));
  }, [finishSignIn, formatMessage]);
  const handleStartError = useCallback((err: unknown) => {
    startedKindRef.current = null;
    setError(mcpAppErrorMessage(err, formatMessage));
  }, [formatMessage]);
  const { start, cancel, openSignInPage, blocked, waiting, inBrowser, starting } = useMcpOAuthSignIn({
    appId,
    onOutcome: handleOAuthOutcome,
    onStartError: handleStartError,
    onLateResult: () => { void onReload(); },
  });
  const signingIn = waiting || starting;
  // Leaving the card (scroll-away unmount, channel switch) ends a sign-in in progress.
  useEffect(() => cancel, [cancel]);

  const handlePick = useCallback((next: unknown) => { setPicked(next as string); setError(""); }, []);

  const handleAllow = useCallback(async () => {
    if (!selected || !mcpCardChoiceUsable(selected)) return;
    setError("");
    if (selected.type === "new") {
      startedKindRef.current = selected.kind;
      void start({
        kind: selected.kind,
        name: appName || unnamed,
        makeDefault: false,
        intent: { agentIds: [agentId], actionCardMessageId },
      });
      return;
    }
    setBusy(true);
    try {
      if (selected.kind === "shared" && selected.allAgents) {
        // The default ("All agents") account: the Agent follows the default, so it moves with it later
        // (a pin there would freeze it on today's default); this also turns the App on.
        await followMcpDefaultAccount(appId, agentId);
      } else {
        await addMcpConnectionAgent(selected.option.connectionId, agentId);
        if (selected.kind === "shared") await ensureMcpAppEnabled(appId, [agentId]);
      }
      await onGranted();
    } catch (err) {
      setError(mcpAppErrorMessage(err, formatMessage));
    } finally {
      setBusy(false);
    }
  }, [actionCardMessageId, agentId, appId, appName, formatMessage, onGranted, selected, start, unnamed]);
  const handleAllowClick = useCallback(() => { void handleAllow(); }, [handleAllow]);

  const agentDisplayName = useCallback((id: string) => {
    const agent = agents.find((candidate) => candidate.id === id);
    return agent ? agent.displayName || agent.name : null;
  }, [agents]);

  if (choices.length === 0) {
    // A manager of an API-key App adds a shared key in the App's settings; anyone else asks an admin.
    const headersElsewhere = view.viewerRole === "server_manager" && view.app?.authKind === "headers";
    return (
      <div className="mt-2 text-caption text-foreground-muted" data-testid="mcp-card-ask-admin">
        {headersElsewhere
          ? formatMessage({ id: "agent.mcpApps.drawer.newHeadersElsewhere" })
          : formatMessage({ id: "actionCard.mcp.accounts.askAdmin" }, { agent: agentName })}
      </div>
    );
  }

  // The account the Agent uses now, when it isn't one of the choices (someone else's own account).
  const account = view.account ?? null;
  const accountListed = account?.connectionId !== undefined && choices.some((choice) => choice.key === account.connectionId);
  const currentAccountName = account && !accountListed
    ? account.label?.trim()
      || (account.kind === "personal" && account.ownerDisplayName
        ? formatMessage({ id: "actionCard.mcp.accounts.currentPersonal" }, { owner: account.ownerDisplayName })
        : formatMessage({ id: account.kind === "personal" ? "actionCard.mcp.accounts.currentOtherMember" : "actionCard.mcp.accounts.currentShared" }))
    : null;

  const choiceText = (choice: Choice): { title: string; detail: string } => {
    if (choice.type === "new") {
      const anotherPersonal = view.options?.personal.connections.length ? "actionCard.mcp.accounts.newPersonalAnother" : "actionCard.mcp.accounts.newPersonal";
      return {
        title: choice.kind === "personal"
          ? formatMessage({ id: anotherPersonal }, { app: appName })
          : formatMessage({ id: "actionCard.mcp.accounts.newShared" }),
        detail: formatMessage({ id: "actionCard.mcp.accounts.opensSignIn" }, { app: appName }),
      };
    }
    const { option } = choice;
    const parts = [
      formatMessage({ id: choice.kind === "personal" ? "actionCard.mcp.accounts.yourAccount" : choice.allAgents ? "actionCard.mcp.accounts.sharedAllAgents" : "actionCard.mcp.accounts.sharedAccount" }),
    ];
    if (option.status !== "ready") parts.push(formatMessage({ id: CONNECTION_STATUS_MESSAGE_ID[option.status] }));
    if (option.agentIds.includes(agentId) || account?.connectionId === option.connectionId) {
      parts.push(formatMessage({ id: "actionCard.mcp.accounts.agentUsesIt" }, { agent: agentName }));
    }
    const others = option.agentIds.filter((id) => id !== agentId).map(agentDisplayName).filter((name): name is string => !!name);
    if (others.length > ALSO_USED_BY_NAMES) {
      parts.push(formatMessage(
        { id: "actionCard.mcp.accounts.alsoUsedByMore" },
        { names: formatList(others.slice(0, ALSO_USED_BY_NAMES), { type: "conjunction", style: "narrow" }), count: others.length - ALSO_USED_BY_NAMES },
      ));
    } else if (others.length > 0) {
      parts.push(formatMessage({ id: "actionCard.mcp.accounts.alsoUsedBy" }, { names: formatList(others, { type: "conjunction" }) }));
    }
    return { title: option.label?.trim() || option.name?.trim() || unnamed, detail: parts.join(" · ") };
  };

  const allowLabel = selected?.type === "new"
    ? formatMessage({ id: "actionCard.mcp.accounts.signIn" }, { app: appName })
    : formatMessage({ id: busy ? "actionCard.mcp.accounts.allowing" : "actionCard.mcp.accounts.allow" });
  const headingId = `mcp-card-accounts-${actionCardMessageId}`;

  return (
    <div className="mt-2 stack-y-2" data-testid="mcp-connect-card-accounts">
      {error ? <Banner intent="warning" density="sm" className="font-bold" data-testid="mcp-card-error">{error}</Banner> : null}
      <div id={headingId} className="text-subhead font-bold text-foreground">
        {formatMessage({ id: "actionCard.mcp.accounts.heading" }, { agent: agentName })}
      </div>
      {currentAccountName ? (
        <div className="text-caption text-foreground-muted" data-testid="mcp-card-current-account">
          {formatMessage({ id: "actionCard.mcp.accounts.current" }, { agent: agentName, account: currentAccountName })}
        </div>
      ) : null}
      <RadioGroup
        value={selectedKey ?? ""}
        onValueChange={handlePick}
        disabled={signingIn || busy}
        aria-labelledby={headingId}
        className="gap-2"
        data-testid="mcp-card-account-choices"
      >
        {choices.map((choice) => {
          const { title, detail } = choiceText(choice);
          const disabled = !mcpCardChoiceUsable(choice);
          return (
            <label key={choice.key} className={`flex items-start gap-2 ${disabled ? "opacity-60" : ""}`}>
              <RadioGroupItem
                value={choice.key}
                disabled={disabled}
                aria-label={title}
                className="mt-0.5 shrink-0"
                data-testid={`mcp-card-account-${choice.key}`}
              />
              <span className="min-w-0">
                <span className="block break-words text-subhead font-bold text-foreground">{title}</span>
                <span className="mt-0.5 block text-caption text-foreground-muted">{detail}</span>
              </span>
            </label>
          );
        })}
      </RadioGroup>

      {waiting ? (
        <McpOAuthWaitingBanner blocked={blocked} inBrowser={inBrowser} onOpenSignInPage={openSignInPage} onCancel={cancel} data-testid="mcp-card-oauth-waiting" />
      ) : null}

      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" size="md" variant="outline" onClick={handleAllowClick} disabled={!selected || !mcpCardChoiceUsable(selected) || busy || signingIn} data-testid="mcp-card-allow">
          {allowLabel}
        </Button>
      </div>
    </div>
  );
}
