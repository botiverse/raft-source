// A first-party action card described by its spec (`presentation.card`,
// `action-card.v1`): one frame for every type. The frame is the client's and
// reads `actionMetadata`, plus the server's plan for an upgrade card (plan
// state is the client's to show, never the spec's): the header (the spec's icon
// and title), the state (done and by whom, or done because the server left
// Free, frozen, confirm again, view only and why), busy and errors. The spec
// gives the body, the buttons, the forms they open and, once done, the result:
// folded, the header names its first item after an arrow; opened, its rows join
// the body's property list; ended another way (declined, expired, withdrawn),
// folded, that item is the line under the title. Buttons run through the /api/actions endpoints; a
// form submits through execute with its values. An `open` runs one of Raft's
// own flows (actionCardIntentFlows.tsx): the feedback dialog, the upgrade
// dialog, a seat request's Add Seats, the sender's feedback ticket, and Create
// Channel, Add Members and Create Agent (prefilled from
// `actionMetadata.action`, with the native dialogs' funnel events and
// mark-executed), and an agent:migrate card's migration dialog (done once the
// move starts). A question card (question:ask) that ended unanswered says why
// under its title (QuestionCardLines): it expired, its agent withdrew it
// (`withdrawn`), or a person who could answer it closed it with the header's ×
// (questionCardClose.ts; served `expired` with who closed it: isClosedActionCard). A question card whose form
// is `placement: "inline"` is answered in its body (QuestionInlineForm, spec
// §5.9) rather than in the sheet; either way its answer waits 1.5 s for an Undo
// before it is sent (spec §5.10). A connect card (integration:connect_mcp) has
// no button in its spec, as the picker is projected for each viewer: the frame,
// by the card's type, mounts that picker under the body and draws its Confirm
// Again; one that asks one person for their own account (`addressee`) gets
// that person's Not now / Use my account instead (mcpAccountRequestCard.tsx); with the account model on, its spec's
// Connect my account (`open` mcp_account_connect, schemaVersion 12) opens the App's Connect dialog for anyone who
// sees it, and the frame mounts no picker in its place (mcpAccountConnectCard.tsx). An action that grants permissions (an install card) runs from Raft's
// own dialog, by its action key (useActionCardNativeConfirm); once an App is
// installed the frame links its setup page (ActionCardContinueSetup).
// An invite card (channel:invite_external) has its buttons drawn by the frame too (inviteExternalCard.tsx), and a
// batch migration card (agent:migrate_batch) its View progress while the batch runs (agentMigrationBatchCard.tsx),
// each only while the spec has none of its own (schemaVersion 11: `open` invite_external, `close`, and in a result
// `open` migrate_agent_batch_progress). A spec `close` Button ends the card without acting after an Undo wait
// (actionCardSpecClose.ts), shown only to a viewer who may act on the card. An agent:create_external card's
// `open` create_external_agent (schemaVersion 13; since 15 its secondary "Edit or sign in myself", beside the
// Create agent execute) opens the external agent dialog from the card, and its
// result's Cancel login (`open` cancel_external_agent_login, schemaVersion 14) cancels the waiting login, for anyone
// who sees it (the server decides who may) (createExternalAgentCard.tsx).

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ComponentProps, ComponentType, SVGProps } from "react";
import { useIntl } from "react-intl";
import { AppWindow, Bot, Check, CreditCard, Hash, KeyRound, Package, Plug, ShieldAlert, Lightbulb, UserPlus } from "lucide-react";
import {
  Button, MessageActionCard, MessageActionCardActions, MessageActionCardCollapseTrigger, MessageActionCardContent,
  MessageActionCardHeader, MessageActionCardHeaderDescription, MessageActionCardHeaderIcon, MessageActionCardHeaderTitle, MessageActionCardStatus,
  helperText,
} from "@botiverse/raft-ui";
import { MessageIcon } from "@botiverse/ricons";
import { isClosedActionCard, isDeclinedActionCard } from "@botiverse/raft-shared";
import type {
  ActionCardFormSubmission, ActionCardMetadata, ActionCardRenderedCard, ActionCardSpecIcon, ActionCardSpecIntent, UpgradeGate,
} from "@botiverse/raft-shared";
import { useAgentStore } from "../../store/agentStore";
import { useAuthStore } from "../../store/authStore";
import Banner from "../ui/Banner";
import { requestCardNamesSomeoneElse, useActionCardShown } from "../../analytics/actionCards";
import {
  actionCardErrorText,
  classifyClientError,
  CommittedByLine,
  executeActionCard,
  isUnknownActionCardState,
  readActionCardFormSubmitFailure,
  reconfirmActionCard,
  useActionCardAccess,
  useActionCardEvents,
  useApplyActionCardMutation,
} from "./actionCardCommon";
import { readActionCardEndedRefusal } from "./actionCardEndedRefusal";
import { readActionCardStaleVersionRefusal } from "./actionCardStaleVersionRefusal";
import { isActionCardShownExpired, isQuestionCardPastDeadline, questionPastDeadlineStatus, useExpiredCardLine } from "./actionCardExpired";
import { isSecondFactorStepUpCancelled } from "../settings/secondFactorStepUp";
import { ActionCardServerContext } from "./actionCardEntities";
import { ActionCardRichText, ActionCardSpecRenderer } from "./ActionCardSpecRenderer";
import { ActionCardSpecConfirmDialog } from "./ActionCardSpecConfirmDialog";
import { ActionCardContinueSetup } from "./ActionCardContinueSetup";
import { ActionCardEndedResult, ActionCardFoldedResult } from "./ActionCardFoldedResult";
import { QuestionCardCloseControl } from "./QuestionCardCloseControl";
import { QuestionCardEndedLine } from "./QuestionCardLines";
import { QuestionCardAnswers, QuestionCardAnsweredAt, QuestionCardAskLine, QuestionCardReason, QuestionCardRecordLine } from "./QuestionCardHeaderLines";
import { QuestionInlineForm } from "./QuestionInlineForm";
import { executeActionCardKeepalive } from "./actionCardKeepaliveExecute";
import { useQuestionCardClose } from "./questionCardClose";
import type { QuestionCardClose } from "./questionCardClose";
import { hasRowCloseButton, headerCloseButtonId, isHeaderCloseButton } from "./actionCardHeaderClose";
import { useActionCardSpecClose } from "./actionCardSpecClose";
import { QuestionSubmitStatus } from "./QuestionSubmittedUndo";
import { ActionCardSpecButton } from "./ActionCardSpecButton";
import type { BusyAction, ButtonContext } from "./ActionCardSpecButton";
import { inlineQuestionForm, questionRecordLine, resultHeadline, titleIsAgentText, withoutButtons, withoutConnectCardLines, withoutInlineQuestions, withoutQuestionFrameRows, withoutQuestionRecord, withResultRows, withTextEntityParamsAsNames } from "./actionCardTreeParts";
import { actionCardFormDraftKey, clearActionCardFormDrafts } from "../../store/actionCardFormDrafts";
import type { ActionCardRenderedAction, ActionCardRenderedButton, ActionCardRenderedTree } from "./ActionCardSpecRenderer";
import {
  openUpgradeForCard,
  upgradeCardGate,
  useActionCardCreateDialog,
  useActionCardDialogFunnel,
  installedAppSetupUrl,
  useActionCardNativeConfirm,
  useActionCardRequesterName,
  useFeedbackCardDialog,
  useFeedbackTicketPath,
  useMarkActionCardExecuted,
  useSeatOutcomeText,
  useSeatRequestFlow,
  useUpgradeCardPastFree,
} from "./actionCardIntentFlows";
import { McpConnectCardSlot } from "./McpConnectCardSlot";
import { useMcpAccountRequestCard } from "./mcpAccountRequestCard";
import { useInviteExternalCard } from "./inviteExternalCard";
import { useCreateExternalAgentCard } from "./createExternalAgentCard";
import { ActionCardClosedByLine } from "./ActionCardClosedByLine";
import { useMcpAccountConnectCard } from "./mcpAccountConnectCard";
import { useAgentMigrationBatchCard } from "./agentMigrationBatchCard";
import { ActionCardWaitingOnRow } from "./ActionCardWaitingOn";
import { deferredDialog } from "../../boot/deferredUi";
import type { ActionCardFormSheet as ActionCardFormSheetComponent } from "./ActionCardFormSheet";

