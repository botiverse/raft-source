// One spec Button of an action card (ActionCardSpecCard.tsx), and what the
// frame hands every button (ButtonContext): what it does follows its action.

import { useRef } from "react";
import type { ReactElement, RefObject } from "react";
import { useIntl } from "react-intl";
import { Link } from "react-router-dom";
import { Button, MessageActionCardActionsNote, helperText, Text } from "@botiverse/raft-ui";
import { useTruncated } from "@botiverse/raft-ui/wip";
import type { ActionCardSpecIntent } from "@botiverse/raft-shared";
import { appLinkDomain, appLinkOpenHref } from "../../utils/appLinkAddress";
import { KEEP_END, KeptEnd } from "../message/CardElements";
import LeavingRaftMark, { opensInNewTabAriaLabel } from "../ui/LeavingRaftMark";
import { useOpensInRaft } from "../../features/webPreview/useOpensInRaft";
import { webLinkProps } from "../../features/webPreview/webLinkRouting";
import Tooltip from "../ui/Tooltip";
import { useActionCardNavigate } from "./ActionCardEntityRef";
import { useIsNavigableTarget } from "./actionCardEntities";
import { ActionCardPlainText, useActionCardMsgText } from "./ActionCardSpecRenderer";
import type { ActionCardRenderedAction, ActionCardRenderedButton } from "./ActionCardSpecRenderer";
import { isActionCardCreateDialogIntent } from "./actionCardIntentFlows";
import type { ActionCardCreateDialogIntent } from "./actionCardIntentFlows";
import { actionCardReload, actionCardUnrunnableOpensInWeb } from "./actionCardSpecRead";
import { QuestionSubmittedUndo } from "./QuestionSubmittedUndo";
import { useMessageWebHref } from "./useMessageWebHref";

/**
 * What a press started and is still running, and what its button says
 * meanwhile. `buttonId` null: a request the seat flow runs on its own (every
 * changing button shows it).
 */
export interface BusyAction {
  buttonId: string | null;
  label: "actionCard.busy.working" | "actionCard.busy.checking" | "actionCard.busy.reconfirming";
}

export interface ButtonContext {
  canMutate: boolean;
  needsReconfirmation: boolean;
  busyAction: BusyAction | null;
  describedBy: string | undefined;
  execute: (buttonId: string) => Promise<void>;
  reconfirm: (buttonId: string) => Promise<void>;
  openConfirm: (confirmId: string) => void;
  openForm: (formId: string) => void;
  openIntent: (intent: ActionCardSpecIntent, gate: string | undefined, buttonId: string) => void;
  /** The create dialog this card's type opens (useActionCardCreateDialog); null: none. */
  createIntent: ActionCardCreateDialogIntent | null;
  /** Whether an `open` of this intent has a page of the card's own type to open (invite_external, the batch's). */
  intentAvailable: (intent: ActionCardSpecIntent) => boolean;
  /**
   * An `open` of this intent has nothing to open on this card (mcp_account_connect: no App or Agent on the card): it
   * is drawn as the button this build can't run, Open in web (on the web Reload), as strip draws an unknown one.
   */
  intentFallsBack: (intent: ActionCardSpecIntent) => boolean;
  /** The dialog of the card's permission-granting action (useActionCardNativeConfirm); null: none. */
  openNativeConfirm: (() => void) | null;
  /** The sender's own feedback ticket (feedback_ticket); null: no link. */
  feedbackTicketPath: string | null;
  messageId: string;
  channelId: string;
  /** A `close` press (useActionCardSpecClose): waits for its Undo, then ends the card. */
  close: (buttonId: string) => void;
  /** The close Button whose press waits for its Undo ("Closed · Undo" in its place); null: none. */
  closeWaitingId: string | null;
  undoClose: () => void;
  /** The card: Undo takes focus when focus was in it. */
  cardRef: RefObject<HTMLDivElement | null>;
}


// Primary is the ink-edged default style: the screen's one pink button stays
// the composer's Send.
const BUTTON_VARIANT = { primary: "outline", secondary: "outline", destructive: "danger" } as const;

/**
 * One spec Button: raft-ui Button at the card's `md` size, its label on one
 * line (the full label in a tooltip when it is cut). What it does follows its
 * action; a button that would change the card is disabled while the viewer
 * cannot operate it, while the card is frozen or busy. With the web's
 * capabilities (card.v1, confirm.v1, form.v1, every field and the intents in
 * WEB_ACTION_CARD_SPEC_CAPABILITIES) strip leaves execute, open_form,
 * navigate, close, open_web and an `open` of one of those intents. A close
 * pressed shows "Closed · Undo" in its place while it waits. Connect my account
 * (`open` mcp_account_connect) is the viewer's own, not the card's: anyone who
 * sees the card may press it, it never changes the card, so neither who may act
 * on the card nor its state (frozen, to confirm again) turns it off.
 */
