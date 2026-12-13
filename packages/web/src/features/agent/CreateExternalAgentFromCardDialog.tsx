// The external agent dialog opened from an agent's `agent:create_external` card (#raft-architecture:#63; proposal
// v3 §1, §2, §4; Tenny's rulings 228139be). Prefilled from the card: its name, description, who runs it and the
// channels it joins. The person may edit the name and description, drop channels and switch "run by the agent that
// proposed it" to "I'll sign it in myself", never the other way (externalAgentConfirmBody). What they confirm is
// said in so many words (ruling 1): the proposer will run and control it and get its login; unless the proposer is
// known to be external, that the login is saved on the Computer it runs on (ruling 3); that it takes a seat. A channel this
// person can't add members to is unticked and says why (the server leaves such a channel out too).
//
// Create sends the card's own confirm (POST /actions/:messageId/create-external-agent, with "Verify it's you"
// first when the server asks): the agent, its channels and, run by the proposer, a login the proposer claims
// itself. No key is made or shown here. Then: run by the proposer, that it waits for the proposer to claim its
// login; run by a person, the browser sign-in steps. Never "connected": the agent's page says that.
import { useCallback, useEffect, useId, useMemo, useState } from "react";
import type { ChangeEvent, FormEvent } from "react";
import { useIntl } from "react-intl";
import { useShallow } from "zustand/react/shallow";
import { Button, Checkbox, Input, RadioGroup, RadioGroupItem, Text, Textarea, helperText } from "@botiverse/raft-ui";
import { PROFILE_DESCRIPTION_MAX_LENGTH, validateAgentNameReason } from "@botiverse/raft-shared";
import type { ActionCardMetadata, AgentCreateExternalAction, AgentCreateExternalRunBy } from "@botiverse/raft-shared";
import api from "../../api/client";
import { isSecondFactorStepUpCancelled, withSecondFactorStepUp } from "../../components/settings/secondFactorStepUp";
import { actionCardErrorText } from "../../components/actions/actionCardCommon";
import type { ActionCardMutationResponse } from "../../components/actions/actionCardCommon";
import { readActionCardEndedRefusal } from "../../components/actions/actionCardEndedRefusal";
import { useChannelDisplayName } from "../../components/agent/channelDisplayName";
import DialogCard from "../../components/ui/DialogCard";
import FormField from "../../components/ui/FormField";
import { DialogCardFooter, DialogCommit } from "../../components/ui/NarrowDialog";
import { useAppNavigate } from "../../hooks/useAppNavigate";
import { formatNameValidationError } from "../../i18n/nameValidation";
import { useAgentStore } from "../../store/agentStore";
import { useChannelAuthorityStore } from "../../store/channelAuthorityStore";
import { useChannelStore } from "../../store/channelStore";
import { findStoredChannel } from "../../store/storedChannel";
import { getServerUrl } from "../../utils/server";
import { CopyField } from "./ExternalSetupCopy";
import { externalAgentCardDefaults, externalAgentConfirmBody, externalAgentConfirmRefusalText, proposerKnownExternal } from "./externalAgentCard";
import { externalProfileSlug } from "./externalAgentSetup";

// A served card leaves confirmationVersion out until a re-confirmation bumps it; the server stores the first
// version as 1 (action_cards.confirmation_version default), so an absent version is 1, never 0.
const INITIAL_CONFIRMATION_VERSION = 1;

/** A card channel as this person may use it: still loading, one they may add members to, or one they may not (why). */
type ChannelRow =
  | { id: string; name: string | null; state: "loading" }
  | { id: string; name: string; state: "addable" }
  | { id: string; name: string | null; state: "unavailable"; reason: "notAllowed" | "notVisible" };

interface Props {
  messageId: string;
  metadata: ActionCardMetadata;
  action: AgentCreateExternalAction;
  onClose: () => void;
  /** The confirm answered: the card as the server now has it (executed). */
  onConfirmed: (out: ActionCardMutationResponse) => void;
  onSubmitStart?: () => void;
  onSubmitError?: (err: unknown) => void;
}

type Made = { id: string; name: string; runBy: AgentCreateExternalRunBy; channelIds: string[]; loginClaimExpiresAt: string | null };

