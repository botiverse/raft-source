import { useCallback, useEffect, useMemo, useRef } from "react";
import type { ReactNode } from "react";
import { useIntl } from "react-intl";
import { Banner, BannerAction, BannerTitle, Button, useToast } from "@botiverse/raft-ui";
import { ComposerSendRefusal } from "../../features/composer/composerSendRefusal";
import {
  currentMessageEdit,
  endMessageEdit,
  handEditToComposer,
  messageEditText,
  replaceMessageEditText,
  updateMessageEdit,
} from "../../store/messageEditStore";
import type { MessageEditSession } from "../../store/messageEditStore";
import type { MessageMention } from "../../store/messageStore";
import { applyLocalMessagePatch, subscribeMessageUpdated } from "../../store/messageUpdatedApply";
import { copyTextToClipboard } from "../../utils/selectMarkdown";
import { isRetractedMessage } from "./delegatedMessage";
import { bodyRevisionOf } from "./messageMutation";
import { beginMessageEdit, MESSAGE_EDIT_LIMIT, MessageMutationError, saveMessageEdit } from "./messageMutationClient";
import type { MessageBodySnapshot } from "./messageMutationClient";

/** What the edit box (a MessageInput on the edit's own draft key) is given, and the notice under it. */
export interface MessageEditorView {
  /** Changes when the box's text is replaced from outside, so the composer re-reads its draft. */
  inputKey: string;
  inputProps: {
    channelId: string;
    mentionChannelId: string;
    variant: "compact";
    onSendOverride: (content: string, mentions: MessageMention[]) => Promise<void>;
    onEscape: () => void;
    submitDisabled: boolean;
    submitDisabledReason: string;
    submitLabelOverride: string;
    submitTitleOverride: string;
    placeholder: string;
    autoFocus: true;
    autoFocusMode: "always";
    asTaskShortcutDisabled: true;
    showTaskButton: false;
  };
  notice: ReactNode;
  /** Close this edit, its text dropped (Esc, the phone's ×). */
  cancel: () => void;
}

function isNewer(revision: string, than: string): boolean {
  return BigInt(revision) > BigInt(than);
}

/**
 * The text to keep when an edit ends during or after a save: what was typed
 * into the box after the send emptied it, else the text that was sent.
 */
function latestText(open: MessageEditSession, sent: string | null): string {
  const typed = messageEditText(open);
  return typed.trim() || sent === null ? typed : sent;
}

/**
 * Editing your own message (#proj-chat:#55, design 2b), for the box in the
 * row (desktop) and in the bottom composer (phone) alike:
 *
 * - Opening reads the server's copy and revision (Save waits for it). If its
 *   text differs from what was shown: untouched, the box takes it silently;
 *   already changed, the conflict notice shows.
 * - Saving sends the revision it was made from. A refusal either keeps the box
 *   (another device's edit: the conflict notice; too fast; a failure) or ends
 *   the edit: past the window, at the edit limit, or deleted elsewhere, changed
 *   text goes to the bottom composer as a new message's draft with a notice;
 *   no longer allowed to post, a toast (with Copy when the box was changed,
 *   at a save or while opening); not editable, a toast. Text typed while the
 *   save was on its way is what's kept, not the text that was sent.
 * - A save that lands (its answer, or the echo of one whose answer was lost)
 *   closes the box unless text was typed after it was tried: that text stays,
 *   made from the saved revision.
 * - Another device's edit arriving while open shows the conflict notice at
 *   once; its delete ends the edit as above.
 */