export function ActionCardSpecButton({ id, button, context }: { id: string; button: ActionCardRenderedButton; context: ButtonContext }) {
  const { formatMessage } = useIntl();
  const labelRef = useRef<HTMLSpanElement>(null);
  // Focus comes back to a close after its Undo.
  const pressRef = useRef<HTMLButtonElement>(null);
  const truncated = useTruncated(labelRef);
  const navigate = useActionCardNavigate();
  const fallsBack = button.action.kind === "open" && context.intentFallsBack(button.action.intent);
  const action: ActionCardRenderedAction = fallsBack ? { kind: "open_web" } : button.action;
  const target = action.kind === "navigate" && "target" in action ? action.target : null;
  const targetNavigable = useIsNavigableTarget(target);
  const webHref = useMessageWebHref(context.messageId, context.channelId);
  // A link's button is a web link like a message's (`webLinkProps`, the one link decision, #proj-workspace:#506): where
  // a plain click opens it in Raft (an installed App's, or How web links open says In Raft) it takes no ↗.
  const linkRef = useRef<HTMLAnchorElement>(null);
  const linkUrl = action.kind === "navigate" && "url" in action ? appLinkOpenHref(action.url) : null;
  const inRaft = useOpensInRaft(linkUrl, linkRef);
  // The sender's ticket is a link; every other open runs a flow that changes the card.
  const ticket = action.kind === "open" && action.intent === "feedback_ticket";
  // Connect my account: the viewer's own account, for anyone who sees the card; the card is not changed by it.
  // The viewer's own press, whoever may operate the card: Connect my account, and a done external agent card's Cancel
  // login (schemaVersion 14), which the server draws for every viewer and decides who may.
  const viewersOwn = action.kind === "open" && (action.intent === "mcp_account_connect" || action.intent === "cancel_external_agent_login");
  const mutating = action.kind === "execute" || action.kind === "open_form" || (action.kind === "open" && !ticket && !viewersOwn) || action.kind === "close";
  // A card that needs confirming again turns its action into Confirm Again; a close waits, off, until it is confirmed.
  const reconfirms = mutating && action.kind !== "close" && context.needsReconfirmation;
  // A button this build can't run, on the web: Reload, never a link to this same message (Q8: actionCardUnrunnableOpensInWeb).
  const reloads = action.kind === "open_web" && !actionCardUnrunnableOpensInWeb();
  const specLabel = useActionCardMsgText(button.label);
  if (action.kind === "close" && context.closeWaitingId === id) {
    return <QuestionSubmittedUndo said="closed" onUndo={context.undoClose} scope={context.cardRef} returnFocus={pressRef} className="max-w-full" />;
  }
  // The pressed button says what it is doing while it waits (DS Button, Loading).
  const busyAction = context.busyAction;
  const pressedBusy = (mutating || viewersOwn) && busyAction !== null && (busyAction.buttonId === null || busyAction.buttonId === id);
  const label = pressedBusy
    ? formatMessage({ id: busyAction.label })
    : reloads ? formatMessage({ id: "actionCard.reloadToRun.button" }) : reconfirms ? formatMessage({ id: "actionCard.reconfirm" }) : specLabel;
  const reasonId = button.disabledReason ? `${context.describedBy ?? `action-card-${context.messageId}`}-${id}-reason` : undefined;
  const reloadNoteId = reloads && !button.disabledReason ? `action-card-${context.messageId}-${id}-reload` : undefined;
  const describedBy = [mutating ? context.describedBy : undefined, reasonId, reloadNoteId].filter(Boolean).join(" ") || undefined;
  const common = {
    type: "button" as const,
    size: "md" as const,
    variant: BUTTON_VARIANT[button.emphasis],
    className: "max-w-full",
    "aria-describedby": describedBy,
    "data-action-card-button": action.kind,
    "data-action-card-emphasis": button.emphasis,
  };
  const labelSpan = <span ref={labelRef} className="min-w-0 truncate" data-action-card-button-label="">{label}</span>;

  let control: ReactElement;
  let controlDisabled: boolean;
  // Links: a public URL outside Raft, or on desktop "Open in web": strip's button this build cannot run.
  const url = action.kind === "navigate" && "url" in action ? action.url : null;
  if (ticket) {
    // The sender's ticket in Settings, through the app (shown only with a path: the frame hides it otherwise).
    const path = context.feedbackTicketPath;
    controlDisabled = Boolean(button.disabledReason) || path === null;
    control = controlDisabled || path === null
      ? <Button {...common} disabled>{labelSpan}</Button>
      : <Button {...common} nativeButton={false} role="link" render={<Link to={path} />}>{labelSpan}</Button>;
  } else if (reloads) {
    controlDisabled = Boolean(button.disabledReason);
    control = <Button {...common} disabled={controlDisabled} onClick={actionCardReload.page} data-action-card-reload="">{labelSpan}</Button>;
  } else if (url !== null || action.kind === "open_web") {
    const href = url !== null ? appLinkOpenHref(url) : webHref;
    const domain = url !== null ? appLinkDomain(url) : null;
    const linkName = domain ? `${label} ${domain}` : label;
    controlDisabled = Boolean(button.disabledReason) || href === null;
    control = controlDisabled || href === null ? (
      <Button {...common} disabled>{labelSpan}</Button>
    ) : (
      <Button {...common} nativeButton={false} role="link" render={<a ref={linkRef} href={href} target="_blank" rel="noopener noreferrer" {...webLinkProps} aria-label={inRaft ? linkName : opensInNewTabAriaLabel(formatMessage, linkName)} />}>
        {labelSpan}
        {/* Where it goes, after the label, as link previews show it: the end of the host is never cut. On a button wider than the card the host gives way first; the label and the arrow keep (button.md). */}
        {domain ? <span className={`max-w-32 min-w-0 shrink-[1000] font-sans text-footnote font-normal text-foreground-muted ${KEEP_END}`} data-action-card-button-domain=""><KeptEnd text={domain} /></span> : null}
        {inRaft ? null : <LeavingRaftMark data-icon="inline-end" />}
      </Button>
    );
  } else {
    let onClick: (() => void) | undefined;
    let disabled = Boolean(button.disabledReason);
    switch (action.kind) {
      // Dispatch: on a card whose action grants permissions, every press that would run it opens that
      // action's own dialog, by the card's action key, never the generic confirm or a bare execute (the
      // rule, for this and every future such action: useActionCardNativeConfirm).
      case "execute": {
        const confirmId = action.confirm;
        disabled ||= !context.canMutate;
        onClick = reconfirms
          ? () => void context.reconfirm(id)
          : context.openNativeConfirm ?? (confirmId !== undefined ? () => context.openConfirm(confirmId) : () => void context.execute(id));
        break;
      }
      case "open_form": {
        const formId = action.form;
        disabled ||= !context.canMutate;
        onClick = reconfirms ? () => void context.reconfirm(id) : context.openNativeConfirm ?? (() => context.openForm(formId));
        break;
      }
      case "navigate":
        disabled ||= !target || !targetNavigable;
        onClick = target ? () => navigate.toTarget(target) : undefined;
        break;
      case "open": {
        const { intent, gate } = action;
        // A create dialog prefills from the card's action: a card of another type has nothing to open it with.
        // The viewer's own waits only for a press already running.
        disabled ||= viewersOwn
          ? busyAction !== null
          : !context.canMutate || (isActionCardCreateDialogIntent(intent) && intent !== context.createIntent) || !context.intentAvailable(intent);
        onClick = reconfirms ? () => void context.reconfirm(id) : () => context.openIntent(intent, gate, id);
        break;
      }
      case "close":
        disabled ||= !context.canMutate || context.needsReconfirmation;
        onClick = () => context.close(id);
        break;
      default:
        disabled = true;
    }
    controlDisabled = disabled;
    control = (
      <Button {...common} ref={pressRef} disabled={disabled} loading={pressedBusy} data-action-card-busy={pressedBusy ? "" : undefined} onClick={onClick}>
        {labelSpan}
      </Button>
    );
  }

  return (
    <>
      {button.disabledReason ? (
        // The sender's words, not helper text Raft can give a reason for: a note-tier line where the actions note goes.
        <Text.Sans render={<div />} size="small" variant="note" id={reasonId} className="min-w-0 basis-full text-footnote"><ActionCardPlainText value={button.disabledReason} /></Text.Sans>
      ) : null}
      {reloadNoteId ? <MessageActionCardActionsNote id={reloadNoteId}>{helperText(formatMessage({ id: "actionCard.reloadToRun.note" }), { why: "recovery", about: "action card" })}</MessageActionCardActionsNote> : null}
      {/* A disabled native button gets no pointer events, so its tooltip hangs on a wrapper. */}
      <Tooltip content={label} disabled={!truncated}>
        {controlDisabled ? <span className="inline-flex max-w-full" data-action-card-button-tooltip="">{control}</span> : control}
      </Tooltip>
    </>
  );
}
