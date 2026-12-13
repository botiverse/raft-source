import { useCallback, useRef } from "react";
import type { ReactNode } from "react";
import { useIntl } from "react-intl";
import { Text, TextLink, helperText } from "@botiverse/raft-ui";
import { MessageInput } from "../../features/composer/MessageInput";
import { ComposerSendKeyHintShownContext, MOD_ENTER_SEND_SHORTCUT, useComposerSendKey } from "../../features/composer/composerSendKey";
import { preventToolbarButtonPointerDownBlur } from "../../features/composer/composerPointerHandlers";
import type { MessageEditSession } from "../../store/messageEditStore";
import { formatShortcut } from "../../utils/keyboardShortcuts";
import { useMessageEditor } from "./useMessageEditor";

/**
 * A desktop's edit of your own message (#proj-chat:#55, design 2b): the row's
 * text turns into the real composer, filled in; Enter saves, Esc cancels, as
 * when sending. Under it one quiet line says so, its 取消 and 保存 clickable
 * for a mouse ("Esc to cancel · Enter to save"); a press on them leaves focus
 * in the box, as the send button's does, so Esc still cancels after a refused
 * save. The conflict notice, when another device changed it, is under that.
 */
export function InlineMessageEditor({ session }: { session: MessageEditSession }) {
  const { formatMessage } = useIntl();
  const { inputKey, inputProps, notice, cancel } = useMessageEditor(session);
  const sendKey = useComposerSendKey();
  const boxRef = useRef<HTMLDivElement>(null);
  // Save as Enter does: the composer's own submit, so its checks and refusal line apply.
  const save = useCallback(() => {
    boxRef.current?.querySelector("form")?.requestSubmit();
  }, []);
  const saveKey = sendKey === "mod_enter" ? formatShortcut(MOD_ENTER_SEND_SHORTCUT, undefined, formatMessage) : "Enter";
  const hint = formatMessage({ id: "message.edit.hint" }, {
    saveKey,
    cancel: (chunks: ReactNode[]) => (
      <TextLink key="cancel" type="button" onPointerDown={preventToolbarButtonPointerDownBlur} onClick={cancel} data-testid={`message-edit-hint-cancel-${session.messageId}`}>{chunks}</TextLink>
    ),
    save: (chunks: ReactNode[]) => (
      <TextLink key="save" type="button" onPointerDown={preventToolbarButtonPointerDownBlur} onClick={save} disabled={inputProps.submitDisabled} data-testid={`message-edit-hint-save-${session.messageId}`}>{chunks}</TextLink>
    ),
  });
  return (
    <div className="my-1 flex flex-col gap-2" data-message-editor="" data-testid={`message-edit-inline-${session.messageId}`}>
      <div ref={boxRef} className="flex flex-col gap-1">
        {/* The line below names the save key: no second "⌘Enter to send" hint in the box. */}
        <ComposerSendKeyHintShownContext value={false}>
          <MessageInput key={inputKey} channelName="" {...inputProps} />
        </ComposerSendKeyHintShownContext>
        <Text.Sans size="caption" variant="muted" data-testid={`message-edit-hint-${session.messageId}`}>
          {helperText(hint, { why: "recovery", about: "message edit" })}
        </Text.Sans>
      </div>
      {notice}
    </div>
  );
}