// The form sheet opens on a click: it stays out of the first download (boot/deferredUi).
const ActionCardFormSheet = deferredDialog<ComponentProps<typeof ActionCardFormSheetComponent>>(() => import("./ActionCardFormSheet").then((module) => ({ default: module.ActionCardFormSheet })));

/** The busy id of the Confirm Again the frame draws itself (a connect card's): no spec element id has a `#`. */
const FRAME_RECONFIRM_ID = "#frame-reconfirm";

const SPEC_ICONS: Readonly<Record<ActionCardSpecIcon, ComponentType<SVGProps<SVGSVGElement>>>> = {
  hash: Hash,
  bot: Bot,
  user_plus: UserPlus,
  key: KeyRound,
  app: AppWindow,
  package: Package,
  plug: Plug,
  message: MessageIcon,
  sparkles: Lightbulb,
  // Restoring the App owner and the approvals; upgrading and seat requests (Plan & Billing's icon).
  shield: ShieldAlert,
  credit_card: CreditCard,
};

interface Props {
  messageId: string;
  metadata: ActionCardMetadata;
  /** Channel of the carrier message (thread carriers resolve authority from their parent). */
  channelId: string;
  /** The channel the carrier conversation hangs off (a thread's or task conversation's parent): whose membership decides. */
  parentChannelId?: string;
  /** The card as readActionCardSpec returned it. */
  card: ActionCardRenderedCard;
}

/** The header × of a card whose members are changing: in place, not pressable. */
const FROZEN_HEADER_CLOSE: QuestionCardClose = { canClose: true, disabled: true, waiting: false, start: () => {}, undo: () => {} };

