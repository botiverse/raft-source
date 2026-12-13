/**
 * The agent profile's Change account dialog while the Server flag `mcp_personal_accounts` is on (the
 * `connection-authorization` view carries `options`; RFC 087 §6, §7.1; design D2 `agent-change`,
 * `agent-change-linear`): which account this Agent uses for the App, and the accounts the viewer may
 * give it. The choices and what saving writes are `mcpAgentAccountChoices.ts`; this renders them in
 * McpAgentConnectionDrawer's frame (its body and footer: a centred dialog, v33 D2 agent-change).
 *
 * - "Uses now": the account admission picks (`account`): "Team account · …", "Your account · …",
 *   "Bob's account · …", or none.
 * - Admins choose a shared account (the default is followed, any other pinned). Anyone else sees one
 *   "Team account" row and never a pin: the server refuses theirs (`managed_mcp_pin_forbidden`).
 * - The viewer's own accounts, and a new sign-in (`kind`, `intent.agentIds: [agentId]`; the callback
 *   gives the account to this Agent).
 * - Someone else's own account in use is a row that can't be picked; a personal account can only be
 *   given by the person who signed in to it.
 *
 * Reasons are words on the row (R34), never a tooltip.
 */
import { Button, DialogBody, DialogFooter, RadioGroup, RadioGroupItem } from "@botiverse/raft-ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useIntl } from "react-intl";
import api from "../../api/client";
import { useAuthStore } from "../../store/authStore";
import Banner from "../ui/Banner";
import { DialogActions, DialogCommit } from "../ui/NarrowDialog";
import { addMcpConnectionAgent, removeMcpConnectionAgent } from "../settings/mcpApps/mcpAccountsApi";
import { mcpAccountOwnerName, mcpAgentAccountLine, mcpAgentAccountOwnerName, mcpAgentAccountWho } from "../settings/mcpApps/mcpAccountView";
import { mcpAppErrorMessage } from "../settings/mcpApps/mcpAppApi";
import type { McpAccountKind, McpConnectionAuthorizationView } from "../settings/mcpApps/mcpAppApi";
import { McpOAuthWaitingBanner } from "../settings/mcpApps/McpOAuthWaitingBanner";
import { useMcpOAuthSignIn } from "../settings/mcpApps/useMcpOAuthSignIn";
import type { McpOAuthOutcome } from "../settings/mcpApps/useMcpOAuthSignIn";
import { CONNECTION_STATUS_MESSAGE_ID } from "./mcpConnectionStatusMessages";
import { mcpAgentAccountAfterSignIn, mcpAgentAccountBlock, mcpAgentAccountModel, mcpAgentAccountSteps } from "./mcpAgentAccountChoices";
import type { McpAgentAccountBlock, McpAgentAccountChoice, McpAgentAccountStep } from "./mcpAgentAccountChoices";