export function useMessageEditor(session: MessageEditSession): MessageEditorView {
  const { formatMessage } = useIntl();
  const toast = useToast();
  // oxlint-disable-next-line react-doctor/no-event-handler -- The effects below are the edit's lifetime, not a handler: opening reads the server's copy once per edit, and the subscription hears other devices while it is open.
  const { edit, messageId, channelId } = session;
  // The text a save is sending: the box's draft is already cleared while it is on its way.
  const sendingRef = useRef<string | null>(null);
  // The last save tried: a retry of the same text from the same revision is the same attempt and
  // keeps its requestId, so a save that committed but whose answer was lost is answered again.
  const attemptRef = useRef<{ edit: number; revision: string; content: string; requestId: string } | null>(null);

  /**
   * End the edit, the person's changes kept as a new message's draft under
   * `notice` (2b). Text left as it opened isn't worth a draft: the edit just
   * closes, with `untouched` said in a toast when there is something to say.
   */
  const endKeepingText = useCallback((open: MessageEditSession, text: string, notice: string, untouched: string | null) => {
    if (text.trim() && text !== open.openedText) {
      handEditToComposer(edit, text, notice);
      return;
    }
    endMessageEdit(edit);
    if (untouched) toast.warning(untouched);
  }, [edit, toast]);

  /**
   * `saved` is in the message now (our save, answered or echoed). A box still
   * holding that text, or emptied by the send and left so, is done and closes.
   * Text typed after the save was tried stays in the box, made from `saved`
   * (its next Save sends that revision); no conflict, the change was ours.
   */
  const keepEditingAfterSaved = useCallback((open: MessageEditSession, saved: MessageBodySnapshot) => {
    const text = messageEditText(open);
    if (!text.trim() || text === saved.content) {
      endMessageEdit(edit);
      return;
    }
    const conflict = open.conflict && isNewer(open.conflict.bodyRevision, saved.bodyRevision) ? open.conflict : null;
    updateMessageEdit(edit, { base: saved, conflict });
  }, [edit]);

  /**
   * A refusal that ends the edit; returns false when the box stays (the caller
   * words it). `atOpen`: the refusal answered opening the edit (GET), not a save.
   */
  const endOnRefusal = useCallback((error: unknown, text: string, atOpen = false): boolean => {
    const refusal = error instanceof MessageMutationError ? error.refusal : "unknown";
    const open = currentMessageEdit(edit);
    if (!open) return true;
    const unavailable = formatMessage({ id: "message.edit.unavailable" });
    switch (refusal) {
      case "message_mutation_window_expired":
        endKeepingText(open, text, formatMessage({ id: "message.edit.expired" }, { minutes: open.windowMinutes }), unavailable);
        return true;
      case "edit_limit_reached":
        endKeepingText(open, text, formatMessage({ id: "message.edit.limitReached" }, { count: MESSAGE_EDIT_LIMIT }), unavailable);
        return true;
      case "message_deleted":
        endKeepingText(open, text, formatMessage({ id: "message.edit.deletedElsewhere" }), atOpen ? unavailable : null);
        return true;
      case "channel_read_only": {
        endMessageEdit(edit);
        // The composer can't take the text either (no posting here): a toast that can copy it
        // whenever the box was changed, at a save or while opening was still being answered.
        // Left as it opened: only that posting here is closed.
        if (text.trim() && text !== open.openedText) {
          toast.warning(formatMessage({ id: "message.edit.readOnlyUnsaved" }), {
            action: { label: formatMessage({ id: "message.edit.copyText" }), onClick: () => void copyTextToClipboard(text, formatMessage) },
          });
        } else {
          toast.warning(formatMessage({ id: "message.edit.readOnly" }));
        }
        return true;
      }
      case "edit_unavailable":
      case "message_not_found":
      case "assistant_mutation_forbidden":
        endMessageEdit(edit);
        toast.warning(unavailable);
        return true;
      default:
        return false;
    }
  }, [edit, endKeepingText, formatMessage, toast]);

  // Open: the server's copy and revision.
  useEffect(() => {
    let live = true;
    beginMessageEdit(messageId).then((start) => {
      const open = live ? currentMessageEdit(edit) : null;
      if (!open) return;
      const snapshot = { content: start.content, bodyRevision: start.bodyRevision };
      if (start.content === open.openedText) {
        updateMessageEdit(edit, { base: snapshot });
      } else if (messageEditText(open) === open.openedText) {
        updateMessageEdit(edit, { base: snapshot });
        replaceMessageEditText(edit, start.content);
      } else {
        updateMessageEdit(edit, { base: snapshot, conflict: snapshot });
      }
    }, (error: unknown) => {
      const open = live ? currentMessageEdit(edit) : null;
      if (!open || endOnRefusal(error, messageEditText(open), true)) return;
      endMessageEdit(edit);
      toast.error(formatMessage({ id: "message.edit.openFailed" }));
    });
    return () => {
      live = false;
    };
  }, [edit, endOnRefusal, formatMessage, messageId, toast]);

  // Another device's edit or delete while the box is open.
  useEffect(() => subscribeMessageUpdated((patch) => {
    const open = patch.id === messageId ? currentMessageEdit(edit) : null;
    if (!open) return;
    if (isRetractedMessage(patch)) {
      endKeepingText(open, latestText(open, sendingRef.current), formatMessage({ id: "message.edit.deletedElsewhere" }), null);
      return;
    }
    const revision = bodyRevisionOf(patch);
    // Our own save's echo can arrive before its answer: not another device.
    if (open.saving || !revision || !open.base || typeof patch.content !== "string") return;
    // The text of a save whose answer was lost, landed after all. Text and a newer revision
    // can't prove it was our request, but either way the message now says what we tried to save.
    const attempt = attemptRef.current;
    if (attempt?.edit === edit && attempt.content === patch.content && isNewer(revision, attempt.revision)) {
      attemptRef.current = null;
      keepEditingAfterSaved(open, { content: patch.content, bodyRevision: revision });
      return;
    }
    if (isNewer(revision, open.conflict?.bodyRevision ?? open.base.bodyRevision)) {
      updateMessageEdit(edit, { conflict: { content: patch.content, bodyRevision: revision } });
    }
  }), [edit, endKeepingText, formatMessage, keepEditingAfterSaved, messageId]);

  /** Save `content`; throws `ComposerSendRefusal` when the box stays open. */
  const save = useCallback(async (content: string) => {
    const open = currentMessageEdit(edit);
    if (!open?.base || open.saving) throw new ComposerSendRefusal("");
    if (content === open.base.content) {
      endMessageEdit(edit); // Nothing changed: no edit, no "(edited)".
      return;
    }
    sendingRef.current = content;
    const last = attemptRef.current;
    const attempt = last?.edit === edit && last.revision === open.base.bodyRevision && last.content === content
      ? last
      : { edit, revision: open.base.bodyRevision, content, requestId: crypto.randomUUID() };
    attemptRef.current = attempt;
    updateMessageEdit(edit, { saving: true });
    try {
      const result = await saveMessageEdit(messageId, {
        content,
        expectedRevision: open.base.bodyRevision,
        requestId: attempt.requestId,
      });
      applyLocalMessagePatch(
        { id: messageId, channelId, content, editedAt: result.editedAt, bodyRevision: result.bodyRevision } as Parameters<typeof applyLocalMessagePatch>[0],
        { source: "other", expectHit: false },
      );
      attemptRef.current = null;
      // The box was emptied by the send: anything in it now was typed while the save was on its way.
      const after = currentMessageEdit(edit);
      if (after) keepEditingAfterSaved(after, { content, bodyRevision: result.bodyRevision });
    } catch (error) {
      const now = currentMessageEdit(edit);
      if (endOnRefusal(error, now ? latestText(now, content) : content)) return;
      const refusal = error instanceof MessageMutationError ? error : null;
      if (refusal?.refusal === "message_revision_conflict" && refusal.extra.current) {
        updateMessageEdit(edit, { conflict: refusal.extra.current });
        throw new ComposerSendRefusal("");
      }
      if (refusal?.refusal === "rate_limited") {
        throw new ComposerSendRefusal(formatMessage({ id: "message.edit.rateLimited" }, { seconds: refusal.extra.retryAfterSeconds ?? 60 }));
      }
      throw new ComposerSendRefusal(formatMessage({ id: "message.edit.failed" }));
    } finally {
      sendingRef.current = null;
      updateMessageEdit(edit, { saving: false });
    }
  }, [channelId, edit, endOnRefusal, formatMessage, keepEditingAfterSaved, messageId]);

  const onSendOverride = useCallback((content: string) => save(content), [save]);
  const cancel = useCallback(() => endMessageEdit(edit), [edit]);

  const showCurrent = useCallback(() => {
    const open = currentMessageEdit(edit);
    if (!open?.conflict || open.saving) return;
    updateMessageEdit(edit, { base: open.conflict, conflict: null });
    replaceMessageEditText(edit, open.conflict.content);
  }, [edit]);

  const overwrite = useCallback(() => {
    const open = currentMessageEdit(edit);
    if (!open?.conflict || open.saving) return;
    updateMessageEdit(edit, { base: open.conflict, conflict: null });
    save(messageEditText(open)).catch((error: unknown) => {
      if (error instanceof ComposerSendRefusal && error.sentence) toast.warning(error.sentence);
    });
  }, [edit, save, toast]);

  const notice = session.conflict ? (
    <Banner status="warning" size="sm" role="status" data-testid="message-edit-conflict">
      <BannerTitle>{formatMessage({ id: "message.edit.conflict" })}</BannerTitle>
      <BannerAction>
        <Button type="button" variant="ghost" size="md" onClick={showCurrent} data-testid="message-edit-show-current">
          {formatMessage({ id: "message.edit.showCurrent" })}
        </Button>
        <Button type="button" variant="outline" size="md" onClick={overwrite} data-testid="message-edit-overwrite">
          {formatMessage({ id: "message.edit.overwrite" })}
        </Button>
      </BannerAction>
    </Banner>
  ) : null;

  const saveLabel = formatMessage({ id: "message.edit.save" });
  const placeholder = formatMessage({ id: "message.edit.placeholder" });
  const inputProps = useMemo(() => ({
    channelId: session.draftKey,
    mentionChannelId: channelId,
    variant: "compact" as const,
    onSendOverride,
    onEscape: cancel,
    // Save waits for the revision to save from, for a save on its way, and for a conflict to be settled by its buttons.
    submitDisabled: !session.base || session.saving || !!session.conflict,
    submitDisabledReason: saveLabel,
    submitLabelOverride: saveLabel,
    submitTitleOverride: saveLabel,
    placeholder,
    autoFocus: true as const,
    autoFocusMode: "always" as const,
    asTaskShortcutDisabled: true as const,
    showTaskButton: false as const,
  }), [cancel, channelId, onSendOverride, placeholder, saveLabel, session.base, session.conflict, session.draftKey, session.saving]);

  return { inputKey: `${session.draftKey}:${edit}:${session.seed}`, inputProps, notice, cancel };
}
