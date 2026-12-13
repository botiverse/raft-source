import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Dispatch, RefObject, SetStateAction } from "react";
import { flushPendingDraftSnapshot } from "../../store/draftStorage";
import { useMessageStore } from "../../store/messageStore";
import type { MessageMention } from "../../store/messageStore";
import { mayTakeFocus } from "../../utils/focusGuard";
import type { ComposerField } from "./composerField";
import type { PendingFile } from "./composerTypes";
import { failedSendMentionsByDraftKey, getDraftPendingFiles, mergeFailedSendMentions, saveDraftPendingFiles } from "./draftPendingFilesCache";
import { mentionStillAppears, mergeFailedSendIntoDraft } from "./pendingMentionActions";

/**
 * A failed send that came back while the box already held text typed since
 * (#triage:#791). Merging it above that text made the next Send carry both as
 * one message, so it is kept aside under a banner instead. It belongs to the
 * draft it failed in.
 */
export interface FailedSendAside {
  channelId: string;
  draftCacheKey: string;
  text: string;
  mentions: MessageMention[];
  /** The failed send's attachments: they stay with its text, never in the box with the new one. */
  files: PendingFile[];
}

/** What the banner needs: the text kept aside and its two actions. */
export interface FailedSendAsideControls {
  text: string;
  fileCount: number;
  putBack: () => void;
  discard: () => void;
}

/** Add a later failure to one already kept aside: earlier text first, mentions of both. */
function combineFailedSendAside(previous: FailedSendAside | null, next: FailedSendAside): FailedSendAside {
  if (!previous || previous.draftCacheKey !== next.draftCacheKey) return next;
  return {
    ...next,
    text: mergeFailedSendIntoDraft(previous.text, next.text),
    mentions: mergeFailedSendMentions(previous.mentions, next.mentions),
    files: [...previous.files, ...next.files],
  };
}

/**
 * The composer leaves the draft the aside belongs to (switch, unmount): fold it
 * into that draft's stored text, as a failure restored into a composer that is
 * not on screen always was. Nothing is lost.
 */
function foldFailedSendAsideTextIntoStoredDraft(aside: FailedSendAside) {
  const store = useMessageStore.getState();
  const merged = mergeFailedSendIntoDraft(aside.text, store.drafts[aside.channelId] ?? "");
  store.setDraft(aside.channelId, merged);
  const mentions = mergeFailedSendMentions(failedSendMentionsByDraftKey.get(aside.draftCacheKey) ?? [], aside.mentions)
    .filter((mention) => mentionStillAppears(merged, mention));
  failedSendMentionsByDraftKey.set(aside.draftCacheKey, mentions);
}

/** Free the image previews of files that go nowhere (Discard). */
function revokeFilePreviews(files: readonly PendingFile[]) {
  for (const file of files) if (file.preview) URL.revokeObjectURL(file.preview);
}

