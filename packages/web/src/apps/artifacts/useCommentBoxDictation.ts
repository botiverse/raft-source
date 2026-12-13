import { useCallback, useContext, useMemo } from "react";
import type { RefObject } from "react";
import { ARTIFACT_COMMENT_MAX_CHARS } from "@botiverse/raft-shared";

import { textareaComposerField, useComposerVoiceDictation } from "../../features/composer/voiceDictation";
import type { ComposerField, ComposerVoiceDictationBinding } from "../../features/composer/voiceDictation";
import { useOwnerWindow } from "../../utils/ownerDocument";
import { ArtifactConversationContext } from "./artifactRecentConversation";
import { useArtifactViewerStore } from "./artifactViewerStore";

/**
 * Settle dictation before a box sends (matching the message composer): immediately stops any active mic/transport or
 * post-stop refinement while preserving what is currently visible (unified WYSIWYG, `#wg-live:#32`). What to send is
 * read from the field after that, not from the render that started the send.
 */
export function settleDictation(
  dictation: Pick<ComposerVoiceDictationBinding, "endOnSubmit">,
  field: () => HTMLTextAreaElement | null,
): string | undefined {
  dictation.endOnSubmit();
  return field()?.value;
}

export type CommentBoxDictationSubmitResult =
  | { readonly status: "ready"; readonly words: string | undefined }
  | { readonly status: "cancelled" };

/**
 * Conditional Option A flush before posting a comment (`#wg-live:#71`): 0 ms synchronous WYSIWYG when settled or
 * non-listening; bounded <= 700 ms tail flush only when an active mic has in-flight speech/transcript. Re-reads the
 * field after flush resolves so newly arrived tail words are posted.
 */
export function settleDictationForSubmit(
  dictation: Pick<ComposerVoiceDictationBinding, "flushBeforeSubmit">,
  field: () => HTMLTextAreaElement | null,
): CommentBoxDictationSubmitResult | Promise<CommentBoxDictationSubmitResult> {
  const prepared = dictation.flushBeforeSubmit();
  if ("then" in prepared) {
    return prepared.then((res) => (
      res.status === "cancelled"
        ? { status: "cancelled" as const }
        : { status: "ready" as const, words: field()?.value }
    ));
  }
  if (prepared.status === "cancelled") return { status: "cancelled" };
  return { status: "ready", words: field()?.value };
}

/**
 * Raft's dictation in an Artifact comment box (#proj-workspace:#462, artin 2026-11-27): the message composer's mic
 * (useComposerVoiceDictation) on the box's field. Its context is the conversation the Artifact is open in (a
 * conversation's side card or the App's page opened from one, else the viewer's open conversation for this
 * Artifact); none (the Artifacts App on its own): the fixed vocabulary only. `write` takes the words as typed ones.
 */
export function useCommentBoxDictation({ artifactId, inputRef, write, disabled }: {
  artifactId: string | null;
  inputRef: RefObject<HTMLTextAreaElement | null>;
  write: (value: string) => void;
  disabled: boolean;
}) {
  const place = useContext(ArtifactConversationContext);
  // The window the box is drawn in (an object window on Raft Desktop): its mic capture, focus and pointer releases.
  const ownerWindow = useOwnerWindow();
  const openIn = useArtifactViewerStore((s) => (artifactId !== null && s.open?.id === artifactId ? s.open.conversationId : null));
  // The box's textarea as the dictation reads and writes it (ComposerField), made once per element.
  const fieldRef = useMemo(() => {
    let last: { element: HTMLTextAreaElement; field: ComposerField } | null = null;
    return {
      get current(): ComposerField | null {
        const element = inputRef.current;
        if (!element) return null;
        if (last?.element !== element) last = { element, field: textareaComposerField(element) };
        return last.field;
      },
    };
  }, [inputRef]);
  const getValue = useCallback(() => inputRef.current?.value ?? "", [inputRef]);
  const syncComposerValue = useCallback((value: string) => write(value), [write]);
  const dictation = useComposerVoiceDictation({
    channelId: place?.conversationId ?? openIn ?? undefined,
    variant: "compact",
    allowCompact: true,
    disabled,
    ownerWindow,
    maxLength: ARTIFACT_COMMENT_MAX_CHARS,
    fieldRef,
    getValue,
    syncComposerValue,
  });
  const settle = useCallback(() => settleDictation(dictation, () => inputRef.current), [dictation, inputRef]);
  const settleForSubmit = useCallback(() => settleDictationForSubmit(dictation, () => inputRef.current), [dictation, inputRef]);
  return { dictation, settle, settleForSubmit, reportSubmitted: dictation.reportSubmitted };
}