export function ActionCardSpecCard({ messageId, metadata, channelId, parentChannelId, card }: Props) {
  const { formatMessage } = useIntl();
  const {
    carrierChannel, canOperateCard, blockedReasonText, blockedReasonId, waitingOn, targetServerName, currentServerId, currentServerName, sourceReadOnly,
  } = useActionCardAccess({ messageId, metadata, channelId, parentChannelId });
  const emitEvent = useActionCardEvents(messageId, metadata);
  const applyMutation = useApplyActionCardMutation(channelId);
  // What a press started and is still running (null: nothing): the button it
  // came from shows the raft-ui loading state saying what is happening (DS
  // Button: "Creating…"); the card's other changing buttons wait, disabled.
  const [busyAction, setBusyAction] = useState<BusyAction | null>(null);
  const busy = busyAction !== null;
  // The seat flow runs its own requests (the pre-pay check, completing the
  // request after Add Seats): busy as the press that started it says, else working.
  const setSeatFlowBusy = useCallback((on: boolean) => {
    setBusyAction((current) => (on ? current ?? { buttonId: null, label: "actionCard.busy.working" } : null));
  }, []);
  const [error, setError] = useState<string | null>(null);
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const [formId, setFormId] = useState<string | null>(null);
  // Closing the confirm dialog after it executed is not a dismiss.
  const confirmSucceededRef = useRef(false);
  // Focus after the send-back prompt: Add Seats is gone with the done card, so the card's own toggle.
  const collapseRef = useRef<HTMLButtonElement>(null);
  const requesterName = useActionCardRequesterName(metadata);
  // The server the card is about: the viewer's own unless it is a peer's copy.
  const cardServerName = (sourceReadOnly ? null : currentServerName) ?? targetServerName ?? "";
  const seatFlow = useSeatRequestFlow({
    messageId, metadata, canOperateCard, cardServerName, requesterName, applyMutation, setBusy: setSeatFlowBusy, setError, finalFocus: collapseRef,
  });
  const startAddSeats = seatFlow.start;
  const feedbackDialog = useFeedbackCardDialog({ messageId, metadata, emitEvent, applyMutation });
  const openFeedbackDialog = feedbackDialog.open;
  const feedbackTicket = useFeedbackTicketPath(metadata.result, metadata.executedByUserId);
  const outcomeText = useSeatOutcomeText(metadata, requesterName);
  // Create Channel, Add Members or Create Agent: Raft's own dialog, its funnel and mark-executed.
  // The connect picker's grant marks the card executed too; its two MCP refusals show on this card.
  // A press this client made under an older version of the card (reopened, confirmed again since): the card as it
  // is now, and a line asking the person to check it and press again. Never pressed again for them.
  const redrawChangedCard = useCallback((current: ActionCardMetadata) => {
    applyMutation({ messageId, metadata: current });
    setError(formatMessage({ id: "actionCard.cardChanged" }));
  }, [applyMutation, formatMessage, messageId]);
  const dialogFunnel = useActionCardDialogFunnel(emitEvent, redrawChangedCard);
  const markExecuted = useMarkActionCardExecuted({ messageId, metadata, emitEvent, applyMutation, setError });
  // A move needs Pro on this server: the upgrade dialog, as an upgrade card opens it.
  const openUpgradeForMigration = useCallback((gate: UpgradeGate) => {
    openUpgradeForCard({ gate, metadata, messageId, currentServerId, emitEvent });
  }, [currentServerId, emitEvent, messageId, metadata]);
  const createDialog = useActionCardCreateDialog({ messageId, metadata, dialogFunnel, markExecuted, onUpgradeRequired: openUpgradeForMigration });
  const { intent: createIntent, open: openCreateDialog } = createDialog;
  // An action that grants permissions: its own dialog, by the card's action key (the rule: useActionCardNativeConfirm).
  const nativeConfirm = useActionCardNativeConfirm({ messageId, metadata, dialogFunnel, applyMutation, setError });
  const inviteCard = useInviteExternalCard({ messageId, metadata, dialogFunnel, markExecuted, applyMutation, setError });
  // An agent:create_external card's `open` create_external_agent (schemaVersion 13; since 15 its Edit button): the
  // external agent dialog, confirmed through the card's route.
  const externalAgentCard = useCreateExternalAgentCard({ messageId, metadata, dialogFunnel, applyMutation, setError });
  // The buttons the frame draws by type, each only while the spec has none of its own (schemaVersion 11).
  const specInvites = treeHasButton(card.spec, (action) => action.kind === "open" && action.intent === "invite_external");
  const specCloses = treeHasButton(card.spec, (action) => action.kind === "close");
  const resultHasProgress = card.result ? treeHasButton(card.result, (action) => action.kind === "open" && action.intent === "migrate_agent_batch_progress") : false;
  const batchCard = useAgentMigrationBatchCard({ metadata, canOperateCard, dialogFunnel, resultHasProgress });

  // A form draft is the signed-in person's own (store/actionCardFormDrafts.ts).
  const viewerId = useAuthStore((state) => state.user?.id);
  // A connect card asking one person for their own account (mcpAccountRequestCard.tsx); inert on every other card.
  const accountRequest = useMcpAccountRequestCard({ messageId, metadata, card, viewerId, canOperateCard, sourceReadOnly, setError });
  // Its spec's Connect my account (schemaVersion 12): anyone's own account, the App's Connect dialog.
  const accountConnect = useMcpAccountConnectCard({ metadata, card, sourceReadOnly, setError });
  // Its pointer stays away once the press found the App or Agent gone too (the line there says so).
  const specConnectsAccount = (!accountConnect.hidden || accountConnect.goneNote !== null) && treeHasButton(card.spec, (action) => action.kind === "open" && action.intent === "mcp_account_connect");
  // Render from `metadata`: `message:updated` and every mutation response merge into the message store and flow back here.
  const isExecuted = metadata.state === "executed";
  const isFrozen = metadata.state === "frozen";
  const needsReconfirmation = metadata.state === "reconfirm_required";
  // Ended without running: a person's request no owner answered in time, a
  // card no one completed within its 30 days (or past the deadline the server
  // served, on render: isActionCardShownExpired), or a state this build
  // doesn't know (view-only).
  const isExpired = isActionCardShownExpired(metadata) || accountRequest.expired;
  const expiredLine = useExpiredCardLine(metadata);
  const isQuestion = metadata.action.type === "question:ask";
  const isPreparedRequest = metadata.action.type === "request:prepare";
  // A card its agent took back, or a person closed without pressing or answering it (served `expired` with who closed it) or
  // declined (a request card, served `expired` with its result: isDeclinedActionCard): ended, as an unknown state is, but named.
  // By its state, whatever its type: which cards may end so is the server's (PLAIN_ENDABLE_CARD_TYPES), not this build's.
  const isWithdrawn = metadata.state === "withdrawn";
  const isClosed = isClosedActionCard(metadata);
  const isDeclined = isPreparedRequest && isDeclinedActionCard(metadata);
  const unknownState = isUnknownActionCardState(metadata.state);
  const ended = isExpired || isWithdrawn || isClosed || isDeclined || unknownState;
  // An upgrade card on a server no longer on Free is done: nothing left to
  // offer, so no button, and a done line from the plan (Pro only on Pro).
  // Nothing is stored: back on Free, the button returns.
  const pastFreeLineId = useUpgradeCardPastFree(metadata);
  const done = isExecuted || pastFreeLineId !== null;
  const cardRef = useRef<HTMLDivElement>(null);
  useActionCardShown(cardRef, {
    messageId,
    actionType: metadata.action.type,
    actionable: canOperateCard && !done && !isFrozen && !ended && !requestCardNamesSomeoneElse(metadata.action, viewerId),
    personCard: Boolean(metadata.requesterUserId),
    serverId: currentServerId,
  });

  // The state in the header: a word led by the raft-ui status pixel. Done, ended and view-only cards fold to their
  // header by default; frozen, reconfirm and Waiting cards stay open (cards-in-messages.md, Phases). Whom a Waiting
  // card waits on is its action row's (ActionCardWaitingOnRow), so a long name never squeezes the title (#proj-raft-ui:#338).
  const waitingStatus = waitingOn ? { variant: "muted" as const, label: formatMessage({ id: "actionCard.status.waiting" }) } : null;
  const status = accountRequest.status ? accountRequest.status
    : batchCard.headerStatus ? batchCard.headerStatus
    : done
    ? { variant: "success" as const, label: formatMessage({ id: "actionCard.done" }) }
    : isDeclined ? { variant: "muted" as const, label: formatMessage({ id: "actionCard.status.declined" }) }
    : isClosed
      ? { variant: "muted" as const, label: formatMessage({ id: isQuestion ? "actionCard.question.status.closed" : "actionCard.status.closed" }) }
    : isExpired
      ? { variant: "muted" as const, label: formatMessage({ id: "actionCard.person.status.expired" }) }
      : isWithdrawn
        ? { variant: "muted" as const, label: formatMessage({ id: metadata.handledBy ? "actionCard.question.status.handled" : isQuestion ? "actionCard.question.status.withdrawn" : "actionCard.status.withdrawn" }) }
      : unknownState
        ? { variant: "muted" as const, label: formatMessage({ id: "actionCard.status.viewOnly" }) }
        : isFrozen
          ? { variant: "muted" as const, label: formatMessage({ id: "actionCard.frozen" }) }
          : needsReconfirmation
            ? { variant: "accent" as const, label: formatMessage({ id: "actionCard.status.reconfirm" }) }
            : questionPastDeadlineStatus(metadata, formatMessage) ?? waitingStatus ?? (blockedReasonText ? { variant: "muted" as const, label: formatMessage({ id: "actionCard.status.viewOnly" }) } : null);
  const waitingOnRow = waitingOn && (status === waitingStatus || isQuestionCardPastDeadline(metadata)) ? <ActionCardWaitingOnRow person={waitingOn} /> : null;
  // A done install card whose App has a setup page stays open: its next step, Continue setup, shows unfolded.
  const [initialFold] = useState((done && installedAppSetupUrl(metadata) === null && !batchCard.running) || ended || (Boolean(blockedReasonText) && !waitingOn && !isFrozen && !needsReconfirmation));
  const [readerOpen, setReaderOpen] = useState<boolean | null>(null);
  const open = status === null ? true : (readerOpen ?? !initialFold);
  // A connect card (integration:connect_mcp) is the frame's to finish: its picker, its buttons, its result's Agent.
  const mcpAction = metadata.action.type === "integration:connect_mcp" ? metadata.action : null;
  // The connect card's result line names the Agent it granted access to by its display name, as the DS names people and
  // agents in prose, not as an @handle mention; this line only. From the viewer's own store, as the picker names it: this
  // card's one Agent (the server checks the result's is the card's), and only once the line shows. Not on another server's
  // copy, whose agents the viewer's store doesn't hold. Without it, the reference's fallback is the name the server had; a
  // card prepared before it named the Agent (#proj-apps:#41) has only the id's start there, so the line says "Agent".
  const mcpResultAgent = useAgentStore((state) => (mcpAction && isExecuted && !sourceReadOnly
    ? state.agents.find((agent) => agent.id === mcpAction.agentId) ?? null
    : null));
  const shownResult = useMemo(() => {
    // A running batch's View progress is for who may act on the card, as the frame's own was.
    const result = card.result && inviteCard.showsResult ? withoutButtons(card.result, (button) => button.action.kind === "open"
      && ((button.action.intent === "feedback_ticket" && !feedbackTicket?.path) || (button.action.intent === "migrate_agent_batch_progress" && !canOperateCard))) : null;
    if (!result || !mcpAction) return result;
    return withTextEntityParamsAsNames(result, "agent", (ref) => {
      const known = mcpResultAgent && ref.id === mcpResultAgent.id.toLowerCase() ? mcpResultAgent.displayName || mcpResultAgent.name : "";
      if (known) return known;
      return ref.fallback === ref.id.slice(0, 8) ? formatMessage({ id: "message.author.agentFallback" }) : ref.fallback;
    });
  }, [canOperateCard, card.result, feedbackTicket, formatMessage, inviteCard.showsResult, mcpAction, mcpResultAgent]);
  // The done header's target, for every type with a result but a question card (its record line, below). Not when the title
  // says it already (ActionCardFoldedResult). From the result as shown (a connect card's Agent by name, never a bare id).
  // Not on a card asking one person for their account: its status says Answered already.
  const resultFirst = useMemo(() => (isExecuted && !isQuestion && !accountRequest.addressed && shownResult ? resultHeadline(shownResult) : null), [accountRequest.addressed, isExecuted, isQuestion, shownResult]);
  const questionRecord = isQuestion && isExecuted ? questionRecordLine(shownResult) : null; // A question card's: the server's record line.
  const endedResultFirst = ended && !isQuestion && !open && shownResult ? resultHeadline(shownResult) : null; // Folded and ended: its line.
  const endedResultLine = endedResultFirst ? <ActionCardEndedResult item={endedResultFirst} title={card.title} /> : null;
  // Under the title: that the server left Free (a status), or as helper text who ran/ended it or can run it (audience), or how to get a new request (recovery).
  const pastFreeLine = pastFreeLineId !== null ? (
    <>
      <Check aria-hidden="true" className="mr-1.5 inline-block size-4 shrink-0 align-[-3px] text-foreground" />
      {formatMessage({ id: pastFreeLineId })}
    </>
  ) : null;
  const headerLine = accountRequest.headerLine !== undefined ? accountRequest.headerLine : pastFreeLineId !== null ? null : questionRecord ? (open ? null : <QuestionCardRecordLine metadata={metadata} line={questionRecord} />) : isExecuted
    ? metadata.executedByUserName || outcomeText ? (
      <>
        <Check aria-hidden="true" className="mr-1.5 inline-block size-4 shrink-0 align-[-3px] text-foreground" />
        <CommittedByLine metadata={metadata} />
        {/* Folded, what came of it after an arrow: the result section's first item (handoffs-and-approvals.md, Done).
            The line may wrap before the arrow; the arrow keeps its first word. */}
        {!open && resultFirst ? <ActionCardFoldedResult item={resultFirst} title={card.title} /> : null}
        {/* A seat request's outcome, on its own line (the owner sees it as well as the requester). */}
        {outcomeText ? <span className="block" data-testid="action-card-outcome">{outcomeText}</span> : null}
      </>
    ) : null
    : isQuestion && (isExpired || isWithdrawn || isClosed)
      ? <QuestionCardEndedLine metadata={metadata} card={card} messageId={messageId} channelId={channelId} parentChannelId={parentChannelId} />
    : isQuestion && metadata.state === "prepared" && !isExpired ? <QuestionCardAskLine metadata={metadata} card={card} canAnswer={canOperateCard} fallback={blockedReasonText} rowNamesPerson={waitingOn !== null} />
    : isClosed ? inviteCard.declinedLine ?? <ActionCardClosedByLine metadata={metadata} />
    : endedResultLine ?? (isWithdrawn && !isPreparedRequest ? formatMessage({ id: "actionCard.withdrawnLine" }) : isDeclined ? null : isExpired ? expiredLine : unknownState || waitingOn !== null ? null : blockedReasonText); // waiting on: the action row names whom (#338)

  const execute = useCallback(async (buttonId: string) => {
    setError(null);
    setBusyAction({ buttonId, label: "actionCard.busy.working" });
    try {
      applyMutation(await executeActionCard(messageId, metadata.confirmationVersion));
    } catch (err) {
      // "Verify it's you" closed: the card stays as it was.
      if (isSecondFactorStepUpCancelled(err)) return;
      // Withdrawn by its agent or closed by a person meanwhile: the card is drawn as it ended, nothing more.
      const ended = readActionCardEndedRefusal(err);
      if (ended) {
        applyMutation({ messageId, metadata: ended });
        return;
      }
      // Changed since this client drew it: drawn as it is now, for the person to check and press again.
      const current = readActionCardStaleVersionRefusal(err);
      if (current) {
        redrawChangedCard(current);
        return;
      }
      setError(actionCardErrorText(err, formatMessage({ id: "actionCard.executeFailed" })));
    } finally {
      setBusyAction(null);
    }
  }, [applyMutation, formatMessage, messageId, metadata.confirmationVersion, redrawChangedCard]);

  const reconfirm = useCallback(async (buttonId: string) => {
    setError(null);
    setBusyAction({ buttonId, label: "actionCard.busy.reconfirming" });
    try {
      applyMutation(await reconfirmActionCard(messageId));
    } catch (err) {
      setError(actionCardErrorText(err, formatMessage({ id: "actionCard.reconfirmationFailed" })));
    } finally {
      setBusyAction(null);
    }
  }, [applyMutation, formatMessage, messageId]);

  const openConfirm = useCallback((id: string) => {
    setError(null);
    confirmSucceededRef.current = false;
    emitEvent("action_card.open", {});
    setConfirmId(id);
  }, [emitEvent]);
  const closeConfirm = useCallback(() => {
    if (!confirmSucceededRef.current) emitEvent("action_card.dismiss", {});
    confirmSucceededRef.current = false;
    setConfirmId(null);
  }, [emitEvent]);
  // The dialog shows a failure itself and stays open for another try. The
  // funnel events are the native dialogs' (onSubmitStart /
  // onSubmitError): the attempt when the request starts, a failure with its
  // coarse class; `execute_success` only ever comes from the server.
  const confirmExecute = useCallback(async () => {
    emitEvent("action_card.execute_attempt", {});
    let out;
    try {
      out = await executeActionCard(messageId, metadata.confirmationVersion);
    } catch (err) {
      // Withdrawn or closed meanwhile: the card is drawn as it ended, and the dialog closes with nothing done.
      const ended = readActionCardEndedRefusal(err);
      if (ended) {
        applyMutation({ messageId, metadata: ended });
        return;
      }
      // Changed since this client drew it: the dialog closes with nothing done, and the card is drawn as it is
      // now, asking the person to check it and press again.
      const current = readActionCardStaleVersionRefusal(err);
      if (current) {
        redrawChangedCard(current);
        return;
      }
      // "Verify it's you" closed: not a failure; ConfirmDialog stays open as it was.
      if (!isSecondFactorStepUpCancelled(err)) emitEvent("action_card.execute_fail", classifyClientError(err));
      throw err;
    }
    applyMutation(out);
    confirmSucceededRef.current = true;
  }, [applyMutation, emitEvent, messageId, metadata.confirmationVersion, redrawChangedCard]);

  const openForm = useCallback((id: string) => {
    setError(null);
    emitEvent("action_card.open", {});
    setFormId(id);
  }, [emitEvent]);
  const closeForm = useCallback((submitted: boolean) => {
    if (!submitted) emitEvent("action_card.dismiss", {});
    setFormId(null);
  }, [emitEvent]);
  // The sheet shows a failure itself and keeps the values. The server records
  // the attempt, the success and a validation failure; a 409 brings the card
  // as someone else completed it, which the card shows at once.
  // A question card's answer may be sent after its Undo wait (questionSubmitUndo.ts): by then the
  // card may have ended (withdrawn, expired, answered by someone else) or frozen, and the answer is
  // dropped unsent. `leaving`: the page is going away, so a request that outlives it.
  const latestStateRef = useRef(metadata.state);
  latestStateRef.current = metadata.state;
  const submitForm = useCallback(async (submission: ActionCardFormSubmission, options?: { leaving?: boolean }) => {
    if (latestStateRef.current !== "prepared") return { kind: "card_changed" } as const;
    try {
      applyMutation(await (options?.leaving
        ? executeActionCardKeepalive(messageId, metadata.confirmationVersion, submission)
        : executeActionCard(messageId, metadata.confirmationVersion, submission)));
      return null;
    } catch (err) {
      if (isSecondFactorStepUpCancelled(err)) return { kind: "cancelled" } as const;
      // Changed since this client drew it: the card is drawn as it is now, and the sheet keeps the values
      // and says to check the card and send again (under the card's new version).
      const current = readActionCardStaleVersionRefusal(err);
      if (current) {
        applyMutation({ messageId, metadata: current });
        return { kind: "failed", message: formatMessage({ id: "actionCard.cardChanged" }) } as const;
      }
      const failure = readActionCardFormSubmitFailure(err, formatMessage({ id: "actionCard.executeFailed" }));
      if (failure.kind === "already_executed" || failure.kind === "ended") applyMutation({ messageId, metadata: failure.metadata });
      return failure;
    }
  }, [applyMutation, formatMessage, messageId, metadata.confirmationVersion]);

  // Who may answer a question card may close it instead; while that close waits for its Undo the card is not answered.
  const mayAnswer = canOperateCard && metadata.state === "prepared" && !isExpired;
  const closing = useQuestionCardClose({ messageId, metadata, canAnswer: mayAnswer, latestState: latestStateRef, applyMutation, setError });
  // The spec's own close (close.v1): the same wait, by whoever may act on the card.
  const specClose = useActionCardSpecClose({ messageId, channelId, enabled: mayAnswer, latestState: latestStateRef, applyMutation, setError });
  const specCloseWaiting = specClose.waitingId !== null;
  const canAnswer = mayAnswer && !closing.waiting && !specCloseWaiting;
  // A plain card's Close (withPlainCardClose) is drawn as the header ×, as a question card's, not in its actions row
  // (#triage:#838): known by its own fields (actionCardHeaderClose.ts); any other close stays in the row.
  const headerCloseId = isQuestion ? null : headerCloseButtonId(card.spec);
  const closeInHeader = headerCloseId !== null;
  // While its members change, the × stays where it will be pressed, disabled, as the buttons do (raft-design, Ending a card without doing it).
  // A question card's × isn't kept: the server serves `answererCanClose` only on an open card (actionCardExpiry.ts).
  const frozenClose = canOperateCard && isFrozen && !isExpired && headerCloseId !== null && !specClose.refused;
  const headerClose = useMemo<QuestionCardClose>(() => (frozenClose
    ? FROZEN_HEADER_CLOSE
    : headerCloseId !== null
      ? { canClose: mayAnswer && !specClose.refused, disabled: busy, waiting: specClose.waitingId === headerCloseId, start: () => specClose.start(headerCloseId), undo: specClose.undo }
      : closing), [busy, closing, frozenClose, headerCloseId, mayAnswer, specClose]);

  // Raft's own flow for an `open` (feedback_ticket is a link: ActionCardSpecButton).
  const openBatchPage = batchCard.open;
  const openInvite = inviteCard.open;
  const openAccountConnect = accountConnect.open;
  const openExternalAgent = externalAgentCard.open;
  const cancelExternalAgentLogin = externalAgentCard.cancelLogin;
  const openIntent = useCallback((intent: ActionCardSpecIntent, gate: string | undefined, buttonId: string) => {
    setError(null);
    switch (intent) {
      case "feedback_form":
        openFeedbackDialog();
        return;
      case "upgrade_dialog":
        openUpgradeForCard({ gate: upgradeCardGate(gate), metadata, messageId, currentServerId, emitEvent });
        return;
      case "add_seats":
        // The owner's flow, outside the agent-card funnel: it first asks the server how many seats are short.
        setBusyAction({ buttonId, label: "actionCard.busy.checking" });
        void startAddSeats();
        return;
      case "create_channel":
      case "add_members":
      case "create_agent":
      case "migrate_agent":
        // The dialog of the card's own type, prefilled from its action (on any other type the button is off).
        if (intent === createIntent) openCreateDialog();
        return;
      case "migrate_agent_batch":
      case "migrate_agent_batch_progress":
        openBatchPage();
        return;
      case "invite_external":
        // The card's addresses are read first: the button says so while they are.
        setBusyAction({ buttonId, label: "actionCard.busy.working" });
        void openInvite().finally(() => setBusyAction(null));
        return;
      case "mcp_account_connect":
        // The App's accounts are read first: the button says so while they are.
        setBusyAction({ buttonId, label: "actionCard.busy.working" });
        void openAccountConnect().finally(() => setBusyAction(null));
        return;
      case "create_external_agent":
        openExternalAgent();
        return;
      case "cancel_external_agent_login":
        cancelExternalAgentLogin();
        return;
      default:
        // Undeclared intents never reach here: strip made them Open in web.
        return;
    }
  }, [cancelExternalAgentLogin, createIntent, currentServerId, emitEvent, messageId, metadata, openAccountConnect, openBatchPage, openCreateDialog, openExternalAgent, openFeedbackDialog, openInvite, startAddSeats]);

  // Execute, confirm, forms and the native dialogs change the card; navigating and opening the web never do.
  const canMutate = canOperateCard && !isFrozen && !ended && !busy && !closing.waiting && !specCloseWaiting;
  const describedBy = blockedReasonText ? blockedReasonId : undefined;
  // A connect card's spec has no button: who may grant, and which Connections,
  // is projected for each viewer. So, by its type, the frame mounts the
  // connection picker under the body while the card waits for a grant
  // (prepared: not frozen, not to confirm again, not done or ended) and this
  // viewer may operate it, and draws the card's buttons itself for a viewer who
  // may: Confirm Again when it is due, and on a frozen card the action,
  // disabled, as the other cards keep theirs. A viewer who can't operate it
  // gets none (DS: no buttons without the permission to act).
  // A card asking one person for their own account has its own buttons instead (accountRequest.body).
  const mcpPicker = metadata.state === "prepared" && !isExpired && canOperateCard && !accountRequest.addressed;
  const reconfirmClick = useCallback(() => { void reconfirm(FRAME_RECONFIRM_ID); }, [reconfirm]);
  // While it runs, the frame's Confirm Again says so, as a spec button does (DS Button, Loading).
  const frameReconfirmBusy = busyAction !== null && (busyAction.buttonId === null || busyAction.buttonId === FRAME_RECONFIRM_ID);
  const openNativeConfirm = nativeConfirm.open;
  // The intents that open a page of the card's own type: on a card of another type there is nothing to open.
  const inviteAvailable = inviteCard.available;
  const batchAvailable = batchCard.available;
  const externalAgentAvailable = externalAgentCard.available;
  const cancelLoginAvailable = externalAgentCard.cancelLoginAvailable;
  const intentAvailable = useCallback((intent: ActionCardSpecIntent) => {
    if (intent === "invite_external") return inviteAvailable;
    if (intent === "create_external_agent") return externalAgentAvailable;
    if (intent === "cancel_external_agent_login") return cancelLoginAvailable;
    if (intent === "migrate_agent_batch" || intent === "migrate_agent_batch_progress") return batchAvailable;
    return true;
  }, [batchAvailable, cancelLoginAvailable, externalAgentAvailable, inviteAvailable]);
  const accountConnectFallsBack = accountConnect.fallsBack;
  const intentFallsBack = useCallback((intent: ActionCardSpecIntent) => intent === "mcp_account_connect" && accountConnectFallsBack, [accountConnectFallsBack]);
  const buttonContext = useMemo<ButtonContext>(() => ({
    canMutate, needsReconfirmation, busyAction, describedBy, execute, reconfirm, openConfirm, openForm, openIntent, createIntent, intentAvailable, intentFallsBack, openNativeConfirm,
    feedbackTicketPath: feedbackTicket?.path ?? null, messageId, channelId, close: specClose.start, closeWaitingId: specClose.waitingId, undoClose: specClose.undo, cardRef,
  }), [busyAction, canMutate, channelId, createIntent, describedBy, execute, feedbackTicket, intentAvailable, intentFallsBack, messageId, needsReconfirmation, openConfirm, openForm, openIntent, openNativeConfirm, reconfirm, specClose.start, specClose.undo, specClose.waitingId]);
  // DS: someone who can't act gets no button (the upgrade card and a seat
  // request); the sender's ticket is theirs alone (anyone else reads the
  // result's line on where it went). A question card is answered by the
  // person asked: anyone else reads it with no Answer button (spec §3.1), as
  // a request card's Decide is only for the person it is for (RFC 085 §4.2).
  const addressedToOne = isQuestion || isPreparedRequest;
  // A close (close.v1) is for who may act on the card, and no longer once the server refused this viewer one (403).
  // Connect my account is the account model's: not drawn while it is off here.
  const closeRefused = specClose.refused;
  const accountConnectHidden = accountConnect.hidden;
  const shownSpec = useMemo(() => withoutButtons(card.spec, (button) => (button.action.kind === "close" && (!canOperateCard || closeRefused || (closeInHeader && isHeaderCloseButton(button))))
    || (accountConnectHidden && button.action.kind === "open" && button.action.intent === "mcp_account_connect")
    || (!canOperateCard && (addressedToOne
    ? button.action.kind === "open_form" || button.action.kind === "execute"
    : button.action.kind === "open" && (button.action.intent === "upgrade_dialog" || button.action.intent === "add_seats" || button.action.intent === "invite_external" || button.action.intent === "create_external_agent")))),
  [accountConnectHidden, addressedToOne, canOperateCard, card.spec, closeInHeader, closeRefused]);
  const renderButton = useCallback(
    (id: string, button: ActionCardRenderedButton) => <ActionCardSpecButton key={id} id={id} button={button} context={buttonContext} />,
    [buttonContext],
  );
  const confirm = confirmId !== null && card.confirms && Object.hasOwn(card.confirms, confirmId) ? card.confirms[confirmId] : null;
  const confirmIsDestructive = confirmId !== null && Object.values(card.spec.elements).some((node) =>
    node.type === "Button" && node.props.emphasis === "destructive" && node.props.action.kind === "execute" && node.props.action.confirm === confirmId);
  const form = formId !== null && card.forms && Object.hasOwn(card.forms, formId) ? card.forms[formId] : null;
  // A paged form and a question card's keep a local draft (question-card spec
  // §5.3, D10) until it is submitted or the card ends: answered, expired,
  // withdrawn, or a state this build doesn't know. Frozen and reconfirm can
  // come back to prepared, so their drafts stay.
  const draftKey = formId !== null && form && (form.steps !== undefined || isQuestion) ? actionCardFormDraftKey(viewerId, messageId, formId) : null;
  const cardEnded = isExecuted || ended || isWithdrawn;
  // Answered on the card (spec §5.9) while it waits for an answer; frozen, it shows them disabled. Confirm Again stays a button.
  const inline = useMemo(() => (isQuestion && !isExecuted && !ended && !needsReconfirmation ? inlineQuestionForm(card) : null),
    [card, ended, isExecuted, isQuestion, needsReconfirmation]);
  const bodySpec = useMemo(() => {
    const body = withoutQuestionFrameRows(inline ? withoutInlineQuestions(shownSpec, inline) : shownSpec, isQuestion);
    return mcpAction ? withoutConnectCardLines(body) : body;
  }, [inline, isQuestion, mcpAction, shownSpec]);
  // Done or ended (Tenny, #triage:#700): the result's rows join the body's property list, before the reason, so one list
  // lines up its labels (a question card keeps its answers as its spec lays them out); the rest of the result follows the body.
  const resultTrees = useMemo(() => ((isExecuted || ended) && shownResult
    ? (isQuestion ? { body: bodySpec, result: withoutQuestionRecord(shownResult) } : withResultRows(bodySpec, shownResult))
    : null), [bodySpec, ended, isExecuted, isQuestion, shownResult]);
  const Icon = card.icon && !isQuestion ? SPEC_ICONS[card.icon] : null; // A question card is its question: no head icon (questions.md).
  // The account model's pointer to the App's 账号 (McpModelCardSeam) gives way to the spec's Connect my account.
  const mcpPickerSlot = mcpAction && mcpPicker && !specConnectsAccount
    ? <McpConnectCardSlot messageId={messageId} action={mcpAction} onGranted={markExecuted.mcpConnectionGranted} />
    : null;
  // A done card (the frame's `done`, as its status, fold and buttons) shows what came of it, not a failure met
  // before it was done: a refused grant, then a connection authorized elsewhere.
  const errorBanner = error && !done ? <Banner intent="warning" density="sm" className="mt-3">{error}</Banner> : null;

  return (
    <ActionCardServerContext.Provider value={metadata.sourceServerId}>
      <MessageActionCard
        ref={cardRef}
        className="action-card text-left"
        open={open}
        onOpenChange={setReaderOpen}
        data-state={metadata.state}
        data-action-card-spec={card.catalog}
        data-select-screenshot-action-card="true"
      >
        <MessageActionCardHeader>
          {Icon ? <MessageActionCardHeaderIcon data-action-card-icon={card.icon}><Icon /></MessageActionCardHeaderIcon> : null}
          <MessageActionCardHeaderTitle>
            {/* The title is the server's; two lines at most. */}
            <span className="line-clamp-2 break-words" data-action-card-title="">
              <ActionCardRichText value={accountRequest.title ?? card.title} />
            </span>
            {pastFreeLine ? (
              <span className="mt-0.5 block text-footnote" data-action-card-status-line="">{pastFreeLine}</span>
            ) : headerLine ? (
              <MessageActionCardHeaderDescription id={blockedReasonText && !done && !ended ? blockedReasonId : undefined} data-action-card-status-line="">
                {helperText(headerLine, { why: isExecuted || isQuestion ? "audience" : endedResultLine && headerLine === endedResultLine ? "consequence" : isExpired && !isDeclined ? "recovery" : "audience", about: "action card" })}
              </MessageActionCardHeaderDescription>
            ) : null}
          </MessageActionCardHeaderTitle>
          {status ? (
            <MessageActionCardStatus variant={status.variant} data-select-screenshot-action-control="true">
              {status.label}
            </MessageActionCardStatus>
          ) : null}
          {status ? (
            <MessageActionCardCollapseTrigger
              ref={collapseRef}
              aria-label={formatMessage({ id: "actionCard.toggleDetails" })}
              data-select-screenshot-action-control="true"
            />
          ) : null}
          <QuestionCardCloseControl close={headerClose} scope={cardRef} />
        </MessageActionCardHeader>
        <MessageActionCardContent data-select-screenshot-action-detail="true">
          {/* A done or ended card keeps its body as the record, without its buttons, then shows its result (buttons only once executed). */}
          {isQuestion ? <QuestionCardReason tree={shownSpec} /> : null}
          <ActionCardSpecRenderer tree={resultTrees?.body ?? bodySpec} renderButton={done || ended ? null : renderButton} fitLabels={inline !== null} />
          {inline ? (
            <QuestionInlineForm
              key={inline.formId}
              inline={inline}
              canSubmit={canAnswer}
              showSubmit={canOperateCard}
              submit={submitForm}
              draftKey={canOperateCard ? actionCardFormDraftKey(viewerId, messageId, inline.formId) : null}
              questionInTitle={titleIsAgentText(card)}
            />
          ) : null}
          {/* A refused grant shows above the picker, where the picker shows its own failures. */}
          {mcpPickerSlot || accountRequest.body ? errorBanner : null}
          {mcpPickerSlot}
          {accountRequest.body}
          {mcpAction && canOperateCard && (needsReconfirmation || isFrozen) ? (
            <MessageActionCardActions data-action-card-stack="actions">
              {needsReconfirmation ? (
                <Button
                  type="button"
                  size="md"
                  variant="outline"
                  className="max-w-full"
                  disabled={!canMutate}
                  loading={frameReconfirmBusy}
                  onClick={reconfirmClick}
                  data-action-card-frame-button="reconfirm"
                  data-action-card-busy={frameReconfirmBusy ? "" : undefined}
                >
                  {frameReconfirmBusy && busyAction ? formatMessage({ id: busyAction.label }) : formatMessage({ id: "actionCard.reconfirm" })}
                </Button>
              ) : (
                <Button type="button" size="md" variant="outline" className="max-w-full" disabled data-action-card-frame-button="frozen">
                  {formatMessage({ id: "actionCard.verb.connectMcp" })}
                </Button>
              )}
            </MessageActionCardActions>
          ) : null}
          {done || ended ? null : accountConnect.goneNote}
          {inviteCard.actions({ show: canOperateCard && !done && !ended, canMutate, needsReconfirmation, reconfirm: reconfirmClick, reconfirming: frameReconfirmBusy, specInvites, specCloses })}
          {/* "Closed" said aloud while a spec close waits: mounted with the button, as a region mounted with its text may not be announced.
              A card whose Close is the header × says it there (QuestionCardCloseControl), once. */}
          {(closeInHeader ? hasRowCloseButton(card.spec) : specCloses) && canOperateCard
            ? <QuestionSubmitStatus said="closed" waiting={specCloseWaiting && specClose.waitingId !== headerCloseId} /> : null}
          {batchCard.actions}
          {waitingOnRow}
          {resultTrees ? (questionRecord ? <><QuestionCardAnswers tree={resultTrees.result} /><QuestionCardAnsweredAt metadata={metadata} /></> : <ActionCardSpecRenderer tree={resultTrees.result} renderButton={isExecuted ? renderButton : null} />) : null}
          <ActionCardContinueSetup metadata={metadata} />
          {mcpPickerSlot || accountRequest.body ? null : errorBanner}
        </MessageActionCardContent>
      </MessageActionCard>
      {confirm ? (
        <ActionCardSpecConfirmDialog
          title={confirm.title}
          confirmLabel={confirm.confirmLabel}
          destructive={confirmIsDestructive}
          onConfirm={confirmExecute}
          onClose={closeConfirm}
        >
          <div className="flex min-w-0 flex-col gap-2" data-action-card-confirm="">
            <ActionCardSpecRenderer tree={confirm.spec} renderButton={null} />
          </div>
        </ActionCardSpecConfirmDialog>
      ) : null}
      {formId !== null && form ? (
        <ActionCardFormSheet
          key={formId}
          formId={formId}
          form={form}
          // A thread carrier's card belongs to its parent's channel.
          channelId={carrierChannel?.id ?? channelId}
          canSubmit={canAnswer}
          submit={submitForm}
          onClose={closeForm}
          draftKey={draftKey}
          question={isQuestion}
        />
      ) : null}
      {feedbackDialog.dialog}
      {createDialog.dialog}
      {nativeConfirm.dialog}
      {inviteCard.dialog}
      {externalAgentCard.dialog}
      {accountConnect.dialog}
      {batchCard.dialog}
      {seatFlow.dialogs}
      {cardEnded ? <EndedCardFormDrafts messageId={messageId} /> : null}
    </ActionCardServerContext.Provider>
  );
}

/**
 * An ended card's local form drafts go (store/actionCardFormDrafts.ts): drawn while
 * the card is ended, it clears them once. A card ends without any handler of
 * this viewer's running (someone else answered, it expired, its agent
 * withdrew it), so this follows the state rather than an event.
 */
function EndedCardFormDrafts({ messageId }: { messageId: string }) {
  useEffect(() => clearActionCardFormDrafts(messageId), [messageId]);
  return null;
}


/** Whether a tree holds a Button whose action matches. */
function treeHasButton(tree: ActionCardRenderedTree, match: (action: ActionCardRenderedAction) => boolean): boolean {
  return Object.values(tree.elements).some((node) => node.type === "Button" && match(node.props.action));
}