export function useFailedSendAside({
  channelId,
  draftCacheKey,
  migrateDraftFromChannelId,
  contentRef,
  fieldRef,
  pendingFilesRef,
  setContent,
  setSelectedMentions,
  setPendingFiles,
}: {
  channelId: string;
  draftCacheKey: string;
  migrateDraftFromChannelId: string | undefined;
  contentRef: RefObject<string>;
  fieldRef: RefObject<ComposerField | null>;
  pendingFilesRef: RefObject<PendingFile[]>;
  setContent: Dispatch<SetStateAction<string>>;
  setSelectedMentions: Dispatch<SetStateAction<MessageMention[]>>;
  setPendingFiles: Dispatch<SetStateAction<PendingFile[]>>;
}) {
  const [aside, setAside] = useState<FailedSendAside | null>(null);
  const asideRef = useRef<FailedSendAside | null>(null);
  const replaceAside = useCallback((next: FailedSendAside | null) => {
    asideRef.current = next;
    setAside(next);
  }, []);

  /** Keep a failure aside (with any failure already kept aside for that draft). */
  const keepAside = useCallback((next: FailedSendAside) => {
    const previous = asideRef.current;
    // One kept aside for another draft (a failure that settled mid-switch): into its own stored draft, never dropped.
    if (previous && previous.draftCacheKey !== next.draftCacheKey) {
      foldFailedSendAsideTextIntoStoredDraft(previous);
      // Not on screen: its files go straight into its draft's file cache.
      if (previous.files.length > 0) saveDraftPendingFiles(previous.draftCacheKey, [...getDraftPendingFiles(previous.draftCacheKey), ...previous.files]);
    }
    replaceAside(combineFailedSendAside(previous, next));
  }, [replaceAside]);

  // The composer now shows another draft. The same live composer (a pending
  // thread becoming durable) keeps the aside; any other switch folds it into
  // the stored draft it belongs to.
  // oxlint-disable-next-line react-doctor/no-event-handler -- Previous-value identity for a live draft adoption, not an event-handler bridge.
  const previousChannelIdRef = useRef(channelId);
  useEffect(() => {
    const previousChannelId = previousChannelIdRef.current;
    previousChannelIdRef.current = channelId;
    const current = asideRef.current;
    if (!current || current.draftCacheKey === draftCacheKey) return;
    const isLiveDraftAdoption = Boolean(
      // oxlint-disable-next-line react-doctor/no-event-handler -- This prop is external draft-migration identity, not an event callback.
      migrateDraftFromChannelId
      && previousChannelId === migrateDraftFromChannelId
      && channelId !== migrateDraftFromChannelId,
    );
    if (!isLiveDraftAdoption) {
      foldFailedSendAsideTextIntoStoredDraft(current);
      // Queued before the composer's own switch updater, which saves what it is given into the
      // draft being left: the files go with that save instead of being overwritten by it.
      if (current.files.length > 0) setPendingFiles((files) => [...files, ...current.files]);
    }
    // oxlint-disable-next-line react-doctor/no-derived-state -- the aside is the result of an async send failure, not derived from props.
    replaceAside(isLiveDraftAdoption ? { ...current, channelId, draftCacheKey } : null);
  }, [channelId, draftCacheKey, migrateDraftFromChannelId, replaceAside, setPendingFiles]);

  // Unmounted with a failure still kept aside: fold it into its stored draft.
  useEffect(() => () => {
    const current = asideRef.current;
    if (!current) return;
    foldFailedSendAsideTextIntoStoredDraft(current);
    // Runs before the composer's own unmount save of pendingFilesRef: the files go with it.
    // oxlint-disable-next-line react-doctor/no-ref-in-cleanup -- deliberately the live list the composer's unmount save reads next.
    if (current.files.length > 0) pendingFilesRef.current = [...pendingFilesRef.current, ...current.files];
  }, [pendingFilesRef]);

  // A reload or a closed tab runs no unmount: write the text kept aside into the
  // stored draft and save it now, so it survives as the old merge's did. If the
  // page comes back from the back/forward cache instead, the aside is still on
  // screen: the stored draft goes back to what the box holds, so nothing doubles.
  useEffect(() => {
    // What the fold changed, to undo on a return from the back/forward cache.
    let folded: { draftCacheKey: string; mentions: MessageMention[] | undefined } | null = null;
    const onPageHide = () => {
      const current = asideRef.current;
      if (!current) return;
      folded = { draftCacheKey: current.draftCacheKey, mentions: failedSendMentionsByDraftKey.get(current.draftCacheKey) };
      foldFailedSendAsideTextIntoStoredDraft(current); // Text only: files don't outlive the page.
      flushPendingDraftSnapshot();
    };
    const onPageShow = () => {
      if (!folded) return;
      const { draftCacheKey: foldedKey, mentions } = folded;
      folded = null;
      if (mentions) failedSendMentionsByDraftKey.set(foldedKey, mentions);
      else failedSendMentionsByDraftKey.delete(foldedKey);
      const current = asideRef.current;
      if (current) useMessageStore.getState().setDraft(current.channelId, contentRef.current);
    };
    window.addEventListener("pagehide", onPageHide);
    window.addEventListener("pageshow", onPageShow);
    return () => {
      window.removeEventListener("pagehide", onPageHide);
      window.removeEventListener("pageshow", onPageShow);
    };
  }, [contentRef]);

  // Put back: above what is in the box, with its mentions, as a restore merged it before.
  const putBack = useCallback(() => {
    const current = asideRef.current;
    if (!current) return;
    replaceAside(null);
    const restoredContent = mergeFailedSendIntoDraft(current.text, contentRef.current);
    contentRef.current = restoredContent;
    setContent(restoredContent);
    setSelectedMentions((currentMentions) => mergeFailedSendMentions(current.mentions, currentMentions)
      .filter((mention) => mentionStillAppears(restoredContent, mention)));
    if (current.files.length > 0) setPendingFiles((files) => [...current.files, ...files]);
    const input = fieldRef.current;
    if (input && mayTakeFocus(input.element)) input.focus({ preventScroll: true });
  }, [contentRef, fieldRef, replaceAside, setContent, setSelectedMentions, setPendingFiles]);

  // Discard from the keyboard: its button goes away, so the focus goes back to the box.
  const discard = useCallback(() => {
    if (asideRef.current) revokeFilePreviews(asideRef.current.files);
    replaceAside(null);
    const input = fieldRef.current;
    if (input && mayTakeFocus(input.element)) input.focus({ preventScroll: true });
  }, [fieldRef, replaceAside]);

  const controls = useMemo<FailedSendAsideControls | null>(
    () => (aside ? { text: aside.text, fileCount: aside.files.length, putBack, discard } : null),
    [aside, putBack, discard],
  );
  return { controls, keepAside };
}
