// An agent's agent:create_external card (#raft-architecture:#63), the frame's part of it. Its spec's Create agent is
// the card's execute (schemaVersion 15: the card as proposed, the generic execute path). Its secondary, Edit or sign
// in myself (`open` create_external_agent, schemaVersion 13), opens the external agent dialog prefilled from the card
// (CreateExternalAgentFromCardDialog), which confirms through the card's own route; the answer is the card as the
// server now has it, applied at once. Everything else the card shows is its spec's: the consent line, the channels
// and, once done, the agent, its channels and where its login stands (with why the proposer's claim was
// refused, when the server recorded one: the shared builder's `loginRefusal` line).
//
// Once done, while the login handed to the proposer waits, the server draws Cancel login in the card's result
// (`open` cancel_external_agent_login, schemaVersion 14, #18647): the web never draws it by card type. Pressed, it asks
// first, then cancels by the card (POST /actions/:messageId/external-agent-login/cancel); who may is the server's to
// say. A 200 needs nothing more: the server pushes the card redrawn. A refusal reads in the person's words.
import { useCallback, useState } from "react";
import { useIntl } from "react-intl";
import type { ComponentProps, ReactNode } from "react";
import type { ActionCardMetadata } from "@botiverse/raft-shared";
import { deferredDialog } from "../../boot/deferredUi";
import ConfirmDialog from "../ConfirmDialog";
import { cancelExternalAgentLogin, externalAgentLoginCancelErrorText } from "../../features/agent/externalAgentCard";
import { useAgentStore } from "../../store/agentStore";
import type { CreateExternalAgentFromCardDialog as CreateExternalAgentFromCardDialogComponent } from "../../features/agent/CreateExternalAgentFromCardDialog";
import type { ActionCardMutationResponse } from "./actionCardCommon";
import type { ActionCardDialogFunnel } from "./actionCardIntentFlows";

// Opened from a card on a click: out of the first download (boot/deferredUi).
const CreateExternalAgentFromCardDialog = deferredDialog<ComponentProps<typeof CreateExternalAgentFromCardDialogComponent>>(() => import("../../features/agent/CreateExternalAgentFromCardDialog")
  .then((module) => ({ default: module.CreateExternalAgentFromCardDialog })));

export interface CreateExternalAgentCard {
  /** Whether the card is an agent:create_external card: the spec's `open` create_external_agent has something to open. */
  available: boolean;
  open: () => void;
  /** Whether the card is a done agent:create_external card: the result's Cancel login has a login to cancel. */
  cancelLoginAvailable: boolean;
  /** The result's Cancel login: asks, then cancels. */
  cancelLogin: () => void;
  /** The dialog, while it is open. */
  dialog: ReactNode;
}

export function useCreateExternalAgentCard({ messageId, metadata, dialogFunnel, applyMutation, setError }: {
  messageId: string;
  metadata: ActionCardMetadata;
  dialogFunnel: ActionCardDialogFunnel;
  applyMutation: (mutation: ActionCardMutationResponse) => void;
  setError: (error: string | null) => void;
}): CreateExternalAgentCard {
  const { formatMessage } = useIntl();
  const action = metadata.action.type === "agent:create_external" ? metadata.action : null;
  const result = action && metadata.state === "executed" && metadata.result?.kind === "external-agent" ? metadata.result : null;
  const [isOpen, setIsOpen] = useState(false);
  const [askCancel, setAskCancel] = useState(false);
  const proposerId = metadata.requesterAgentId ?? null;
  const proposerName = useAgentStore((state) => (proposerId ? state.agents.find((agent) => agent.id === proposerId)?.name ?? null : null));

  const open = useCallback(() => {
    if (!action) return;
    setError(null);
    // Funnel: sent before the dialog opens, so a stuck dialog doesn't lose the signal.
    dialogFunnel.open();
    setIsOpen(true);
  }, [action, dialogFunnel, setError]);
  const close = useCallback(() => {
    dialogFunnel.close();
    setIsOpen(false);
  }, [dialogFunnel]);
  const confirmed = useCallback((out: ActionCardMutationResponse) => {
    if (out.metadata?.state === "executed") dialogFunnel.succeeded();
    applyMutation(out);
  }, [applyMutation, dialogFunnel]);

  const cancelLogin = useCallback(() => {
    if (!result) return;
    setError(null);
    setAskCancel(true);
  }, [result, setError]);
  const closeCancel = useCallback(() => setAskCancel(false), []);
  const confirmCancel = useCallback(async () => {
    try {
      // 200 (cancelled, or already): the server pushes the card with its login cancelled.
      await cancelExternalAgentLogin({ messageId });
    } catch (err) {
      setError(formatMessage({ id: externalAgentLoginCancelErrorText(err) }));
    }
  }, [formatMessage, messageId, setError]);

  const cancelDialog = result && askCancel ? (
    <ConfirmDialog
      title={formatMessage({ id: "agent.externalCard.cancelLogin.title" })}
      message={formatMessage({ id: "agent.externalCard.cancelLogin.message" }, {
        agent: proposerName ? `@${proposerName}` : formatMessage({ id: "agent.externalCard.proposerFallback" }),
        name: `@${result.name}`,
      })}
      confirmLabel={formatMessage({ id: "agent.externalCard.cancelLogin" })}
      cancelLabel={formatMessage({ id: "agent.externalCard.cancelLogin.keep" })}
      confirmVariant="danger"
      confirmTestId="external-agent-cancel-login-confirm"
      onConfirm={confirmCancel}
      onClose={closeCancel}
    />
  ) : null;

  const dialog = action && isOpen ? (
    <CreateExternalAgentFromCardDialog
      messageId={messageId}
      metadata={metadata}
      action={action}
      onClose={close}
      onConfirmed={confirmed}
      onSubmitStart={dialogFunnel.submitStart}
      onSubmitError={dialogFunnel.submitError}
    />
  ) : null;

  return { available: action !== null, open, cancelLoginAvailable: result !== null, cancelLogin, dialog: <>{dialog}{cancelDialog}</> };
}
