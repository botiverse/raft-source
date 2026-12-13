import { useCallback, useEffect, useState } from "react";
import { useIntl } from "react-intl";
import { DialogDescription, RadioGroup, RadioGroupItem, helperText, useToast } from "@botiverse/raft-ui";
import ConfirmDialog from "../ConfirmDialog";
import type { Message } from "../../store/messageStore";
import { mutableUntilOf, mutationWindowMinutes } from "./messageMutation";
import { startMessageDelete } from "./messageDeleteUndo";
import type { MessageDeleteScope } from "./messageDeleteUndo";

const MAX_TIMEOUT_MS = 2 ** 31 - 1;

/**
 * Delete a message (#proj-chat:#55, #65; design 编辑与删除消息 c, v8+):
 *
 * - Your own message within its window (`forEveryone`): "Delete this
 *   message?" with a choice, Delete for everyone (chosen first: within two
 *   minutes of sending, people mostly want it back) or Delete for me; the text
 *   under the choice says what the chosen one does.
 * - Anyone else's message, or yours past its window: only Delete for me, no
 *   choice (one radio is no choice): "Delete this message for you only?".
 *
 * The choice is live (Artea c_b5edd883): when the message's window closes
 * while the dialog is open, Delete for everyone turns off on the spot, says
 * "Past 2 minutes", and Delete for me is chosen. The refusal toast is then
 * left for a clock that is off or a request that arrives late.
 *
 * Focus starts on Cancel, so Enter right after it opens doesn't delete. The
 * confirm closes the dialog at once: what follows (the row changing, the
 * Undo toast, the request after it, a refusal's toast) is messageDeleteUndo.ts.
 */
export function DeleteMessageDialog({
  message,
  senderName,
  forEveryone,
  onClose,
}: {
  message: Message;
  /** The name others will see in the notice line ("{name} deleted a message"). */
  senderName: string;
  /** Delete for everyone is offered: your own message, within its window when the menu opened. */
  forEveryone: boolean;
  onClose: () => void;
}) {
  const { formatMessage } = useIntl();
  const toast = useToast();
  const until = mutableUntilOf(message);
  const closesAtMs = until ? Date.parse(until) : null;
  const [windowClosed, setWindowClosed] = useState(() => closesAtMs !== null && closesAtMs <= Date.now());
  const [pickedScope, setPickedScope] = useState<MessageDeleteScope>(forEveryone ? "everyone" : "me");
  // Once the window closes only "for me" is left, whatever was picked.
  const scope: MessageDeleteScope = windowClosed ? "me" : pickedScope;
  const handleScopeChange = useCallback((value: string) => setPickedScope(value === "me" ? "me" : "everyone"), []);
  useEffect(() => {
    if (!forEveryone || windowClosed || closesAtMs === null) return;
    const delayMs = Math.max(0, closesAtMs - Date.now());
    // setTimeout runs a delay past its 32-bit limit (~24.8 days) at once; a window that far off won't close while the dialog is open.
    if (delayMs > MAX_TIMEOUT_MS) return;
    const timer = setTimeout(() => setWindowClosed(true), delayMs);
    return () => clearTimeout(timer);
  }, [forEveryone, closesAtMs, windowClosed]);

  const handleConfirm = useCallback(() => {
    startMessageDelete(message, scope, { toast, formatMessage });
  }, [formatMessage, message, scope, toast]);

  const everyoneBody = formatMessage({ id: "message.delete.confirmBody" }, { name: senderName });

  if (!forEveryone) {
    // One way to delete: for me only.
    return (
      <ConfirmDialog
        title={formatMessage({ id: "message.delete.forMeTitle" })}
        message={formatMessage({ id: "message.delete.forMeBody" })}
        confirmLabel={formatMessage({ id: "message.delete.deleteAction" })}
        // Red, as for everyone (DS Button › Which color: warning is for an
        // interruption one can reverse; once its Undo toast is gone a delete
        // for me can't be).
        confirmVariant="danger"
        confirmTestId={`message-delete-confirm-${message.id}`}
        initialFocus="cancel"
        onConfirm={handleConfirm}
        onClose={onClose}
      />
    );
  }

  return (
    <ConfirmDialog
      title={formatMessage({ id: "message.delete.chooseTitle" })}
      maxWidthClass="max-w-md"
      plainMessage
      message={(
        <div className="stack-y-3" data-testid={`message-delete-dialog-${message.id}`}>
          <RadioGroup
            value={scope}
            onValueChange={handleScopeChange}
            aria-label={formatMessage({ id: "message.delete.chooseTitle" })}
            className="gap-0"
          >
            {/* DS Radio rows: 44 tall, the whole row clicks; label 15/20 600. */}
            {(["everyone", "me"] as const).map((value) => {
              const off = value === "everyone" && windowClosed;
              return (
                <label key={value} className={`flex min-h-11 items-center gap-3 py-2 ${off ? "cursor-not-allowed" : ""}`}>
                  <RadioGroupItem value={value} disabled={off} className="shrink-0" data-testid={`message-delete-scope-${value}`} />
                  <span className={`text-subhead font-semibold ${off ? "text-foreground-disabled" : "text-foreground"}`}>
                    {formatMessage({ id: value === "everyone" ? "message.delete.scopeEveryone" : "message.delete.scopeMe" })}
                  </span>
                  {off ? (
                    <span className="text-footnote text-foreground-disabled" data-testid="message-delete-scope-everyone-closed">
                      {formatMessage({ id: "message.delete.scopeEveryoneClosed" }, { minutes: mutationWindowMinutes(message) ?? 2 })}
                    </span>
                  ) : null}
                </label>
              );
            })}
          </RadioGroup>
          {/* What the chosen way does: who sees what, and what can't be taken back. */}
          {/* The same helper text slot for both, so the dialog doesn't change shape as the choice does. */}
          <DialogDescription aria-live="polite" data-testid="message-delete-scope-body">
            {helperText(scope === "everyone" ? everyoneBody : formatMessage({ id: "message.delete.scopeMeBody" }), { why: "consequence", about: "deleted message" })}
          </DialogDescription>
        </div>
      )}
      confirmLabel={formatMessage({ id: "message.delete.deleteAction" })}
      // Red for both ways (DS Button › Which color): neither can be taken back once its Undo toast is gone.
      confirmVariant="danger"
      confirmTestId={`message-delete-confirm-${message.id}`}
      initialFocus="cancel"
      onConfirm={handleConfirm}
      onClose={onClose}
    />
  );
}
