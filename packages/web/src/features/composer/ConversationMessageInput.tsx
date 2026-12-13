import { useIntl } from "react-intl";
import { ComposerIconButton } from "@botiverse/raft-ui";
import { Pencil, X } from "lucide-react";
import { useMessageEditor } from "../../components/message/useMessageEditor";
import { useMessageEditStore } from "../../store/messageEditStore";
import type { MessageEditSession } from "../../store/messageEditStore";
import { MessageInput } from "./MessageInput";
import type { MessageInputProps } from "./MessageInput";

/**
 * A conversation's own composer (channel, DM, thread). On a phone, while your
 * message in this conversation is being edited (#proj-chat:#55, design 2b),
 * that edit's box takes its place: "Editing" and the original text above it,
 * × to cancel. The composer itself stays mounted, hidden, so its draft,
 * uploads, mentions and quotes are as they were when the edit closes.
 */
export function ConversationMessageInput(props: MessageInputProps) {
  const phoneEdit = useMessageEditStore((state) => (
    state.session?.surface === "composer" && state.session.composerKey === props.channelId ? state.session : null
  ));
  return (
    <>
      {phoneEdit ? <PhoneMessageEdit session={phoneEdit} channelName={props.channelName} /> : null}
      {/* `contents`: no box of its own, so the composer lays out as it would unwrapped. */}
      <div hidden={!!phoneEdit} className={phoneEdit ? undefined : "contents"}>
        <MessageInput {...props} />
      </div>
    </>
  );
}

function PhoneMessageEdit({ session, channelName }: { session: MessageEditSession; channelName: string }) {
  const { formatMessage } = useIntl();
  const { inputKey, inputProps, notice, cancel } = useMessageEditor(session);
  const bar = (
    <div className="flex min-w-0 items-center gap-2 ps-1" data-testid="message-edit-bar">
      <Pencil size={16} aria-hidden className="shrink-0" />
      <div className="min-w-0 flex-1 text-caption">
        <div className="font-semibold">{formatMessage({ id: "message.edit.editing" })}</div>
        <div className="truncate">{session.openedText}</div>
      </div>
      <ComposerIconButton
        onClick={cancel}
        aria-label={formatMessage({ id: "message.edit.cancel" })}
        data-testid="message-edit-cancel"
      >
        <X size={18} />
      </ComposerIconButton>
    </div>
  );
  return (
    <>
      {notice}
      <MessageInput key={inputKey} channelName={channelName} {...inputProps} accessoryRow={bar} />
    </>
  );
}