export function CreateExternalAgentFromCardDialog({ messageId, metadata, action, onClose, onConfirmed, onSubmitStart, onSubmitError }: Props) {
  const { formatMessage } = useIntl();
  const nav = useAppNavigate();
  const card = useMemo(() => externalAgentCardDefaults(action), [action]);
  const nameId = useId();
  const [name, setName] = useState(card.name);
  const [description, setDescription] = useState(card.description);
  const [runBy, setRunBy] = useState<AgentCreateExternalRunBy>(card.runBy);
  // Unticked by the person; a channel they can't add to is never ticked whatever this says.
  const [dropped, setDropped] = useState<ReadonlySet<string>>(() => new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [made, setMade] = useState<Made | null>(null);

  const proposerId = metadata.requesterAgentId ?? null;
  const proposer = useAgentStore((state) => (proposerId ? state.agents.find((agent) => agent.id === proposerId) ?? null : null));
  const proposerName = proposer ? `@${proposer.name}` : formatMessage({ id: "agent.externalCard.proposerFallback" });

  // Each card channel read once (its row and this person's authority there); one that can't be read is not theirs to add to.
  const [unreadable, setUnreadable] = useState<ReadonlySet<string>>(() => new Set());
  const [settled, setSettled] = useState<ReadonlySet<string>>(() => new Set());
  useEffect(() => {
    let active = true;
    for (const id of card.channelIds) {
      void useChannelStore.getState().ensureChannel(id, { refresh: true, reason: "ensure" })
        .then((channel) => channel, () => null)
        .then((channel) => {
          if (!active) return;
          setSettled((prev) => new Set(prev).add(id));
          if (!channel) setUnreadable((prev) => new Set(prev).add(id));
        });
    }
    return () => { active = false; };
  }, [card.channelIds]);
  const channelRows = useChannelRows(card.channelIds, settled, unreadable);
  const kept = useMemo(() => new Set(channelRows.filter((row) => row.state === "addable" && !dropped.has(row.id)).map((row) => row.id)), [channelRows, dropped]);

  const toggleChannel = useCallback((id: string, checked: boolean) => {
    setDropped((prev) => {
      const next = new Set(prev);
      if (checked) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const handleSubmit = useCallback(async (event: FormEvent) => {
    event.preventDefault();
    if (!name.trim() || busy) return;
    // The name's own rules, said here in the person's language before the server's 422 INVALID_NAME would.
    const nameProblem = formatNameValidationError(validateAgentNameReason(name.trim().replace(/^@/, "")), "agent.createExternal.name", formatMessage);
    if (nameProblem) {
      setError(nameProblem);
      return;
    }
    setBusy(true);
    setError(null);
    const body = externalAgentConfirmBody(action, { name, description, runBy, channelIds: kept }, metadata.confirmationVersion ?? INITIAL_CONFIRMATION_VERSION);
    onSubmitStart?.();
    try {
      const { data } = await withSecondFactorStepUp(
        () => api.post<ActionCardMutationResponse & { agentId?: string }>(`/actions/${encodeURIComponent(messageId)}/create-external-agent`, body),
        "actionCard",
      );
      onConfirmed({ messageId: data.messageId, metadata: data.metadata });
      const result = data.metadata?.result;
      const external = result?.kind === "external-agent" ? result : null;
      setMade({
        id: external?.id ?? data.agentId ?? "",
        name: external?.name ?? body.name,
        runBy: external?.runBy ?? body.runBy,
        channelIds: external?.channelIds ?? [],
        loginClaimExpiresAt: external?.loginClaimExpiresAt ?? null,
      });
    } catch (err) {
      if (isSecondFactorStepUpCancelled(err)) return;
      onSubmitError?.(err);
      // Withdrawn, closed or done by someone else meanwhile: the card says so, and this dialog has nothing left to do.
      const ended = readActionCardEndedRefusal(err);
      if (ended) {
        onConfirmed({ messageId, metadata: ended });
        onClose();
        return;
      }
      const known = externalAgentConfirmRefusalText(err);
      setError(known ? formatMessage({ id: known }, { agent: proposerName }) : actionCardErrorText(err, formatMessage({ id: "agent.createExternal.createFailed" })));
    } finally {
      setBusy(false);
    }
  }, [action, busy, description, formatMessage, kept, messageId, metadata.confirmationVersion, name, onClose, onConfirmed, onSubmitError, onSubmitStart, proposerName, runBy]);
  const submit = useCallback((event: FormEvent) => void handleSubmit(event), [handleSubmit]);
  const cancel = useCallback(() => { if (!busy) onClose(); }, [busy, onClose]);
  const handleName = useCallback((event: ChangeEvent<HTMLInputElement>) => setName(event.target.value), []);
  const handleDescription = useCallback((event: ChangeEvent<HTMLTextAreaElement>) => setDescription(event.target.value), []);
  const handleRunBy = useCallback((value: unknown) => {
    // Only ever towards the person signing it in: the card's own `human` offers no choice at all.
    if (value === "human" || (value === "proposer" && card.runBy === "proposer")) setRunBy(value);
  }, [card.runBy]);
  const finish = useCallback(() => {
    if (made?.id) {
      try {
        nav.toAgent(made.id);
      } catch {
        // stay where the person is
      }
    }
    onClose();
  }, [made, nav, onClose]);

  if (made) {
    return (
      <DialogCard title={formatMessage({ id: "agent.externalCard.createdTitle" }, { name: `@${made.name}` })} onClose={finish} narrow="sheet" maxWidthClass="max-w-2xl" testId="external-agent-card-created">
        <div className="stack-y-4">
          <JoinedLine channelIds={made.channelIds} />
          {made.runBy === "proposer" ? (
            <ClaimWait agent={proposerName} expiresAt={made.loginClaimExpiresAt} />
          ) : (
            <BrowserSignInSteps agent={made} />
          )}
          <DialogCardFooter>
            <DialogCommit>
              {(inHead) => (
                <Button size={inHead ? "md" : "lg"} variant="primary" type="button" onClick={finish} data-testid="external-agent-card-done">
                  {formatMessage({ id: "agent.createExternal.done" })}
                </Button>
              )}
            </DialogCommit>
          </DialogCardFooter>
        </div>
      </DialogCard>
    );
  }

  return (
    <DialogCard title={formatMessage({ id: "agent.externalCard.title" })} onClose={cancel} narrow="sheet" testId="external-agent-card-dialog">
      <form onSubmit={submit} className="stack-y-4 md:pointer-fine:stack-y-3">
        {error ? <p className="text-callout text-danger-strong" role="alert" data-testid="external-agent-card-error">{error}</p> : null}
        <FormField label={formatMessage({ id: "agent.createExternal.name" })} htmlFor={nameId}>
          <Input id={nameId} value={name} onChange={handleName} autoFocus data-testid="external-agent-card-name" />
        </FormField>
        <FormField label={formatMessage({ id: "agent.createExternal.description" })} optional>
          <Textarea value={description} onChange={handleDescription} maxLength={PROFILE_DESCRIPTION_MAX_LENGTH} placeholder={formatMessage({ id: "agent.createExternal.descriptionPlaceholder" })} data-testid="external-agent-card-description" />
        </FormField>
        <FormField
          label={formatMessage({ id: "agent.externalCard.runBy" })}
          // The login lands on the proposer's Computer, whose owner can read it (ruling 3): said unless the proposer is
          // known to be external, so a proposer the web can't find still gets the line (Tenny cd557273).
          hint={runBy === "proposer" && !proposerKnownExternal(proposer)
            ? helperText(formatMessage({ id: "agent.externalCard.consentHosted" }, { agent: proposerName }), { why: "audience", about: "agent login" })
            : undefined}
        >
          <div className="stack-y-2">
            {card.runBy === "proposer" ? (
              <RadioGroup value={runBy} onValueChange={handleRunBy} aria-label={formatMessage({ id: "agent.externalCard.runBy" })} disabled={busy} className="gap-1">
                <label className="flex min-h-8 items-center gap-3 py-1 text-callout text-foreground">
                  <RadioGroupItem value="proposer" className="shrink-0" data-testid="external-agent-card-run-by-proposer" />
                  <span className="min-w-0">{formatMessage({ id: "agent.externalCard.runByProposerOption" }, { agent: proposerName })}</span>
                </label>
                <label className="flex min-h-8 items-center gap-3 py-1 text-callout text-foreground">
                  <RadioGroupItem value="human" className="shrink-0" data-testid="external-agent-card-run-by-human" />
                  <span className="min-w-0">{formatMessage({ id: "agent.externalCard.runByHumanOption" })}</span>
                </label>
              </RadioGroup>
            ) : null}
            {/* What the person confirms, in so many words (ruling 1): not helper text, the consent itself. */}
            <p className="text-callout font-semibold text-foreground" data-testid="external-agent-card-consent">
              {runBy === "proposer"
                ? formatMessage({ id: "agent.externalCard.consentProposer" }, { agent: proposerName })
                : formatMessage({ id: "agent.externalCard.consentHuman" })}
            </p>
          </div>
        </FormField>
        {channelRows.length > 0 ? (
          <FormField label={formatMessage({ id: "agent.externalCard.channels" })}>
            <ul className="stack-y-1" data-testid="external-agent-card-channels">
              {channelRows.map((row) => (
                <ChannelChoice key={row.id} row={row} checked={kept.has(row.id)} disabled={busy} onToggle={toggleChannel} />
              ))}
            </ul>
          </FormField>
        ) : null}
        <Text.Sans size="small" variant="muted" render={<p />} data-testid="external-agent-card-seat">
          {helperText(formatMessage({ id: "agent.externalCard.seat" }), { why: "consequence", about: "seat" })}
        </Text.Sans>
        <DialogCardFooter>
          <Button size="lg" variant="ghost" type="button" onClick={cancel} disabled={busy} data-testid="external-agent-card-cancel">{formatMessage({ id: "common.confirm.cancel" })}</Button>
          <DialogCommit>
            {(inHead) => (
              <Button size={inHead ? "md" : "lg"} variant="primary" type="submit" disabled={!name.trim()} loading={busy} data-testid="external-agent-card-create">
                {formatMessage({ id: "agent.externalCard.create" })}
              </Button>
            )}
          </DialogCommit>
        </DialogCardFooter>
      </form>
    </DialogCard>
  );
}

/** The card's channels as this person may add the agent to them, in the card's order. */
function useChannelRows(ids: readonly string[], settled: ReadonlySet<string>, unreadable: ReadonlySet<string>): ChannelRow[] {
  const channels = useChannelStore(useShallow((state) => ids.map((id) => findStoredChannel(state, id) ?? null)));
  const authorities = useChannelAuthorityStore(useShallow((state) => ids.map((id) => state.byChannel[id]?.authority ?? null)));
  return useMemo(() => ids.map((id, index): ChannelRow => {
    const channel = channels[index] ?? null;
    const authority = authorities[index] ?? null;
    if (unreadable.has(id) || (settled.has(id) && !channel)) return { id, name: channel?.name ?? null, state: "unavailable", reason: "notVisible" };
    if (!channel || !authority) return settled.has(id) && channel ? { id, name: channel.name, state: "unavailable", reason: "notAllowed" } : { id, name: channel?.name ?? null, state: "loading" };
    const addable = (channel.type === "channel" || channel.type === "private") && !channel.archivedAt && authority.capabilities.addChannelMembers === true;
    return addable ? { id, name: channel.name, state: "addable" } : { id, name: channel.name, state: "unavailable", reason: "notAllowed" };
  }), [authorities, channels, ids, settled, unreadable]);
}

function ChannelChoice({ row, checked, disabled, onToggle }: { row: ChannelRow; checked: boolean; disabled: boolean; onToggle: (id: string, checked: boolean) => void }) {
  const { formatMessage } = useIntl();
  const nameChannel = useChannelDisplayName();
  const handle = useCallback((value: boolean) => onToggle(row.id, value), [onToggle, row.id]);
  const label = row.name ? nameChannel({ id: row.id, name: row.name }).label : formatMessage({ id: "agent.externalCard.channelUnknown" });
  return (
    <li className="flex min-h-8 items-start gap-3 py-1" data-testid="external-agent-card-channel" data-channel-id={row.id} data-state={row.state}>
      <Checkbox
        checked={checked}
        onCheckedChange={handle}
        disabled={disabled || row.state !== "addable"}
        aria-label={label}
        className="mt-0.5 shrink-0"
      />
      <span className="min-w-0">
        <span className="block text-callout text-foreground">{label}</span>
        {row.state === "unavailable" ? (
          <Text.Sans size="caption" variant="muted" className="block" data-testid="external-agent-card-channel-reason">
            {helperText(formatMessage({ id: row.reason === "notVisible" ? "agent.externalCard.channelNotVisible" : "agent.externalCard.channelNotAllowed" }), { why: "consequence", about: "channel" })}
          </Text.Sans>
        ) : row.state === "loading" ? (
          <Text.Sans size="caption" variant="muted" className="block" role="status">
            {helperText(formatMessage({ id: "agent.externalCard.channelChecking" }), { why: "consequence", about: "channel" })}
          </Text.Sans>
        ) : null}
      </span>
    </li>
  );
}

/**
 * Run by the proposer: that the login waits for it to claim, and until when (the result's `loginClaimExpiresAt`, the
 * time the card shows too); without one, the 24 hours the server allows.
 */
function ClaimWait({ agent, expiresAt }: { agent: string; expiresAt: string | null }) {
  const { formatMessage, formatDate } = useIntl();
  const deadline = expiresAt && !Number.isNaN(Date.parse(expiresAt)) ? formatDate(new Date(expiresAt), { dateStyle: "medium", timeStyle: "short" }) : null;
  return (
    <p className="text-callout text-foreground" data-testid="external-agent-card-waiting">
      {deadline
        ? formatMessage({ id: "agent.externalCard.waitingForClaim" }, { agent, deadline })
        : formatMessage({ id: "agent.externalCard.waitingForClaimWithin" }, { agent })}
    </p>
  );
}

/** "Joined #a, #b" for the channels the server added it to (none: says so). */
function JoinedLine({ channelIds }: { channelIds: readonly string[] }) {
  const { formatMessage, formatList } = useIntl();
  const nameChannel = useChannelDisplayName();
  const names = useChannelStore(useShallow((state) => channelIds.map((id) => findStoredChannel(state, id)?.name ?? null)));
  const shown = names.flatMap((name, index) => (name !== null ? [nameChannel({ id: channelIds[index], name }).label] : []));
  return (
    <p className="text-callout text-foreground" data-testid="external-agent-card-joined">
      {channelIds.length === 0
        ? formatMessage({ id: "agent.externalCard.joinedNone" })
        : shown.length === channelIds.length
          ? formatMessage({ id: "agent.externalCard.joined" }, { channels: formatList(shown, { type: "conjunction" }) })
          : formatMessage({ id: "agent.externalCard.joinedCount" }, { count: channelIds.length })}
    </p>
  );
}

/**
 * Run by a person: the browser sign-in on the machine that runs it (`raft agent login start`, then the approval page:
 * their own code, this agent, approve; then `raft agent login wait`). The code is only ever the one their own
 * terminal shows: the approval page warns too.
 */
function BrowserSignInSteps({ agent }: { agent: { id: string; name: string } }) {
  const { formatMessage } = useIntl();
  const server = getServerUrl();
  const slug = externalProfileSlug(agent);
  const start = `raft agent login start --server ${server} --agent ${agent.id} --profile-slug ${slug}`;
  const wait = `raft agent login wait --server ${server} --agent ${agent.id} --profile-slug ${slug} --device-code <code>`;
  return (
    <div className="stack-y-4" data-testid="external-agent-card-sign-in-steps">
      <p className="text-callout text-foreground">{formatMessage({ id: "agent.externalCard.signIn.intro" }, { name: `@${agent.name}` })}</p>
      <section className="stack-y-2">
        <h3 className="text-body font-semibold">{formatMessage({ id: "agent.externalCard.signIn.step1" })}</h3>
        <CopyField text={start} testId="external-agent-card-login-start" />
      </section>
      <section className="stack-y-2">
        <h3 className="text-body font-semibold">{formatMessage({ id: "agent.externalCard.signIn.step2" }, { name: `@${agent.name}` })}</h3>
        <p className="text-callout font-semibold text-foreground" data-testid="external-agent-card-own-code">{formatMessage({ id: "agent.externalCard.signIn.ownCode" })}</p>
      </section>
      <section className="stack-y-2">
        <h3 className="text-body font-semibold">{formatMessage({ id: "agent.externalCard.signIn.step3" })}</h3>
        <CopyField text={wait} testId="external-agent-card-login-wait" />
      </section>
    </div>
  );
}