export function McpAgentAccountPanel({
  view,
  appId,
  appName,
  agentId,
  agentName,
  isOff,
  onClose,
  onSaved,
  onReload,
}: {
  view: McpConnectionAuthorizationView;
  appId: string;
  appName: string;
  agentId: string;
  agentName: string;
  /** The Agent has the App off: whatever is saved also turns it on. */
  isOff: boolean;
  onClose: () => void;
  onSaved: () => void;
  /** Re-read the view (after a sign-in that connected but whose follow-up failed). */
  onReload: () => Promise<void>;
}) {
  const { formatMessage } = useIntl();
  const viewerUserId = useAuthStore((state) => state.user?.id ?? null);
  const model = useMemo(() => mcpAgentAccountModel(view, { agentId, viewerUserId, isOff }), [agentId, isOff, view, viewerUserId]);
  const [picked, setPicked] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const selectedKey = picked ?? model.initial;
  const selected = model.choices.find((choice) => choice.key === selectedKey) ?? null;
  const account = view.account ?? null;
  const unnamed = formatMessage({ id: "settings.mcpApp.connections.unnamed" });

  const runSteps = useCallback(async (steps: McpAgentAccountStep[]) => {
    for (const step of steps) {
      if (step.type === "assignment") await api.put(`/mcp/agents/${agentId}/assignments/${appId}`, step.body);
      else if (step.type === "give") await addMcpConnectionAgent(step.connectionId, agentId);
      else {
        // An account deleted since the drawer opened has no agents left to take back: done.
        // refusal-ok: a 404 is that account (or its agent) gone: nothing to take back.
        await removeMcpConnectionAgent(step.connectionId, agentId).catch((err: unknown) => {
          if ((err as { response?: { status?: number } } | null)?.response?.status !== 404) throw err;
        });
      }
    }
  }, [agentId, appId]);

  /** The kind of the sign-in in progress, for its outcome. */
  const startedKindRef = useRef<McpAccountKind | null>(null);
  const handleOAuthOutcome = useCallback(async (outcome: McpOAuthOutcome) => {
    const kind = startedKindRef.current;
    startedKindRef.current = null;
    if (outcome.kind !== "connected" || !kind) {
      setError(formatMessage({
        id: outcome.kind === "expired"
          ? "settings.mcpApp.connections.signInExpired"
          : outcome.kind === "closed" ? "settings.mcpApp.connections.signInWindowClosed" : "agent.mcpApps.drawer.signInFailed",
      }));
      return;
    }
    // The callback gave this Agent the new account (`intent.agentIds`); what is left is turning the
    // App on while it is off, and for a new shared one taking back the viewer's own account, which
    // would otherwise still come first.
    setSaving(true);
    try {
      await runSteps(mcpAgentAccountAfterSignIn(kind, model, { agentId, isOff }));
      onSaved();
    } catch (err) {
      // The account exists now and the Agent has it: show what is true, and never offer the same
      // sign-in again (pressing it would make a second account).
      setPicked(null);
      await onReload().catch(() => {});
      setError(mcpAppErrorMessage(err, formatMessage));
    } finally {
      setSaving(false);
    }
  }, [agentId, formatMessage, isOff, model, onReload, onSaved, runSteps]);
  const handleStartError = useCallback((err: unknown) => {
    startedKindRef.current = null;
    setError(mcpAppErrorMessage(err, formatMessage));
  }, [formatMessage]);
  const { start, cancel, openSignInPage, blocked, waiting, inBrowser, starting } = useMcpOAuthSignIn({
    appId,
    onOutcome: (outcome) => { void handleOAuthOutcome(outcome); },
    onStartError: handleStartError,
  });
  // Closing the drawer unmounts this panel: a sign-in still in its popup ends with it, so a later
  // "connected" can't change this Agent behind the person's back.
  useEffect(() => cancel, [cancel]);

  const blockOf = useCallback((choice: McpAgentAccountChoice) => mcpAgentAccountBlock(choice, model, view, isOff), [isOff, model, view]);
  const steps = useMemo(
    () => (selected && selected.type !== "new" ? mcpAgentAccountSteps(selected, model, { agentId, isOff }) : []),
    [agentId, isOff, model, selected],
  );
  const canSave = selected !== null && selected.key !== model.initial && blockOf(selected) === null
    && (selected.type === "new" || steps.length > 0);
  const busy = saving || starting || waiting;

  const save = useCallback(async () => {
    if (!selected || !canSave) return;
    setError("");
    if (selected.type === "new") {
      startedKindRef.current = selected.kind;
      await start({ kind: selected.kind, name: appName || unnamed, makeDefault: false, intent: { agentIds: [agentId] } });
      return;
    }
    setSaving(true);
    try {
      await runSteps(steps);
      onSaved();
    } catch (err) {
      setError(mcpAppErrorMessage(err, formatMessage));
    } finally {
      setSaving(false);
    }
  }, [agentId, appName, canSave, formatMessage, onSaved, runSteps, selected, start, steps, unnamed]);
  const handleSave = useCallback(() => { void save(); }, [save]);
  const handlePick = useCallback((next: unknown) => { setPicked(next as string); setError(""); }, []);

  const ownerName = account?.kind === "personal" ? mcpAgentAccountOwnerName(account, formatMessage) : "";
  const ownerNamed = account?.kind === "personal" && Boolean(account.ownerDisplayName?.trim());
  const usesIt = formatMessage({ id: "actionCard.mcp.accounts.agentUsesIt" }, { agent: agentName });
  const BLOCK_TEXT: Record<McpAgentAccountBlock, string> = {
    notReady: "",
    ownerFirst: ownerNamed
      ? formatMessage({ id: "agent.mcpApps.accounts.ownerFirst" }, { owner: ownerName, agent: agentName })
      : formatMessage({ id: "agent.mcpApps.accounts.ownerFirstUnnamed" }, { agent: agentName }),
    noShared: formatMessage({ id: "agent.mcpApps.accounts.noShared" }),
    cannotEnable: "",
    sharedBroken: formatMessage({ id: "agent.mcpApps.accounts.sharedBroken" }, { agent: agentName }),
    noChange: formatMessage({ id: "agent.mcpApps.accounts.adminsPin" }, { agent: agentName }),
  };

  const choiceText = (choice: McpAgentAccountChoice): { title: string; detail: string } => {
    const parts: string[] = [];
    const add = (part: string | null | undefined) => { if (part) parts.push(part); };
    switch (choice.type) {
      case "default":
      case "pin": {
        add(choice.option.label?.trim() || choice.option.name?.trim() || unnamed);
        // Who signed it in, as Settings › App authorizations says it ("Former member" once they left).
        if (choice.option.signedInBy) add(formatMessage({ id: "settings.authorizedAccounts.signedInBy" }, { name: mcpAccountOwnerName({ owner: choice.option.signedInBy }, formatMessage) }));
        if (choice.type === "default") add(formatMessage({ id: "agent.mcpApps.accounts.defaultForAll" }));
        if (choice.option.status !== "ready") add(formatMessage({ id: CONNECTION_STATUS_MESSAGE_ID[choice.option.status] }));
        if (!isOff && account?.kind === "shared" && account.connectionId === choice.option.connectionId) add(usesIt);
        return { title: formatMessage({ id: "settings.mcpApp.accounts.sharedAccount" }), detail: parts.join(" · ") };
      }
      case "shared": {
        const defaultCandidate = view.candidates.find((candidate) => candidate.isServerDefault);
        if (view.binding.present) add(formatMessage({ id: "agent.mcpApps.accounts.chosenByAdmin" }));
        else if (defaultCandidate) {
          add(defaultCandidate.name?.trim() || unnamed);
          add(formatMessage({ id: "agent.mcpApps.accounts.defaultForAll" }));
          if (defaultCandidate.status !== "ready") add(formatMessage({ id: CONNECTION_STATUS_MESSAGE_ID[defaultCandidate.status] }));
        }
        if (!isOff && account?.kind === "shared") add(usesIt);
        return { title: formatMessage({ id: "settings.mcpApp.accounts.sharedAccount" }), detail: parts.join(" · ") };
      }
      case "current": {
        add(account?.label?.trim() || account?.name?.trim());
        add(formatMessage({ id: "agent.mcpApps.accounts.gaveIt" }, { owner: ownerName, agent: agentName }));
        return { title: account ? mcpAgentAccountWho(account, viewerUserId, formatMessage) : "", detail: parts.join(" · ") };
      }
      case "personal": {
        add(choice.option.label?.trim() || choice.option.name?.trim() || unnamed);
        if (choice.option.status !== "ready") add(formatMessage({ id: CONNECTION_STATUS_MESSAGE_ID[choice.option.status] }));
        // What admission picks, not the grant: a grant whose sign-in ran out isn't used.
        if (!isOff && account?.kind === "personal" && account.connectionId === choice.option.connectionId) add(usesIt);
        return { title: formatMessage({ id: "settings.mcpApp.accounts.yourAccount" }), detail: parts.join(" · ") };
      }
      case "new": {
        const anotherPersonal = (view.options?.personal.connections.length ?? 0) > 0;
        return {
          title: choice.kind === "personal"
            ? formatMessage({ id: anotherPersonal ? "actionCard.mcp.accounts.newPersonalAnother" : "actionCard.mcp.accounts.newPersonal" }, { app: appName })
            : formatMessage({ id: "actionCard.mcp.accounts.newShared" }),
          detail: formatMessage({ id: "actionCard.mcp.accounts.opensSignIn" }, { app: appName }),
        };
      }
    }
  };

  const currentLine = isOff
    ? formatMessage({ id: "agent.mcpApps.accounts.off" }, { app: appName, agent: agentName })
    : formatMessage({ id: "agent.mcpApps.accounts.usesNow" }, { account: mcpAgentAccountLine(account, viewerUserId, formatMessage) });
  const noPersonal = !model.otherPersonalCurrent && model.ownCurrent === null
    && (view.options?.personal.connections.length ?? 0) === 0 && !view.options?.personal.canConnectPersonal;

  return (
    <>
      <DialogBody className="stack-y-4 md:pointer-fine:stack-y-3">
        {error ? <Banner intent="warning" density="sm" className="font-bold" data-testid="mcp-agent-connection-error">{error}</Banner> : null}
        {/* Off for a viewer who can't turn it on: the warning below says so instead of "saving turns it on". */}
        {isOff && !model.canEnable ? null : <p className="text-subhead text-foreground" data-testid="mcp-agent-account-current">{currentLine}</p>}
        {isOff && !model.canEnable ? (
          <Banner intent="warning" density="sm" data-testid="mcp-agent-account-cannot-enable">
            {formatMessage({ id: "agent.mcpApps.accounts.cannotEnable" }, { app: appName, agent: agentName })}
          </Banner>
        ) : null}
        <RadioGroup
          value={selectedKey ?? ""}
          onValueChange={handlePick}
          // Locked while a sign-in is pending: what happens on success was decided when it started.
          disabled={busy}
          aria-label={formatMessage({ id: "agent.mcpApps.accounts.title" }, { app: appName, agent: agentName })}
          className="gap-3"
          data-testid="mcp-agent-account-choices"
        >
          {model.choices.map((choice) => {
            const { title, detail } = choiceText(choice);
            const block = blockOf(choice);
            const disabled = choice.type === "current" || block !== null;
            const reason = block ? BLOCK_TEXT[block] : "";
            return (
              <label key={choice.key} className={`flex items-start gap-3 ${disabled ? "opacity-60" : ""}`}>
                <RadioGroupItem
                  value={choice.key}
                  disabled={disabled}
                  className="mt-0.5 shrink-0"
                  data-testid={`mcp-agent-account-${choice.key}`}
                />
                <span className="min-w-0">
                  <span className="block break-words text-subhead font-bold text-foreground">{title}</span>
                  {detail ? <span className="mt-0.5 block break-words text-caption text-foreground-muted">{detail}</span> : null}
                  {reason ? <span className="mt-0.5 block text-caption text-foreground-muted" data-testid={`mcp-agent-account-reason-${choice.key}`}>{reason}</span> : null}
                </span>
              </label>
            );
          })}
        </RadioGroup>
        {model.otherPersonalCurrent ? (
          <p className="text-caption text-foreground-muted" data-testid="mcp-agent-account-owner-only">{formatMessage({ id: "agent.mcpApps.accounts.ownerOnly" })}</p>
        ) : null}
        {noPersonal ? (
          <p className="text-caption text-foreground-muted" data-testid="mcp-agent-account-no-personal">
            {/* How to get one only where one can exist: personal accounts sign in with OAuth only (`managed_mcp_personal_oauth_only`). */}
            {formatMessage({ id: view.app?.authKind === "oauth" ? "agent.mcpApps.accounts.noPersonalOauth" : "agent.mcpApps.accounts.noPersonal" }, { app: appName, agent: agentName })}
          </p>
        ) : null}
        {!model.canPin ? (
          <p className="text-caption text-foreground-muted" data-testid="mcp-agent-account-admins-pin">
            {formatMessage({ id: "agent.mcpApps.accounts.adminsPin" }, { agent: agentName })}
          </p>
        ) : view.app?.authKind === "headers" ? (
          <p className="text-caption text-foreground-muted">{formatMessage({ id: "agent.mcpApps.drawer.newHeadersElsewhere" })}</p>
        ) : null}
        {waiting ? (
          <McpOAuthWaitingBanner blocked={blocked} inBrowser={inBrowser} onOpenSignInPage={openSignInPage} onCancel={cancel} data-testid="mcp-agent-oauth-waiting" />
        ) : null}
      </DialogBody>
      <DialogActions as={DialogFooter}>
        <Button variant="ghost" size="lg" onClick={onClose} data-testid="mcp-agent-connection-cancel">{formatMessage({ id: "common.confirm.cancel" })}</Button>
        <DialogCommit>
          {(inHead) => (
            <Button variant="primary" size={inHead ? "md" : "lg"} onClick={handleSave} disabled={!canSave || busy} data-testid="mcp-agent-connection-save">
              {selected?.type === "new"
                ? formatMessage({ id: "actionCard.mcp.accounts.signIn" }, { app: appName })
                : formatMessage({ id: saving ? "agent.mcpApps.drawer.saving" : "agent.mcpApps.drawer.save" })}
            </Button>
          )}
        </DialogCommit>
      </DialogActions>
    </>
  );
}
