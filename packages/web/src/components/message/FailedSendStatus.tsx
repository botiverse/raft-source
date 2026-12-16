import { useCallback, useId } from "react";
import { useIntl } from "react-intl";
import { AlertTriangle } from "lucide-react";
import { Button } from "@botiverse/raft-ui";
import type { Message } from "../../store/messageStore";
import { deleteFailedSend, retryFailedSend } from "../../features/composer/failedSendRetry";
import { requestComposerFocus } from "./composerFocusRequest";

/**
 * Under a message whose send failed (#customer-support:#276): "Not sent", the
 * server's reason when it gave one, and Retry / Delete as status-line actions
 * (Button size="compact", Raft Design System › Button). The row keeps its place
 * in the list; the composer is free for the next message.
 */
export function FailedSendStatus({ message }: { message: Message }) {
  const { formatMessage } = useIntl();
  const statusId = useId();
  // Either action takes these buttons away: focus goes to the conversation's composer, not to the document.
  const retry = useCallback(() => {
    requestComposerFocus(message.channelId, "user");
    void retryFailedSend(message);
  }, [message]);
  const remove = useCallback(() => {
    requestComposerFocus(message.channelId, "user");
    deleteFailedSend(message);
  }, [message]);
  if (!message.sendFailure) return null;
  const notSent = formatMessage({ id: "message.composer.failedSendNotSent" });
  // 503 primary_unavailable: it may have landed, so "unconfirmed"; Retry is safe (same randomId).
  const reason = message.sendFailure.reason
    ?? (message.sendFailure.unconfirmed ? formatMessage({ id: "app.serviceNotice.writeUnconfirmed" }) : null);
  return (
    <div
      className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1"
      data-testid={`message-send-failed-${message.id}`}
      data-message-affordance="send-failed"
    >
      <span id={statusId} role="status" className="flex min-w-0 items-center gap-1 font-mono text-mono-meta text-danger-strong">
        <AlertTriangle size={12} aria-hidden className="shrink-0" />
        <span className="shrink-0">{notSent}</span>
        {reason ? <span className="min-w-0 break-words">{reason}</span> : null}
      </span>
      {/* One group: when the line is too narrow, both actions wrap together. */}
      <span className="flex shrink-0 items-center gap-1">
        <Button variant="outline" size="compact" onClick={retry} aria-describedby={statusId} data-testid="message-send-failed-retry">
          {formatMessage({ id: "statusLine.retry" })}
        </Button>
        <Button variant="ghost" size="compact" onClick={remove} aria-describedby={statusId} data-testid="message-send-failed-delete">
          {formatMessage({ id: "message.composer.failedSendDelete" })}
        </Button>
      </span>
    </div>
  );
}
