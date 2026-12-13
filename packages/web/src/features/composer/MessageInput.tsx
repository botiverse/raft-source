import { useState, useRef, useEffect, useLayoutEffect, useCallback, useMemo } from "react";
import type { ChangeEvent } from "react";
import { externalMemberMentionDescription } from "../../components/message/externalIdentityPresentation";
import { useIntl } from "react-intl";
import { Send, Paperclip, ImagePlus } from "lucide-react";
import { CheckboxIndicator, Composer, ComposerActions, ComposerAttachments, ComposerDropOverlay, ComposerDropOverlayLabel, ComposerIconButton, ComposerInput, ComposerRoot, ComposerSubmit, ComposerToolbar, ComposerToolbarLabel, Spinner, helperText } from "@botiverse/raft-ui";
import { DndContext, closestCenter, PointerSensor, useSensor, useSensors } from "@dnd-kit/core";
import type { DragEndEvent } from "@dnd-kit/core";
import { SortableContext, horizontalListSortingStrategy, arrayMove } from "@dnd-kit/sortable";
import { useMessageStore } from "../../store/messageStore";
import type { MessageDeliveryWarning, MessageMention, PendingMentionAction, Message } from "../../store/messageStore";
import { useImageLightboxStore } from "../../store/imageLightboxStore";
import type { MessageAttachment } from "../../store/imageLightboxStore";
import { isAgentInMemberLists, useAgentStore } from "../../store/agentStore";
import { useServerStore } from "../../store/serverStore";
import { useAuthStore } from "../../store/authStore";
import { getComposerFontStyle, useAppearanceStore } from "../../store/appearanceStore";
import { useChannelStore } from "../../store/channelStore";
import { findStoredChannel } from "../../store/storedChannel";
import type { Channel } from "../../store/channelStore";
import { useChannelFirstPageSettled } from "../../hooks/useChannelFirstPageSettled";
import { useJoinDeferred } from "../../store/joinDeferred";
import { useChannelMembers } from "../../hooks/useChannelMembers";
import { useChannelAuthority } from "../../hooks/useChannelAuthority";
import { useMentionStartedLatch } from "./useMentionStartedLatch";
import { useMentionListTrace } from "./useMentionListTrace";
import { readChannelConversionBlocked, useChannelConversionState } from "../../hooks/useChannelConversionState";
import { notifyChannelMembersChanged } from "../../store/channelMemberEvents";
import { notifyAttachmentUploadChanged, subscribeAttachmentUploadChanged } from "../../store/attachmentUploadEvents";
import { useAutocomplete } from "../../hooks/useAutocomplete";
import { useRankedComposerSuggestions } from "../../hooks/useRankedComposerSuggestions";
import { useComposerAutosize } from "../../components/message/useComposerAutosize";
import { ChannelAutocompleteList } from "../../components/message/ChannelAutocompleteList";
import { MentionSuggestionList } from "../../components/mention/MentionSuggestionList";
import { useMentionPicker } from "../../components/mention/useMentionPicker";
import { chatMentionGroups } from "../../components/message/chatMentionGroups";
import { extractClipboardFiles, isFileReadable, materializePastedFiles } from "../../utils/clipboardFiles";
import Banner from "../../components/ui/Banner";
import Tooltip from "../../components/ui/Tooltip";
import { labelWithShortcut } from "../../components/ui/LabelWithShortcut";
import { matchesShortcut } from "../shortcuts/dispatcher";
import { isShortcutOverridden } from "../shortcuts/overrides";
import { useShortcutBinding } from "../shortcuts/useShortcutBinding";
import { MOD_ENTER_SEND_SHORTCUT, composerEnterAction, isImeComposing, useComposerSendKey } from "./composerSendKey";
import type { ComposerKeyboardEvent } from "./composerSendKey";
import { handleComposerFormatShortcut } from "./composerFormatShortcuts";
import { ComposerSendKeyHint } from "./ComposerSendKeyHint";
import api from "../../api/client";
import { getApiErrorResponse, refusalSentenceOf } from "../../utils/apiErrorResponse";
import { primaryUnavailableMessageId } from "../../api/primaryUnavailable";
import {
  buildMentionCandidateGroupsFromRankedCandidates,
  channelAgentMentionCandidate,
  channelHumanMentionCandidate,
  isMemberScopedMentionChannel,
  canAddFromPrivateMention,
  mentionsServerWide,
} from "../../components/message/mentionCandidates";
import type { MentionCandidate } from "../../components/message/mentionCandidates";
import { currentServerIsFree, resolveAttachmentUploadLimits } from "../../utils/attachmentUploadLimit";
import { notAttachedCopy } from "../../utils/attachmentLimitPresentation";
import { openUploadUpgrade, openUpgradeIfMonthUsedUp } from "../../utils/uploadUpgrade";
import { trackUploadLimitHit } from "../../analytics/paywall";
import { uploadQuotaRefusal } from "../../utils/monthlyUploadQuota";
import { noteMonthlyUploadQuota } from "../../store/monthlyUploadQuotaStore";
import { AttachmentUploadClientError, cancelAttachmentUploadSession, listActiveAttachmentUploads, uploadAttachmentFile } from "../../utils/directAttachmentUpload";
import type { PreparedAttachmentFile } from "../../utils/attachmentImageResize";
import { boundChannelResolve } from "./boundedChannelResolve";
import { useAttachmentSelectionValidation } from "./useAttachmentSelectionValidation";
import type { AttachmentUploadRoute, RecoveryView, UploadPhaseTimings } from "../../utils/directAttachmentUpload";
import { reportAttachmentUploadFinished } from "../../utils/attachmentUploadOutcomeTrace";
import { formatComposerUploadError } from "../../utils/attachmentUploadErrorPresentation";
import { postLegacyAttachment } from "../../utils/legacyAttachmentUpload";
import { PRIVATE_MENTION_ADD_FEATURE_FLAG_KEY, useServerFeatureFlag } from "../../store/serverFeatureFlags";
import { ComposerQuoteBlocks, ComposerQuoteCountBadge } from "./ComposerQuoteBlocks";
import { useComposerQuoteController } from "./useComposerQuoteController";
import { PendingMentionActionStrip } from "../../components/message/PendingMentionActionStrip";
import { buildMentionMap } from "../../components/message/mentionLabel";
import type { PendingMentionActionLocalState } from "../../components/message/PendingMentionActionStrip";
import { createOptimisticMessageDraft } from "../../components/message/optimisticMessageDraft";
import { CHANNEL_TRIGGER } from "../../components/message/autocompleteTriggers";
import { COMPOSER_EXPANDED, COMPOSER_FULL_EDGE_CLASS } from "../../components/message/composerHost";
import { registerComposerFocusTarget } from "../../components/message/composerFocusRequest";
import { COMPOSER_SUGGESTION_MAX_RESULTS } from "@botiverse/raft-shared/src/composerSuggestionSearch";
import type { ComposerSuggestionSearchEntry } from "@botiverse/raft-shared/src/composerSuggestionSearch";
import { getSenderMentionInsertDetail, insertMentionAtCursor, SENDER_MENTION_INSERT_EVENT } from "../../components/message/senderMentionInsert";
import { useOwnerDocument, useOwnerWindow } from "../../utils/ownerDocument";
import { useObjectWindow } from "../objectWindows";
import { useToastViewportFloor } from "../../components/toastViewportBottom";
import { discardDraftAttachment } from "./discardDraftAttachment";
import type { PendingFile } from "./composerTypes";
import { holdReload } from "../../utils/reloadHolds";
import { adoptDraftPendingFiles, adoptFailedSendMentions, failedSendMentionsByDraftKey, getDraftPendingFiles, getDraftPendingFilesAuthScope, getDraftPendingFilesKey, markInterruptedUploads, mergeFailedSendMentions, saveDraftPendingFiles } from "./draftPendingFilesCache";
import { formatMentionActionStatusNotice, mentionActionSucceeded, mentionStillAppears, mergeFailedSendIntoDraft, releaseSubmittedDraftIntent } from "./pendingMentionActions";
import type { MentionUndoSnapshot, PendingMentionActionExecuteResponse } from "./pendingMentionActions";
import { getPendingFileDisplayPreview, getPendingFileLocalPreview, isPreviewableImageFile, pendingFileWithResizedUpload, readLocalImageDimensions } from "./pendingFilePreview";
import { ComposerFilePickers } from "./ComposerFilePickers";
import { RecoverableUploadsBanner } from "./RecoverableUploadsBanner";
import { ComposerSendRefusal } from "./composerSendRefusal";
import { mergeHandoffIntoDraft, subscribeComposerHandoff } from "../../store/messageEditStore";
import type { ComposerHandoff } from "../../store/messageEditStore";
import { ComposerExpandButton } from "./ComposerExpandButton";
import { useComposerExpand } from "./useComposerExpand";
import { SortableAttachment } from "./SortableAttachment";
import { UploadFailureBanner } from "./UploadFailureBanner";
import { FailedSendAsideBanner } from "./FailedSendAsideBanner";
import { useFailedSendAside } from "./useFailedSendAside";
import { isDeadAttachmentSendError, markDeadAttachmentsForReupload } from "./deadAttachmentSend";
import { isSendAlreadyEchoed } from "./echoedSend";
import { preventSendButtonPointerDownBlur, preventTaskTogglePointerDownBlur, preventToolbarButtonPointerDownBlur } from "./composerPointerHandlers";
import { useTouchSend } from "./useTouchSend";
import { mayTakeFocus } from "../../utils/focusGuard";
import { useComposerTaskModeTarget } from "./composerTaskMode";
import { ComposerVoiceDictationControls } from "./ComposerVoiceDictationControls";
import { DeferredComposerFormatBar as ComposerFormatBar, DeferredComposerVoiceDictationComposingOverlay as ComposerVoiceDictationComposingOverlay, DeferredComposerVoiceDictationNotice as ComposerVoiceDictationNotice } from "./DeferredComposerExtras";
import { useComposerVoiceDictation } from "./useComposerVoiceDictation";
import { ComposerLiveMarkdownInput } from "./ComposerLiveMarkdownInput";
import { useComposerLiveMarkdown } from "./useComposerLiveMarkdown";
import { useComposerFieldHandoff } from "./useComposerFieldHandoff";
import { textDirection } from "../../utils/textDirection";
import { isQuoteBlockField, textareaComposerField } from "./composerField";
import type { ComposerField } from "./composerField";
import { insertPastedText } from "./composerPaste";

export interface MessageInputProps {
  channelId: string;
  channelName: string;
  showTaskButton?: boolean;
  /** Task v2: off where the composer offers no As task (a thread's, a task's conversation). */
  asTaskShortcutDisabled?: boolean;
  onWillSend?: () => void | Promise<void>;
  /**
   * Lazily resolve the durable delivery channel before the first upload/send.
   * Thread panels use this to keep a view-only open from creating storage.
   */
  resolveChannelId?: () => Promise<string>;
  /** Called only after a message has been durably accepted. */
  onChannelResolved?: (channelId: string) => void;
  /** Channel ID to use for @mention autocomplete (defaults to channelId). Use parent channel ID in threads. */
  mentionChannelId?: string;
  /** Channel type for mention autocomplete when the scoped channel is not present in the local channel store. */
  mentionScopeChannelType?: "channel" | "private" | "joint" | "dm" | "thread" | null;
  /** Disable member roster loading when autocomplete is intentionally server-scoped from a synthetic draft key. */
  loadMentionMembers?: boolean;
  /**
   * Hold the mention roster and recoverable-upload fetches until this channel's
   * first message page is in (task #17). Set by the host that owns that page
   * load (ChatPanel); other hosts never record one and load immediately.
   */
  deferUntilFirstPage?: boolean;
  /** Provisional composer key to adopt when an empty thread receives its first durable reply. */
  migrateDraftFromChannelId?: string;
  /** Whether this is a thread under a regular channel (not DM). Controls whether @mention shows all server members. */
  isChannelThread?: boolean;
  /** Current thread messages used to lightly prioritize recent participants. */
  threadMessages?: Message[];
  /** Auto-focus the textarea on mount */
  autoFocus?: boolean;
  /** Controls whether auto-focus is desktop-only or allowed on keyboard-managed mobile surfaces. */
  autoFocusMode?: "desktop" | "always";
  /**
   * Compact comment-composer variant (attachment comments task #20): no file
   * attach affordances, tighter chrome, host surface owns the outer border.
   * The base contract — drafts, mentions, shortcuts, IME guard, sending and
   * error states, a11y — is identical to the full composer.
   */
  variant?: "full" | "compact";
  /**
   * Replaces the store send path. The composer then never creates optimistic
   * messages or calls sendMessage — the caller owns delivery (e.g.
   * POST /attachments/:id/comments, which must pair the message with its ref
   * row). File attachments are unsupported with an override.
   */
  onSendOverride?: (content: string, mentions: MessageMention[]) => Promise<void>;
  /** Rendered above the composer card (e.g. scope chips). */
  accessoryRow?: React.ReactNode;
  /** Inside the card, before the input: a ComposerAnchor (the time in a video a comment is about). */ anchor?: React.ReactNode;
  /** Primary mobile composer-only activation surface, rendered above all composer notices. */
  activationBanner?: React.ReactNode;
  /** Overrides the default `Message {channelName}` placeholder. */
  placeholder?: string;
  /** Allows override-backed composers to submit an intentionally empty body. */
  allowEmptySubmit?: boolean;
  /** External surfaces can block submit while preserving base composer chrome. */
  submitDisabled?: boolean;
  /** External surfaces can show delivery in progress for override submits. */
  submitBusy?: boolean;
  submitDisabledReason?: string;
  submitTitleOverride?: string;
  submitLabelOverride?: string;
  textareaId?: string;
  maxLength?: number;
  /** Plain text: typing @ or # opens no picker (a note the server resolves no mentions in, e.g. an Artifact's). */
  plainText?: boolean;
  /** A conversation's own composer (channel, DM, Lounge, thread, task): Expand grows it over the message list (#triage:#615). */
  expandable?: boolean;
  /** Esc in the box (no picker open): the host closes it (the in-place message edit). */
  onEscape?: () => void;
}

export function MessageInput({
  channelId,
  channelName,
  showTaskButton,
  asTaskShortcutDisabled = false,
  onWillSend,
  resolveChannelId,
  onChannelResolved,
  mentionChannelId,
  mentionScopeChannelType,
  loadMentionMembers = true,
  deferUntilFirstPage = false,
  migrateDraftFromChannelId,
  isChannelThread,
  threadMessages,
  autoFocus,
  autoFocusMode = "desktop",
  variant = "full",
  onSendOverride,
  accessoryRow, anchor,
  activationBanner,
  placeholder,
  allowEmptySubmit = false,
  submitDisabled = false,
  submitBusy = false,
  submitDisabledReason,
  submitTitleOverride,
  submitLabelOverride,
  textareaId,
  maxLength,
  plainText = false,
  expandable = false,
  onEscape,
}: MessageInputProps) {
  const { formatMessage } = useIntl();
  const ownerDocument = useOwnerDocument();
  const ownerWindow = useOwnerWindow();
  const isObjectWindow = useObjectWindow() !== null;
  // A toast sits above the composer (toastViewportBottom.ts).
  const toastFloorRef = useToastViewportFloor();
  // Locale-stable handle to formatMessage for effects/callbacks that must read
  // the latest formatter without taking it as a dependency — otherwise a display
  // language switch would re-run channel-switch/reset effects and clear draft
  // state (selected mentions, pending actions, errors). Render-time copy still
  // uses formatMessage directly so visible text updates on locale change.
  const formatMessageRef = useRef(formatMessage);
  formatMessageRef.current = formatMessage;
  const draft = useMessageStore((s) => s.drafts[channelId] ?? "");
  const setDraft = useMessageStore((s) => s.setDraft);
  const adoptDraftChannel = useMessageStore((s) => s.adoptDraftChannel);
  const clearDraft = useMessageStore((s) => s.clearDraft);
  // Narrow selector: the composer only needs the current user, so it must not
  // re-render on unrelated authStore mutations (a bare useAuthStore() subscribes
  // to the whole store). See frontend render-cost contract.
  const currentUser = useAuthStore((s) => s.user);
  const sendKey = useComposerSendKey();
  const sendAsTaskShortcut = useShortcutBinding("send-as-task");
  const messageBodyFontSize = useAppearanceStore((s) => s.messageBodyFontSize);
  const composerFontStyle = useMemo(() => getComposerFontStyle(messageBodyFontSize), [messageBodyFontSize]);
  // Uploads the monthly quota refused, so a send they were part of doesn't also say "retry or remove".
  const quotaRefusedIdsRef = useRef(new Set<string>());
  // The upload entries must know before a click whether the month is used up
  // (monthlyUploadQuotaStore), so a composer that can attach asks when it shows.
  const limitedUploadServerId = useServerStore((s) => (
    s.current && ((s.billing?.plan || s.current.plan || "free") === "free" || s.billing?.source === "appsumo") ? s.current.id : null
  ));
  // Right after a join it waits with the other secondary loads (#proj-frontend:#24).
  const joinDeferred = useJoinDeferred(channelId);
  useEffect(() => {
    if (variant === "compact" || !limitedUploadServerId || joinDeferred) return;
    void resolveAttachmentUploadLimits();
  }, [joinDeferred, limitedUploadServerId, variant]);
  const [content, setContent] = useState(draft);
  const sendMessage = useMessageStore((s) => s.sendMessage);
  const addOptimisticMessage = useMessageStore((s) => s.addOptimisticMessage);
  // Stryker disable next-line all: optimistic rollback is covered by send-failure tests outside this attachment-draft mutation slice.
  const removeOptimisticMessage = useMessageStore((s) => s.removeOptimisticMessage);
  // Stryker disable next-line all: task-toggle default state is covered by MessageInput submit-contract tests outside this attachment-draft mutation slice.
  const [alsoCreateTask, setAlsoCreateTask] = useState(false);
  // The active field (the box, or the quote segment the caret is in), all text access goes through it (composerField.ts);
  // `textareaRef` is its textarea, for what only a textarea has (its height, the dictation underline over it).
  const fieldRef = useRef<ComposerField | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const composerFrameRef = useRef<HTMLDivElement>(null);
  const { canExpand, expanded, toggle: toggleExpand, collapse: collapseExpanded } = useComposerExpand({ enabled: expandable && variant === "full", channelId, frameRef: composerFrameRef });
  const activeSendKey = expanded ? "mod_enter" : sendKey; // Expanded (#triage:#629): Enter is a new line, whatever the account's.
  /** The value the composer box last held as far as this code knows (see the
   *  layout effect that writes `content` into it). */
  const lastSyncedValueRef = useRef("");
  const touchSendRef = useRef(false); // set by a touch-end submit, read and cleared by handleSubmit
  const handleSendTouchEnd = useTouchSend(touchSendRef);
  const contentRef = useRef(content);
  const pendingSenderMentionCursorRef = useRef<number | null>(null);
  const imageInputRef = useRef<HTMLInputElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  // Stryker disable all: see the draft attachment persistence note in draftPendingFilesCache.ts; the
  // behavior is covered by remount/channel-switch DOM tests.
  // oxlint-disable-next-line react-doctor/no-event-handler -- Derived from the static composer variant; used to route full vs compact attachment lifecycle.
  const preservePendingDraftFiles = variant === "full";
  const draftPendingFilesAuthScope = getDraftPendingFilesAuthScope(currentUser?.id);
  const draftPendingFilesCacheKey = getDraftPendingFilesKey(draftPendingFilesAuthScope, channelId);
  const draftPendingFilesCacheKeyRef = useRef(draftPendingFilesCacheKey);
  const draftPendingFilesAuthScopeRef = useRef(draftPendingFilesAuthScope);
  // Cross-render identity snapshot distinguishes a live adoption from an
  // ordinary composer switch. This is intentionally a render ref because it
  // is only used by the draft restore effect after commit.
  // oxlint-disable-next-line react-doctor/no-event-handler -- Previous-value identity for committed draft adoption, not an event-handler bridge.
  const composerChannelIdRef = useRef(channelId);
  // The callback ref is the single committed ownership primitive for this
  // composer. React attaches/detaches it during commit, so an abandoned
  // concurrent render cannot claim ownership and an unmounted composer is
  // invalidated before any later async callback can write to it. This is not a
  // layout effect: no DOM measurement or pre-paint visual correction occurs.
  const committedComposerOwnershipRef = useRef<{
    channelId: string;
    draftAlias: string | null;
    draftCacheKey: string;
    authScope: string;
  } | null>(null);
  // The composer <textarea> is deliberately NOT a React-controlled input. For a
  // controlled textarea React also rewrites `defaultValue` — the element's text
  // child — on every keystroke, and a DOM structure change there forces Chrome
  // to re-evaluate every non-subject `:has()` rule against the whole page: ~58ms
  // of style recalc per key in a 300-message channel vs ~0.06ms for a plain
  // `.value` write (kabi-desktop task #133). `content` stays the source of
  // truth; the DOM value follows it imperatively, exactly like React's own
  // controlled update (`if (node.value !== value) node.value = value`) minus the
  // text-node rewrite. Never pass `value` / `defaultValue` to the textarea.
  // Every commit, not just on `content` changes: a textarea node attached in
  // this commit (refs attach before the parent's layout effects) must get the
  // current content too. One string compare per render. Precondition: `content`
  // is updated synchronously from onChange. If it ever moves into a deferred /
  // transition update, this would write stale content over what is being typed.
  //
  // Text written into the box without an input event (a voice keyboard such as
  // Typeless can, task #136 / triage #48) would be overwritten here by the next
  // render, and until then `content` reads empty and Send stays disabled. So
  // the DOM value is compared with the last value this code knows the box held
  // (`lastSyncedValueRef`): if the box changed behind our back, its text is
  // adopted into `content` instead of being overwritten; only a box still
  // holding what we last saw follows `content` (a send clearing it, a restored
  // draft, an inserted mention).
  useLayoutEffect(() => {
    const input = fieldRef.current;
    if (!input || isQuoteBlockField(input)) return;
    const value = input.getValue();
    if (value !== content) {
      if (value !== lastSyncedValueRef.current) {
        // oxlint-disable-next-line react/immutability -- runs in the layout effect, after the callback declared further down exists. Neither can move to the other: the callback needs hooks declared after this effect, and this effect must stay ahead of the layout effect that restores the caret.
        adoptBypassedComposerValue();
        return;
      }
      input.setValue(content);
    }
    lastSyncedValueRef.current = input.getValue();
  });
  const composerFrameCallbackRef = useCallback((node: HTMLDivElement | null) => {
    composerFrameRef.current = node;
    committedComposerOwnershipRef.current = node
      ? {
          channelId,
          draftAlias: migrateDraftFromChannelId ?? null,
          draftCacheKey: draftPendingFilesCacheKey,
          authScope: draftPendingFilesAuthScope,
        }
      : null;
  }, [channelId, draftPendingFilesAuthScope, draftPendingFilesCacheKey, migrateDraftFromChannelId]);
  const bindActiveTextarea = useCallback((el: HTMLTextAreaElement | null) => {
    textareaRef.current = el;
    fieldRef.current = el ? textareaComposerField(el) : null;
  }, []);
  const fieldHandoff = useComposerFieldHandoff();
  const composerTextareaRef = useCallback((node: HTMLTextAreaElement | null) => {
    if (node && node !== textareaRef.current) lastSyncedValueRef.current = node.value;
    if (!node && fieldRef.current && !isQuoteBlockField(fieldRef.current)) fieldHandoff.leave(fieldRef.current);
    bindActiveTextarea(node);
    if (node) fieldHandoff.arrive(textareaComposerField(node));
  }, [bindActiveTextarea, fieldHandoff]);
  const bindLiveMarkdownField = useCallback((field: ComposerField | null) => { if (field) { lastSyncedValueRef.current = field.getValue(); fieldHandoff.arrive(field); } else if (fieldRef.current) fieldHandoff.leave(fieldRef.current);
    fieldRef.current = field ?? (textareaRef.current && textareaComposerField(textareaRef.current)); }, [fieldHandoff]);
  const commitQuoteSerializedContent = useCallback((serialized: string) => {
    contentRef.current = serialized;
    setContent(serialized);
  }, []);
  const quoteCtrl = useComposerQuoteController({
    channelId, onSendOverride, content, contentRef, fieldRef,
    onBindTextarea: bindActiveTextarea, onCommitSerialized: commitQuoteSerializedContent, setContent, formatMessage,
  });
  const { resetBlocks: resetQuoteBlocks, replaceActiveTextBlock, getActiveTextValue, buildSendPayload: buildQuoteSendPayload, handleTextBlockChange: handleQuoteTextBlockChange, handleTextBlockKeyDown: handleQuoteTextBlockKeyDown } = quoteCtrl;
  const isCommittedComposerOwner = useCallback((targetChannelId: string, targetDraftCacheKey?: string) => {
    const owner = committedComposerOwnershipRef.current;
    if (!owner) return false;
    if (owner.channelId === targetChannelId) {
      return targetDraftCacheKey === undefined || owner.draftCacheKey === targetDraftCacheKey;
    }
    if (owner.draftAlias !== targetChannelId) return false;
    return targetDraftCacheKey === undefined
      || getDraftPendingFilesKey(owner.authScope, targetChannelId) === targetDraftCacheKey;
  }, []);
  const [pendingFiles, setPendingFiles] = useState<PendingFile[]>(() => (
    preservePendingDraftFiles ? getDraftPendingFiles(draftPendingFilesCacheKey) : []
  ));
  const [recoverableUploads, setRecoverableUploads] = useState<RecoveryView[]>([]);
  const recoverableUploadsRef = useRef<RecoveryView[]>([]);
  const canceledRecoverableUploadIdsRef = useRef<Set<string>>(new Set());
  const recoverableRefreshGenerationRef = useRef(0);
  const recoverableRefreshControllerRef = useRef<AbortController | null>(null);
  const [selectedMentions, setSelectedMentions] = useState<MessageMention[]>([]);
  const selectedMentionsRef = useRef<MessageMention[]>([]);
  selectedMentionsRef.current = selectedMentions;
  const liveMarkdown = useComposerLiveMarkdown({ expanded, segmented: quoteCtrl.isSegmented, plainText, ownerWindow });
  const mentionUndoSnapshotRef = useRef<MentionUndoSnapshot | null>(null);
  const [pendingMentionActions, setPendingMentionActions] = useState<PendingMentionAction[]>([]);
  const [unresolvedMentionHandles, setUnresolvedMentionHandles] = useState<string[]>([]);
  const [deliveryWarnings, setDeliveryWarnings] = useState<MessageDeliveryWarning[]>([]);
  const [pendingMentionActionState, setPendingMentionActionState] = useState<Record<string, PendingMentionActionLocalState>>({});
  const [pendingMentionActionRemoving, setPendingMentionActionRemoving] = useState<Record<string, boolean>>({});
  const [pendingMentionActionExecuting, setPendingMentionActionExecuting] = useState<Record<string, PendingMentionActionLocalState>>({});
  const pendingMentionActionBatchInFlightRef = useRef(false);
  const pendingMentionActionRemovalTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>[]>>(new Map());
  const pendingFilesRef = useRef<PendingFile[]>([]);
  // Before the draft restore and the unmount save below: an aside leaving with its draft is folded into them first.
  const failedSendAside = useFailedSendAside({ channelId, draftCacheKey: draftPendingFilesCacheKey, migrateDraftFromChannelId, contentRef, fieldRef, pendingFilesRef, setContent, setSelectedMentions, setPendingFiles });
  const { keepAside: keepFailedSendAside } = failedSendAside;
  const uploadControllersRef = useRef<Map<string, AbortController>>(new Map());
  const attachmentSelectionQueueRef = useRef<Promise<void>>(Promise.resolve());
  const attachmentSelectionGenerationRef = useRef(0);
  const attachmentSelectionAbortRef = useRef(new AbortController());
  const submittedDraftIntentRef = useRef<string | null>(null);
  const resolvedChannelIdRef = useRef<{ composerChannelId: string; deliveryChannelId: string } | null>(null);
  const resolvingChannelIdRef = useRef<{ composerChannelId: string; promise: Promise<string> } | null>(null);
  const [error, setError] = useState("");
  const [mentionActionNotice, setMentionActionNotice] = useState("");
  const dndSensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 5 } }));
  const membershipChannelId = mentionChannelId || channelId;
  const { blocked: conversionBlocked } = useChannelConversionState(membershipChannelId);
  const conversionBlockedMessage = formatMessage({ id: "message.composer.conversionInProgress" });

  const resetAttachmentSelectionValidation = useCallback(() => {
    attachmentSelectionAbortRef.current.abort();
    attachmentSelectionAbortRef.current = new AbortController();
    attachmentSelectionGenerationRef.current += 1;
    attachmentSelectionQueueRef.current = Promise.resolve();
  }, []);

  const resolveDeliveryChannelId = useCallback(async (signal?: AbortSignal) => {
    if (!resolveChannelId) return channelId;
    if (resolvedChannelIdRef.current?.composerChannelId === channelId) {
      return resolvedChannelIdRef.current.deliveryChannelId;
    }
    // Bounded; a hung request is dropped on timeout (boundedChannelResolve.ts). First answer wins.
    const bounded = (promise: Promise<string>) => boundChannelResolve(promise, signal, () => {
      if (resolvingChannelIdRef.current?.promise === promise) resolvingChannelIdRef.current = null;
    });
    if (resolvingChannelIdRef.current?.composerChannelId === channelId) {
      return bounded(resolvingChannelIdRef.current.promise);
    }
    const composerChannelId = channelId;
    const resolving = resolveChannelId()
      .then((resolved) => {
        const known = resolvedChannelIdRef.current;
        if (known?.composerChannelId === composerChannelId) return known.deliveryChannelId;
        resolvedChannelIdRef.current = { composerChannelId, deliveryChannelId: resolved };
        return resolved;
      })
      .finally(() => {
        if (resolvingChannelIdRef.current?.promise === resolving) resolvingChannelIdRef.current = null;
      });
    resolvingChannelIdRef.current = { composerChannelId, promise: resolving };
    return bounded(resolving);
  }, [channelId, resolveChannelId]);

  // Draft restore on channel switch: `content` is seeded from the external
  // Zustand `messageStore.drafts[channelId]` — sync-with-external-store, per
  // React docs the legitimate "sync state with an external system" pattern.
  // NOT a mirror-prop effect; the IME composition guard at L921
  // (`isComposing || keyCode === 229`) means a key-remount refactor here
  // would break CJK input + lose user's typed draft, so inline-disable is
  // the right call (per @铁根 msg=15678dad triage). Sister rules broadened
  // per @铁根 msg=2e922c7d.
  // oxlint-disable-next-line react-doctor/no-cascading-set-state
  useEffect(() => {
    mentionUndoSnapshotRef.current = null;
    const previousChannelId = composerChannelIdRef.current;
    if (previousChannelId !== channelId) resetAttachmentSelectionValidation();
    const isLiveDraftAdoption = Boolean(
      // oxlint-disable-next-line react-doctor/no-event-handler -- This prop is external draft-migration identity, not an event callback.
      migrateDraftFromChannelId
      && previousChannelId === migrateDraftFromChannelId
      && channelId !== migrateDraftFromChannelId,
    );
    const isDraftAdoption = Boolean(
      // oxlint-disable-next-line react-doctor/no-event-handler -- This prop is external draft-migration identity, not an event callback.
      migrateDraftFromChannelId && channelId !== migrateDraftFromChannelId,
    );
    const destinationDraftBeforeAdoption = useMessageStore.getState().drafts[channelId] ?? "";
    const adoptSourcePayload = isLiveDraftAdoption || !destinationDraftBeforeAdoption;
    let saved = destinationDraftBeforeAdoption;
    if (isDraftAdoption) {
      // oxlint-disable-next-line react-doctor/no-event-handler -- This prop is external draft-migration identity, not an event callback.
      saved = adoptDraftChannel(migrateDraftFromChannelId!, channelId, isLiveDraftAdoption);
    }
    const migrationSourceCacheKey = migrateDraftFromChannelId
      ? getDraftPendingFilesKey(draftPendingFilesAuthScope, migrateDraftFromChannelId)
      : null;
    const failedMentions = migrationSourceCacheKey && migrationSourceCacheKey !== draftPendingFilesCacheKey
      ? adoptFailedSendMentions(
          migrationSourceCacheKey,
          draftPendingFilesCacheKey,
          adoptSourcePayload,
        )
      : failedSendMentionsByDraftKey.get(draftPendingFilesCacheKey) ?? [];
    composerChannelIdRef.current = channelId;
    // oxlint-disable-next-line react-doctor/no-derived-state
    setContent(saved);
    if (!isLiveDraftAdoption) {
      // A real composer switch gets a fresh structured mention payload. The
      // pending-thread -> durable-thread adoption is the same live composer,
      // so its selected mentions must move with the visible text draft.
      // oxlint-disable-next-line react-doctor/no-adjust-state-on-prop-change
      failedSendMentionsByDraftKey.delete(draftPendingFilesCacheKey);
      // Restore the failed request's structured payload alongside its draft;
      // this is an async failure handoff, not a render-derived mirror.
      // oxlint-disable-next-line react-doctor/no-derived-state, react-doctor/no-adjust-state-on-prop-change
      setSelectedMentions(failedMentions.filter((mention) => mentionStillAppears(saved, mention)));
    } else if (failedMentions.length > 0) {
      // A pending Thread can become durable while it remains mounted. Keep
      // mentions already selected in that live composer and add payloads from
      // a failed request that was restored while the user was elsewhere.
      // oxlint-disable-next-line react-doctor/no-derived-state, react-doctor/no-adjust-state-on-prop-change
      setSelectedMentions((currentMentions) => mergeFailedSendMentions(currentMentions, failedMentions)
        .filter((mention) => mentionStillAppears(saved, mention)));
      failedSendMentionsByDraftKey.delete(draftPendingFilesCacheKey);
    }
    // oxlint-disable-next-line react-doctor/no-adjust-state-on-prop-change
    setPendingMentionActions([]);
    // oxlint-disable-next-line react-doctor/no-adjust-state-on-prop-change
    setUnresolvedMentionHandles([]);
    // oxlint-disable-next-line react-doctor/no-adjust-state-on-prop-change
    setDeliveryWarnings([]);
    // oxlint-disable-next-line react-doctor/no-adjust-state-on-prop-change
    setPendingMentionActionState({});
    // oxlint-disable-next-line react-doctor/no-adjust-state-on-prop-change
    setPendingMentionActionExecuting({});
    // oxlint-disable-next-line react-doctor/no-adjust-state-on-prop-change
    setError("");
    if (textareaRef.current) textareaRef.current.style.height = "";
    // Keep normal-composer attachment drafts with the same durability level as
    // text drafts for this session. A transient composer remount/channel return
    // must not drop ready image chips while leaving typed text intact.
    // oxlint-disable-next-line react-doctor/no-adjust-state-on-prop-change, react-doctor/no-derived-state
    setPendingFiles((prev) => {
      const previousCacheKey = draftPendingFilesCacheKeyRef.current;
      const previousAuthScope = draftPendingFilesAuthScopeRef.current;
      if (preservePendingDraftFiles && previousCacheKey !== draftPendingFilesCacheKey) {
        const interrupted = markInterruptedUploads(prev, formatMessageRef.current);
        for (const p of prev) {
          if (p.uploadStatus === "uploading") {
            uploadControllersRef.current.get(p.id)?.abort();
            uploadControllersRef.current.delete(p.id);
          }
        }
        if (previousAuthScope === draftPendingFilesAuthScope) {
          saveDraftPendingFiles(previousCacheKey, interrupted);
        }
      } else if (!preservePendingDraftFiles) {
        for (const p of prev) {
          uploadControllersRef.current.get(p.id)?.abort();
          uploadControllersRef.current.delete(p.id);
          if (p.preview) URL.revokeObjectURL(p.preview);
        }
      }
      const shouldAdoptPendingFiles = preservePendingDraftFiles
        && migrationSourceCacheKey
        && migrationSourceCacheKey !== draftPendingFilesCacheKey
        && previousAuthScope === draftPendingFilesAuthScope;
      const adoptedPendingFiles = shouldAdoptPendingFiles
        ? adoptDraftPendingFiles(
            migrationSourceCacheKey,
            draftPendingFilesCacheKey,
            previousCacheKey === migrationSourceCacheKey,
          )
        : null;
      draftPendingFilesCacheKeyRef.current = draftPendingFilesCacheKey;
      draftPendingFilesAuthScopeRef.current = draftPendingFilesAuthScope;
      return preservePendingDraftFiles
        ? adoptedPendingFiles ?? getDraftPendingFiles(draftPendingFilesCacheKey)
        : [];
    });
  }, [
    adoptDraftChannel,
    channelId,
    draftPendingFilesAuthScope,
    draftPendingFilesCacheKey,
    migrateDraftFromChannelId,
    preservePendingDraftFiles,
    resetAttachmentSelectionValidation,
  ]);

  const initialAutoFocusDeferredRef = useRef(false);
  // Defer only initial boot mount 1 rAF (deferUntilFirstPage) so first paint skips focus recalc; channel switches & threads focus immediately.
  useEffect(() => {
    // oxlint-disable-next-line react-doctor/no-event-handler -- YMNNE-family: pre-existing non-bug site grandfathered; rule now gates new code (see docs/frontend/render-cost-contract.md)
    if (!autoFocus || (autoFocusMode !== "always" && !ownerWindow.matchMedia?.("(hover: hover)")?.matches)) return;
    const focus = () => { initialAutoFocusDeferredRef.current = true; if (mayTakeFocus(fieldRef.current?.element ?? null)) fieldRef.current?.focus({ preventScroll: autoFocusMode === "desktop" }); };
    if (!deferUntilFirstPage || initialAutoFocusDeferredRef.current || typeof ownerWindow.requestAnimationFrame !== "function") { focus(); return; }
    const frameId = ownerWindow.requestAnimationFrame(focus);
    return () => { ownerWindow.cancelAnimationFrame?.(frameId); };
  }, [autoFocus, autoFocusMode, channelId, deferUntilFirstPage, ownerWindow]);

  useEffect(() => {
    pendingFilesRef.current = pendingFiles;
    if (preservePendingDraftFiles) {
      saveDraftPendingFiles(draftPendingFilesCacheKeyRef.current, pendingFiles);
    }
  }, [pendingFiles, preservePendingDraftFiles]);

  // Picked or uploading attachments, As task on, picked mentions: no silent reload onto a new Web version (utils/reloadSafety).
  const holdsWork = pendingFiles.length > 0 || alsoCreateTask || selectedMentions.length > 0;
  useEffect(() => (holdsWork ? holdReload() : undefined), [holdsWork]);

  useEffect(() => {
    contentRef.current = content;
  }, [content]);

  // Cleanup object URLs and in-flight uploads on unmount
  useEffect(() => {
    if (attachmentSelectionAbortRef.current.signal.aborted) {
      attachmentSelectionAbortRef.current = new AbortController();
    }
    // The container is created once via useRef(new Map) and never
    // reassigned — capture it here so the cleanup reads no `.current`.
    // (pendingFilesRef stays a ref read: its array IS reassigned over time.)
    const uploadControllers = uploadControllersRef.current;
    const formatMessageFn = formatMessageRef.current;
    return () => {
      resetAttachmentSelectionValidation();
      if (preservePendingDraftFiles) {
        const interrupted = markInterruptedUploads(pendingFilesRef.current, formatMessageFn);
        for (const p of pendingFilesRef.current) {
          if (p.uploadStatus === "uploading") {
            uploadControllers.get(p.id)?.abort();
          }
        }
        const currentAuthScope = getDraftPendingFilesAuthScope(useAuthStore.getState().user?.id);
        if (draftPendingFilesAuthScopeRef.current === currentAuthScope) {
          saveDraftPendingFiles(draftPendingFilesCacheKeyRef.current, interrupted);
        }
      } else {
        for (const controller of uploadControllers.values()) {
          controller.abort();
        }
        for (const p of pendingFilesRef.current) {
          if (p.preview) URL.revokeObjectURL(p.preview);
        }
      }
      uploadControllers.clear();
    };
  }, [preservePendingDraftFiles, resetAttachmentSelectionValidation]);

  // Recoverable uploads and mention members are not needed for the first
  // paint; wait for the conversation's first message page (task #17), and
  // right after a join for its idle moment (#proj-frontend:#24).
  const channelFirstPageSettled = useChannelFirstPageSettled(channelId);
  const secondaryLoadsReady = !deferUntilFirstPage || (channelFirstPageSettled && !joinDeferred);
  // Direct-upload sessions outlive a drawer/channel remount. Hydrate only
  // active sessions owned by this member and expose cancellation; without the
  // original File object it is unsafe to pretend that a browser can resume
  // the PUT, so the UI deliberately offers no fake "continue" action.
  // With `resolveChannelId`, `channelId` is only a draft key: the channel is
  // created on first send (e.g. a thread that has no replies yet). Upload
  // sessions are bound to a real channel, so there is nothing to recover until
  // it exists — the same contract attachment uploads already follow.
  const channelExists = !resolveChannelId;
  const refreshRecoverableUploads = useCallback(() => {
    if (!preservePendingDraftFiles || !channelExists) return;
    const generation = recoverableRefreshGenerationRef.current + 1;
    recoverableRefreshGenerationRef.current = generation;
    recoverableRefreshControllerRef.current?.abort();
    const controller = new AbortController();
    recoverableRefreshControllerRef.current = controller;
    void listActiveAttachmentUploads(api, channelId, controller.signal)
      .then((uploads) => {
        if (!controller.signal.aborted && recoverableRefreshGenerationRef.current === generation) {
          const serverIds = new Set(uploads.map((upload) => upload.uploadId));
          for (const uploadId of canceledRecoverableUploadIdsRef.current) {
            if (!serverIds.has(uploadId)) canceledRecoverableUploadIdsRef.current.delete(uploadId);
          }
          const visible = uploads.filter((upload) => !canceledRecoverableUploadIdsRef.current.has(upload.uploadId));
          recoverableUploadsRef.current = visible;
          setRecoverableUploads(visible);
        }
      })
      .catch(() => {
        if (!controller.signal.aborted && recoverableRefreshGenerationRef.current === generation) {
          recoverableUploadsRef.current = [];
          setRecoverableUploads([]);
        }
      });
  }, [channelExists, channelId, preservePendingDraftFiles]);

  useEffect(() => {
    if (!preservePendingDraftFiles || !secondaryLoadsReady) return;
    refreshRecoverableUploads();
    // Set identity is stable (never reassigned) — capture for the cleanup.
    const canceledIds = canceledRecoverableUploadIdsRef.current;
    return () => {
      recoverableRefreshGenerationRef.current += 1;
      recoverableRefreshControllerRef.current?.abort();
      recoverableRefreshControllerRef.current = null;
      recoverableUploadsRef.current = [];
      canceledIds.clear();
    };
  }, [preservePendingDraftFiles, refreshRecoverableUploads, secondaryLoadsReady]);

  useEffect(() => {
    if (!preservePendingDraftFiles) return;
    return subscribeAttachmentUploadChanged((change) => {
      if (change.channelId !== channelId) return;
      if (change.kind === "canceled") {
        canceledRecoverableUploadIdsRef.current.add(change.uploadId);
        const pending = pendingFilesRef.current.find((file) => file.directUploadSession?.uploadId === change.uploadId);
        if (pending) {
          uploadControllersRef.current.get(pending.id)?.abort();
          uploadControllersRef.current.delete(pending.id);
          if (pending.preview) URL.revokeObjectURL(pending.preview);
          const next = pendingFilesRef.current.filter((file) => file.id !== pending.id);
          pendingFilesRef.current = next;
          setPendingFiles(next);
          saveDraftPendingFiles(draftPendingFilesCacheKeyRef.current, next);
        }
        const nextRecoverable = recoverableUploadsRef.current.filter((upload) => upload.uploadId !== change.uploadId);
        recoverableUploadsRef.current = nextRecoverable;
        setRecoverableUploads(nextRecoverable);
      }
      refreshRecoverableUploads();
    });
  }, [channelId, preservePendingDraftFiles, refreshRecoverableUploads]);

  const cancelRecoverableUpload = useCallback(async (uploadId: string) => {
    try {
      await cancelAttachmentUploadSession(api, uploadId);
      notifyAttachmentUploadChanged({ channelId, uploadId, kind: "canceled" });
    } catch {
      // Keep the row visible so a transient failure remains actionable.
    }
  }, [channelId]);
  // Stryker restore all

  // Save draft on content change. Writes local `content` into the external
  // messageStore draft slot — a write-to-external-store sync, not derived local
  // state. no-derived-state-effect pattern-matches the effect shape; FP here.
  // NOTE(task #20): deliberately NOT debounced. The analyzed "second render
  // per key" is unproven — this component's own drafts selector returns a
  // string primitive equal to `content`, which Zustand bails out on — and a
  // debounce opens stale-read windows for the RENDER-TIME draft seed on
  // remount/switch paths. Per render-cost-contract's proof rule, changing this
  // needs a measured render-count RED first (task #19 fixtures).
  // oxlint-disable-next-line react-doctor/no-derived-state-effect, react-doctor/no-effect-chain -- YMNNE-family: pre-existing non-bug site grandfathered; rule now gates new code (see docs/frontend/render-cost-contract.md)
  useEffect(() => {
    setDraft(channelId, content);
  }, [channelId, content, setDraft]);
  // An edit that couldn't be saved (#proj-chat:#55) hands its text here: first, a blank line, then the
  // draft that was there, the caret at the end, and its notice above the box until it is sent or emptied.
  const [handoffNotice, setHandoffNotice] = useState<{ channelId: string; text: string } | null>(null);
  // Emptied, or another conversation's draft now in the box: the notice is done (adjusted while rendering).
  if (handoffNotice && (handoffNotice.channelId !== channelId || !content.trim())) setHandoffNotice(null);
  const takeHandoff = useCallback((handoff: ComposerHandoff) => {
    // Into the stored draft too, at once: a draft restore before the next sync must find the merged text.
    const merged = mergeHandoffIntoDraft(handoff.text, useMessageStore.getState().drafts[channelId] ?? "");
    setDraft(channelId, merged);
    setContent(merged);
    setHandoffNotice({ channelId, text: handoff.notice });
    setTimeout(() => {
      const input = fieldRef.current;
      if (!input) return;
      input.focus({ preventScroll: true });
      const end = input.getValue().length;
      input.setSelection({ start: end, end });
    }, 0);
  }, [channelId, setDraft]);
  useEffect(() => subscribeComposerHandoff(channelId, takeHandoff), [channelId, takeHandoff]);

  const agents = useAgentStore((s) => s.agents);
  const humans = useServerStore((s) => s.members);
  const currentServer = useServerStore((s) => s.current);
  // Starting a mention loads the members early: a private/joint @ list is only the roster (Hands f157b679).
  const mentionStarted = useMentionStartedLatch(membershipChannelId, content);
  const mentionMembersEnabled = loadMentionMembers && (secondaryLoadsReady || mentionStarted);
  const { channelAgents, channelHumans, channelExternalMembers, loading: mentionMembersLoading } = useChannelMembers(membershipChannelId, {
    enabled: mentionMembersEnabled,
  });
  const channels = useChannelStore((s) => s.channels);
  const dmChannels = useChannelStore((s) => s.dmChannels);
  const loungeChannels = useChannelStore((s) => s.loungeChannels);
  const composerChannel = useMemo(
    () => findStoredChannel({ channels, dmChannels, loungeChannels }, channelId),
    [channels, dmChannels, loungeChannels, channelId],
  );
  const isDmComposer = composerChannel?.type === "dm";
  const mentionScopeChannel = useMemo(
    () => findStoredChannel({ channels, dmChannels, loungeChannels }, mentionChannelId || channelId)
      ?? (mentionScopeChannelType ? { type: mentionScopeChannelType } : undefined),
    [channels, dmChannels, loungeChannels, mentionChannelId, channelId, mentionScopeChannelType],
  );
  // A thread composer's own name is "thread"; mentions resolve against the parent channel.
  const pendingMentionChannelName = mentionChannelId && mentionScopeChannel && "name" in mentionScopeChannel && mentionScopeChannel.name
    ? mentionScopeChannel.name
    : channelName;

  const pendingMentionNames = useMemo(() => (pendingMentionActions.length > 0 ? buildMentionMap(agents, humans, channelAgents, channelHumans) : undefined), [pendingMentionActions.length, agents, humans, channelAgents, channelHumans]); // the sent message's names, for the strip
  // #channel autocomplete (state only — filtering done below); the @ picker is declared below its candidates.
  const channel = useAutocomplete(CHANNEL_TRIGGER, "#");
  // useAutocomplete returns a fresh object every render, but these are
  // useCallback-stable — depend on the functions, not the wrapper.
  const { dismiss: dismissChannelPopover, clampIndex: clampChannelIndex, buildInsert: buildChannelInsert, handleKeyDown: handleChannelKeyDown, detect: detectChannelTrigger } = channel;

  // Build channel member ID sets for fast lookup
  const channelMemberIds = useMemo(() => {
    const ids = new Set<string>();
    for (const a of channelAgents) ids.add(a.id);
    for (const h of channelHumans) ids.add(h.id);
    return ids;
  }, [channelAgents, channelHumans]);

  // Add from a mention in a private channel (private_mention_add_v0): whoever
  // may add members here (the Add members button's rule) also gets the
  // server's people and agents outside it, as the "not in this channel" group;
  // the server resolves them for that person alone and offers Add only.
  const privateMentionAddEnabled = useServerFeatureFlag(PRIVATE_MENTION_ADD_FEATURE_FLAG_KEY).enabled;
  // Only a channel the store holds qualifies; the bare `{ type }` fallback never does.
  const mentionAddChannel = mentionScopeChannel && "id" in mentionScopeChannel ? mentionScopeChannel : null;
  // Asked only where it decides something: a private or joint scope with the flag on.
  const mentionAddAuthority = useChannelAuthority(
    privateMentionAddEnabled && isMemberScopedMentionChannel(mentionAddChannel) ? mentionAddChannel?.id : null,
  );
  const addFromPrivateMention = canAddFromPrivateMention({
    enabled: privateMentionAddEnabled,
    channel: mentionAddChannel,
    authority: mentionAddAuthority,
    currentUserId: currentUser?.id,
    currentServerId: currentServer?.id,
    channelHumans,
    serverMembers: humans,
  });

  // Build & filter mention candidates
  const allCandidates = useMemo(() => {
    const byKey = new Map<string, MentionCandidate>();
    const addCandidate = (candidate: MentionCandidate) => {
      byKey.set(`${candidate.type}:${candidate.id}`, candidate);
    };
    const memberScopedMentions = isMemberScopedMentionChannel(mentionScopeChannel);
    if (!memberScopedMentions && currentUser) {
      addCandidate({
        id: currentUser.id,
        name: currentUser.name,
        displayName: currentUser.displayName,
        type: "user",
        avatarUrl: currentUser.avatarUrl,
      });
    }
    if (mentionsServerWide(mentionScopeChannel, addFromPrivateMention)) {
      for (const human of humans) {
        if (currentUser && human.userId === currentUser.id) continue;
        // A Guest joins only its bound channel: not offered outside it (the server leaves it unresolved).
        if (memberScopedMentions && human.role === "guest") continue;
        addCandidate({
          guest: human.role === "guest",
          id: human.userId,
          name: human.name,
          displayName: human.displayName,
          type: "user",
          avatarUrl: human.avatarUrl,
        });
      }
      for (const agent of agents) {
        if (!isAgentInMemberLists(agent)) continue;
        addCandidate({
          id: agent.id,
          serverId: agent.serverId,
          serverName: agent.serverName,
          serverSlug: agent.serverSlug,
          name: agent.name,
          displayName: agent.displayName,
          type: "agent",
          avatarUrl: agent.avatarUrl,
          description: agent.description,
        });
      }
    }
    for (const human of channelHumans) {
      if (currentUser && human.id === currentUser.id) continue;
      addCandidate(channelHumanMentionCandidate(human, currentServer?.id, mentionScopeChannel));
    }
    for (const agent of channelAgents) {
      if (agent.deletedAt) continue;
      addCandidate(channelAgentMentionCandidate(agent, currentServer?.id, mentionScopeChannel));
    }
    for (const external of channelExternalMembers.filter(member => member.mentionable !== false)) {
      // A participant on the IM side — pick the first handle; when the projection
      // has no usable handle fall back to the display name. The composer
      // token must satisfy Raft's `\p{L}\p{N}_-` handle charset
      // (structuredRaftMentionStillAppears rejects a token containing
      // `.`/`'`/etc.), so sanitize every other char to `-`.
      const rawHandle = external.handles.find((h) => h.trim().length > 0)
        ?? external.displayName.replace(/\s+/g, "");
      const handle = rawHandle.replace(/[^\p{L}\p{N}_-]/gu, "-");
      if (!handle) continue;
      addCandidate({
        id: external.id,
        name: handle,
        displayName: external.displayName,
        type: "external",
        avatarUrl: external.avatarUrl,
        // The member's own provider, then its workspace: the workspace tells
        // same-name members of two linked workspaces apart (#231).
        description: externalMemberMentionDescription(external, formatMessage),
        externalProvider: external.provider,
      });
    }
    return [...byKey.values()];
  }, [currentUser, currentServer?.id, humans, agents, channelHumans, channelAgents, channelExternalMembers, mentionScopeChannel, addFromPrivateMention, formatMessage]);

  // Stryker disable all: this block is React wiring from local candidate arrays into
  // the covered composer ranker/worker hook. The behavior surface is pinned by
  // composerSuggestionSearch/mentionCandidates unit tests, channel archive source
  // contracts, the forward-composer DOM autocomplete smoke, and the production
  // build worker-bundling check; mutating useMemo deps here produces equivalent
  // source-level survivors rather than useful behavior gaps.
  // The shared @ picker over the loaded members (a local source: no requests,
  // chat's ranking and grouping unchanged).
  const groupMentionCandidates = useCallback((rankedCandidates: MentionCandidate[]) => chatMentionGroups(buildMentionCandidateGroupsFromRankedCandidates({
    rankedCandidates,
    channelMemberIds,
    threadMessages,
    prioritizeThreadParticipants: Boolean(isChannelThread),
  }), formatMessage), [channelMemberIds, isChannelThread, threadMessages, formatMessage]);
  const mention = useMentionPicker({ source: { local: allCandidates }, group: groupMentionCandidates });
  useMentionListTrace({ channelId, show: mention.show, visible: mention.visible, candidateCount: allCandidates.length, mentionScope: mentionScopeChannel, membersLoaded: mentionMembersEnabled && !mentionMembersLoading });
  // The picker returns a fresh object every render, but these are
  // useCallback-stable — depend on the functions, not the wrapper.
  const { dismiss: dismissMentionPopover, buildInsert: buildMentionInsert, handleKeyDown: handleMentionKeyDown, detect: detectMentionTrigger } = mention;

  // Stryker restore all


  // Channel switches keep MessageInput mounted, so any open autocomplete
  // popover must be cleared explicitly instead of relying on unmount cleanup.
  useEffect(() => {
    // oxlint-disable-next-line react-doctor/no-pass-live-state-to-parent -- resets the @ picker's own state (useMentionPicker), not a parent's; unchanged from before the extraction
    dismissMentionPopover();
    dismissChannelPopover();
  }, [channelId, dismissMentionPopover, dismissChannelPopover]);

  // Stryker disable all: as above, React wiring into the covered ranker.
  const channelAutocompleteCandidates = useMemo(() => {
    const tierOf = (candidate: Channel): number => (candidate.archivedAt ? 2 : candidate.joined ? 0 : 1);
    return channels
      .filter((c) => c.type === "channel" || c.type === "private" || c.type === "joint")
      .sort((a, b) => tierOf(a) - tierOf(b));
  }, [channels]);
  const channelSearchEntries = useMemo(() => {
    return channelAutocompleteCandidates.map((candidate, index): ComposerSuggestionSearchEntry<Channel> => ({
      index,
      tier: candidate.archivedAt ? 2 : candidate.joined ? 0 : 1,
      suggestion: candidate,
      fields: [
        { raw: candidate.name, priority: 0 },
        { raw: candidate.description ?? "", priority: 3 },
      ],
    }));
  }, [channelAutocompleteCandidates]);
  const rankedChannels = useRankedComposerSuggestions(channel.query, channelSearchEntries);
  const filteredChannels = useMemo(
    () => (rankedChannels.length > COMPOSER_SUGGESTION_MAX_RESULTS
      ? rankedChannels.slice(0, COMPOSER_SUGGESTION_MAX_RESULTS)
      : rankedChannels),
    [rankedChannels],
  );
  // Stryker restore all

  // Clamp the index when the filtered list changes (the @ picker clamps its own).
  // The clamp function is useCallback-stable (the `channel` wrapper is a fresh
  // object every render, so depending on it would re-run every keystroke).
  useEffect(() => { clampChannelIndex(filteredChannels.length); }, [clampChannelIndex, filteredChannels.length]);

  // Auto-resize: browser-native `field-sizing: content` when supported, else
  // a rAF-coalesced bounded measurement — see useComposerAutosize (task #20).
  const { autoResize, scheduleAutoResize, cancelScheduledAutoResize } = useComposerAutosize(textareaRef);

  // Native field-sizing follows typography changes automatically; fallback
  // engines need a fresh measurement even when the draft and width stay put.
  useEffect(() => { scheduleAutoResize(); }, [messageBodyFontSize, scheduleAutoResize]);

  // Stryker disable all: focused behavior tests cover sender-name insertion, channel guard, cursor placement, title, and mention dedupe; remaining mutants here are React callback/timer mechanics or jsdom-defensive branches.
  const handleSenderMentionInsert = useCallback((event: Event) => {
    const detail = getSenderMentionInsertDetail(event);
    if (!detail || detail.channelId !== channelId) return;
    // Mobile keyboards require focus to happen synchronously inside the
    // originating tap/long-press gesture. Match a direct textarea tap here:
    // native focus must be allowed to scroll the composer into the shrunken
    // visual viewport. The layout effect below restores only the cursor after
    // React commits, without causing a second scroll.
    const input = fieldRef.current;
    if (input && !input.hasFocus()) input.focus();
    const currentContent = getActiveTextValue();
    // Stryker disable next-line OptionalChaining: the handler only runs while the composer is mounted; no-field fallback is defensive.
    const cursorPos = fieldRef.current?.getSelection().start ?? currentContent.length;
    const { newContent, newCursor } = insertMentionAtCursor(currentContent, cursorPos, detail.mention.name);
    mentionUndoSnapshotRef.current = {
      beforeContent: currentContent,
      beforeMentions: selectedMentionsRef.current,
      beforeCursor: cursorPos,
      afterContent: newContent,
      afterCursor: newCursor,
    };
    pendingSenderMentionCursorRef.current = newCursor;
    replaceActiveTextBlock(newContent, newCursor);
    setSelectedMentions((prev) => {
      const without = prev.filter((item) => item.name !== detail.mention.name);
      return [...without, detail.mention];
    });
    mention.dismiss();
    channel.dismiss();
  }, [channel, channelId, getActiveTextValue, mention, replaceActiveTextBlock]);
  // Stryker restore all

  // Stryker disable all: cursor restoration is a DOM post-commit effect for a custom event; focused behavior tests assert the observable cursor result.
  useLayoutEffect(() => {
    const cursor = pendingSenderMentionCursorRef.current;
    if (cursor === null) return;
    pendingSenderMentionCursorRef.current = null;
    const input = fieldRef.current;
    if (input) {
      input.focus({ preventScroll: true });
      input.setSelection({ start: cursor, end: cursor });
    }
    autoResize();
  }, [autoResize, content]);
  // Stryker restore all

  // Stryker disable all: listener cleanup/deps prevent duplicate/stale DOM subscriptions across remounts, which this focused fixture cannot observe reliably.
  useEffect(() => {
    ownerWindow.addEventListener(SENDER_MENTION_INSERT_EVENT, handleSenderMentionInsert);
    return () => ownerWindow.removeEventListener(SENDER_MENTION_INSERT_EVENT, handleSenderMentionInsert);
  }, [handleSenderMentionInsert, ownerWindow]);
  // Stryker restore all

  // A notice above this composer that goes away hands focus here, the next
  // element, so it doesn't fall to the document (requestComposerFocus). The
  // frame takes it, not the field: hiding a notice is not starting to type,
  // and focusing the textarea would open a phone's keyboard. One Tab from
  // the frame reaches the field.
  useEffect(() => (isObjectWindow ? undefined : registerComposerFocusTarget(channelId, () => composerFrameRef.current)), [channelId, isObjectWindow]);

  // Insert helpers — depend on stable functions + contentRef rather than the
  // per-render `mention`/`channel` wrappers so `onSelect` stays referentially
  // stable across ArrowUp/ArrowDown and keystrokes.
  const doInsertMention = useCallback((candidate: MentionCandidate) => {
    const currentContent = fieldRef.current?.getValue() ?? getActiveTextValue();
    const cursorPos = fieldRef.current?.getSelection().start ?? currentContent.length;
    const insertion = buildMentionInsert(candidate.name, currentContent, cursorPos);
    const newCursor = insertion.newCursor;
    mentionUndoSnapshotRef.current = {
      beforeContent: currentContent,
      beforeMentions: selectedMentionsRef.current,
      beforeCursor: cursorPos,
      afterContent: insertion.newContent,
      afterCursor: insertion.newCursor,
    };
    replaceActiveTextBlock(insertion.newContent, newCursor);
    const selected: MessageMention = {
      type: candidate.type,
      id: candidate.id,
      name: candidate.name,
    };
    setSelectedMentions((prev) => {
      const without = prev.filter((item) => item.name !== selected.name);
      return [...without, selected];
    });
    dismissMentionPopover();
    setTimeout(() => { fieldRef.current?.focus({ preventScroll: true }); fieldRef.current?.setSelection({ start: newCursor, end: newCursor }); }, 0);
  }, [buildMentionInsert, dismissMentionPopover, getActiveTextValue, replaceActiveTextBlock]);

  const doInsertChannel = useCallback((ch: { name: string }) => {
    const currentContent = fieldRef.current?.getValue() ?? getActiveTextValue();
    const cursorPos = fieldRef.current?.getSelection().start ?? currentContent.length;
    const { newContent, newCursor } = buildChannelInsert(ch.name, currentContent, cursorPos);
    replaceActiveTextBlock(newContent, newCursor);
    dismissChannelPopover();
    setTimeout(() => { fieldRef.current?.focus({ preventScroll: true }); fieldRef.current?.setSelection({ start: newCursor, end: newCursor }); }, 0);
  }, [buildChannelInsert, dismissChannelPopover, getActiveTextValue, replaceActiveTextBlock]);

  // File handling
  const startAttachmentUpload = useCallback(async (
    pending: PendingFile,
    origin: { channelId: string; draftCacheKey: string } = {
      channelId: committedComposerOwnershipRef.current?.channelId ?? channelId,
      draftCacheKey: committedComposerOwnershipRef.current?.draftCacheKey ?? draftPendingFilesCacheKey,
    },
    // A send-time upload: the send's snapshot of this file takes the same resized swap.
    onResized?: (swap: (file: PendingFile) => PendingFile) => void,
  ) => {
    const directUploadId = pending.directUploadSession?.uploadId;
    const updatePendingFile = (update: (file: PendingFile) => PendingFile) => {
      if (isCommittedComposerOwner(origin.channelId, origin.draftCacheKey)) {
        setPendingFiles((prev) => prev.map((pf) => pf.id === pending.id ? update(pf) : pf));
        return;
      }
      const saved = getDraftPendingFiles(origin.draftCacheKey);
      const next = saved.length > 0 ? saved : [pending];
      saveDraftPendingFiles(
        origin.draftCacheKey,
        next.map((file) => file.id === pending.id ? update(file) : file),
      );
    };
    uploadControllersRef.current.get(pending.id)?.abort();
    const controller = new AbortController();
    uploadControllersRef.current.set(pending.id, controller);
    quotaRefusedIdsRef.current.delete(pending.id);

    updatePendingFile((file) => ({
      ...file,
      uploadStatus: "uploading",
      uploadProgress: 0,
      attachmentId: undefined,
      uploadError: undefined,
      uploadCanRetry: undefined,
    }));

    // The legacy upload response carries the server-generated raster
    // thumbnail (HEIC → WebP). It is what the chip shows once the upload
    // finishes when this browser cannot decode the local file.
    let serverThumbnailUrl: string | null = null;
    let route: AttachmentUploadRoute | null = pending.directUploadSession ? "direct" : null;
    const uploadStartedAt = Date.now();
    // What is sent: a large photo becomes its resized copy before any byte goes out.
    let { file: uploadFile, preview: uploadPreview } = pending;
    let prepared: PreparedAttachmentFile | null = null;
    const timings: UploadPhaseTimings = {};
    const onProgress = (uploadProgress: number) => updatePendingFile((file) => ({ ...file, uploadProgress }));
    const reportFinished = (error?: unknown) => reportAttachmentUploadFinished({
      route,
      sizeBytes: uploadFile.size,
      durationMs: Date.now() - uploadStartedAt,
      error,
      cancelled: controller.signal.aborted,
      resize: prepared,
      timings,
    });
    try {
      const uploadChannelId = await resolveDeliveryChannelId(controller.signal);
      const attachmentId = await uploadAttachmentFile({
        api,
        file: pending.file,
        channelId: uploadChannelId,
        clientRequestId: pending.uploadClientRequestId,
        previousSession: pending.directUploadSession,
        signal: controller.signal,
        timings,
        onPreparedFile: (result) => {
          prepared = result;
          if (result.outcome !== "resized") return;
          const replaced = uploadPreview;
          const preview = replaced ? URL.createObjectURL(result.file) : null;
          [uploadFile, uploadPreview] = [result.file, preview];
          const swap = (file: PendingFile) => pendingFileWithResizedUpload(file, result, preview);
          updatePendingFile(swap);
          onResized?.(swap);
          if (replaced) URL.revokeObjectURL(replaced);
        },
        onSession: (directUploadSession) => updatePendingFile((file) => ({ ...file, directUploadSession })),
        onProgress,
        onRoute: (chosen) => { route = chosen; },
        legacyUpload: async (legacyFile) => {
          const uploaded = await postLegacyAttachment({
            api,
            channelId: uploadChannelId,
            file: legacyFile,
            signal: controller.signal,
            timings,
            onProgress,
          });
          serverThumbnailUrl = uploaded.thumbnailUrl;
          return uploaded.id;
        },
      });
      updatePendingFile((file) => ({
        ...file,
        uploadStatus: "ready",
        uploadProgress: 100,
        directUploadSession: undefined,
        attachmentId,
        serverThumbnailUrl,
        uploadError: undefined,
        uploadCanRetry: undefined,
      }));
      if (directUploadId) notifyAttachmentUploadChanged({ channelId: origin.channelId, uploadId: directUploadId, kind: "completed" });
      // What's left of the month went down: the upload entries' answer follows (monthlyUploadQuotaStore).
      if (currentServerIsFree()) void resolveAttachmentUploadLimits();
      // Last, so nothing after it can throw into the catch and report twice.
      reportFinished();
      return attachmentId;
    } catch (err) {
      reportFinished(err);
      if (controller.signal.aborted) return null;
      // The month's quota had no room after all (another upload took it since the
      // selection was checked): the file comes off and the upgrade dialog opens,
      // as it would have at selection.
      const quota = uploadQuotaRefusal(err);
      if (quota) {
        quotaRefusedIdsRef.current.add(pending.id);
        const serverId = useServerStore.getState().current?.id;
        if (serverId) noteMonthlyUploadQuota(serverId, quota);
        const shown = isCommittedComposerOwner(origin.channelId, origin.draftCacheKey);
        trackUploadLimitHit({
          limit: "monthly_quota",
          entry: "upload_refused",
          response: shown ? "upgrade_dialog" : "kept_unattached",
          sizes: [uploadFile.size],
        });
        if (shown) {
          if (uploadPreview) URL.revokeObjectURL(uploadPreview);
          setPendingFiles((prev) => prev.filter((pf) => pf.id !== pending.id));
          openUploadUpgrade("upload_monthly_quota", {
            kind: "monthly_quota",
            quota,
            files: [{ name: uploadFile.name, size: uploadFile.size }],
          });
          return null;
        }
      }
      // An unreadable file fails like a network error, but retrying cannot help.
      const unreadable = !quota && !(err instanceof AttachmentUploadClientError) && !(await isFileReadable(uploadFile));
      updatePendingFile((file) => ({
        ...file,
        uploadStatus: "error",
        attachmentId: undefined,
        uploadError: quota || unreadable
          ? formatMessageRef.current({ id: quota ? "upgradeDialog.uploadQuota.title" : "message.composer.fileUnreadable" })
          : formatComposerUploadError(err, formatMessageRef.current),
        uploadCanRetry: quota || unreadable ? false : !(err instanceof AttachmentUploadClientError) || err.retryable,
      }));
      return null;
    } finally {
      if (uploadControllersRef.current.get(pending.id) === controller) {
        uploadControllersRef.current.delete(pending.id);
      }
    }
  }, [channelId, draftPendingFilesCacheKey, isCommittedComposerOwner, resolveDeliveryChannelId]);

  const { queueAttachmentValidation, recheckAttachment } = useAttachmentSelectionValidation({
    pendingFilesRef,
    setPendingFiles,
    setError,
    submittedDraftIntentRef,
    generationRef: attachmentSelectionGenerationRef,
    abortRef: attachmentSelectionAbortRef,
    queueRef: attachmentSelectionQueueRef,
    uploadOnAccept: !resolveChannelId,
    startAttachmentUpload,
  });

  const addFiles = useCallback((files: FileList | File[], entry: "picker" | "drop" | "paste") => {
    // Compact comment composer: comments are text + anchor, never files —
    // drop drags/pastes/picker input at the single entry point.
    if (variant === "compact") return;
    const candidates = Array.from(files);
    if (candidates.length === 0) return;
    // A drop or a paste when the month is used up: the dialog, and nothing attached.
    if (openUpgradeIfMonthUsedUp(entry, candidates.map((file) => file.size))) return;

    // Show the local files before the server-owned ceiling resolves. This state
    // is deliberately "validating", not "uploading": no network transfer has
    // started and the files are not sendable yet.
    const provisionalFiles: PendingFile[] = candidates.map((file) => ({
      id: `${file.name}-${file.size}-${file.lastModified}-${Math.random().toString(36).slice(2)}`,
      file,
      preview: isPreviewableImageFile(file) ? URL.createObjectURL(file) : null,
      uploadStatus: "validating",
      uploadProgress: 0,
      uploadClientRequestId: crypto.randomUUID(),
    }));

    submittedDraftIntentRef.current = null;
    pendingFilesRef.current = [...pendingFilesRef.current, ...provisionalFiles];
    setPendingFiles((prev) => [...prev, ...provisionalFiles]);
    for (const pending of provisionalFiles) {
      const preview = pending.preview;
      if (preview) {
        void readLocalImageDimensions(preview).then((probe) => {
          setPendingFiles((prev) => prev.map((pf) => {
            // A resized upload replaced the preview (and its size) meanwhile.
            if (pf.id !== pending.id || pf.preview !== preview) return pf;
            return probe.decoded
              ? { ...pf, previewDecoded: true, previewWidth: probe.width, previewHeight: probe.height }
              : { ...pf, failedPreviewSrcs: [...(pf.failedPreviewSrcs ?? []), preview] };
          }));
        });
      }
    }

    queueAttachmentValidation(new Map(provisionalFiles.map((file) => [file.id, entry])), "pick");
  }, [queueAttachmentValidation, variant]);

  const handleAttachmentPickerChange = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.currentTarget.files;
    if (files && files.length > 0) {
      // Keep focus through the toolbar tap so mobile browsers reliably open
      // the native picker, then release it as soon as a selection returns.
      // iOS otherwise restores the textarea as the active element, leaves the
      // software keyboard open, and the new attachment row can push the
      // composer below the shrunken visual viewport.
      fieldRef.current?.blur();
      void addFiles(files, "picker");
    }
    e.currentTarget.value = "";
  }, [addFiles]);
  // A stable identity for <ComposerFilePickers> (memoized) that always runs
  // the latest handler.
  const attachmentPickerChangeRef = useRef(handleAttachmentPickerChange);
  attachmentPickerChangeRef.current = handleAttachmentPickerChange;
  const stableAttachmentPickerChange = useCallback((e: ChangeEvent<HTMLInputElement>) => {
    attachmentPickerChangeRef.current(e);
  }, []);

  const discardsInFlight = useRef(new Set<string>());
  const handleRemovePendingFile = useCallback(async (pendingId: string) => {
    const removed = pendingFilesRef.current.find((file) => file.id === pendingId);
    if (!removed || discardsInFlight.current.has(pendingId)) return;
    submittedDraftIntentRef.current = null;
    uploadControllersRef.current.get(pendingId)?.abort();
    uploadControllersRef.current.delete(pendingId);

    const updateDraft = (update: (files: PendingFile[]) => PendingFile[]) => {
      if (isCommittedComposerOwner(channelId, draftPendingFilesCacheKey)) {
        // The ref too, at once: a check of this file answering before the
        // state effect runs reads the ref, and would upload a removed file.
        pendingFilesRef.current = update(pendingFilesRef.current);
        setPendingFiles(update);
      } else saveDraftPendingFiles(draftPendingFilesCacheKey, update(getDraftPendingFiles(draftPendingFilesCacheKey)));
    };
    if (!await discardDraftAttachment(removed, channelId, discardsInFlight.current, updateDraft, formatMessage)) return;
    updateDraft(files => files.filter(file => file.id !== pendingId));
  }, [channelId, draftPendingFilesCacheKey, formatMessage, isCommittedComposerOwner]);

  // Retry on a file whose ceiling couldn't be checked: the button goes away
  // while it is checked, so a keyboard press on it (a mouse press never takes
  // focus) hands focus back to the text box rather than dropping it to the page.
  const handleRecheckAttachment = useCallback((id: string, retryHadFocus: boolean) => {
    recheckAttachment(id);
    if (retryHadFocus) fieldRef.current?.focus();
  }, [recheckAttachment]);

  const retryFile = useCallback((id: string) => {
    const pending = pendingFilesRef.current.find((pf) => pf.id === id);
    if (pending) {
      // Retrying is the answer to the composer's error (e.g. "upload it again"): clear it.
      setError("");
      void startAttachmentUpload(pending);
    }
  }, [startAttachmentUpload]);

  const openDraftImagePreview = useCallback((attachmentId: string) => {
    const readyImages: MessageAttachment[] = pendingFilesRef.current
      .filter((pf) => getPendingFileDisplayPreview(pf) && pf.uploadStatus === "ready" && pf.attachmentId)
      .map((pf) => {
        const localPreviewUrl = getPendingFileLocalPreview(pf);
        return {
          id: pf.attachmentId!,
          filename: pf.file.name,
          mimeType: pf.file.type,
          sizeBytes: pf.file.size,
          width: pf.previewWidth ?? null,
          height: pf.previewHeight ?? null,
          thumbnailUrl: localPreviewUrl ? null : pf.serverThumbnailUrl ?? null,
          localPreviewUrl,
        };
      });
    const imageIndex = readyImages.findIndex((attachment) => attachment.id === attachmentId);
    if (imageIndex >= 0) {
      useImageLightboxStore.getState().open(readyImages, imageIndex);
    }
  }, []);

  const handleFieldChange = useCallback((val: string, cursorPos: number) => {
    const undoSnapshot = mentionUndoSnapshotRef.current;
    if (undoSnapshot && val !== undoSnapshot.afterContent) {
      mentionUndoSnapshotRef.current = null;
    }
    submittedDraftIntentRef.current = null;
    lastSyncedValueRef.current = val;
    setContent(val);
    setSelectedMentions((prev) => prev.filter((selected) => mentionStillAppears(val, selected)));
    // Scheduled, not synchronous: the keystroke must not pay for a layout pass
    // before the character can paint (see autoResize above).
    scheduleAutoResize();

    if (plainText) return;
    const textBeforeCursor = val.slice(0, cursorPos);
    if (detectMentionTrigger(textBeforeCursor, cursorPos)) {
      dismissChannelPopover();
    } else if (!detectChannelTrigger(textBeforeCursor, cursorPos)) {
      // Neither matched — both are already dismissed by detect()
    }
  }, [scheduleAutoResize, plainText, detectMentionTrigger, detectChannelTrigger, dismissChannelPopover]);

  const handleChange = useCallback((e: React.ChangeEvent<HTMLTextAreaElement>) => handleFieldChange(e.target.value, e.target.selectionStart), [handleFieldChange]);
  const syncPlainValue = useCallback((val: string) => {
    lastSyncedValueRef.current = val; contentRef.current = val; submittedDraftIntentRef.current = null;
    setContent(val); setSelectedMentions((prev) => prev.filter((s) => mentionStillAppears(val, s))); scheduleAutoResize();
  }, [scheduleAutoResize]);
  /** Takes text written into the box without an input event into `content` (task #136). */
  const adoptBypassedComposerValue = useCallback(() => {
    const input = fieldRef.current;
    if (input && !isQuoteBlockField(input) && input.getValue() !== lastSyncedValueRef.current) syncPlainValue(input.getValue());
  }, [syncPlainValue]);
  const syncVoiceDictationValue = useCallback((val: string, caret: number) => (quoteCtrl.isSegmented ? replaceActiveTextBlock(val, caret) : syncPlainValue(val)), [quoteCtrl.isSegmented, replaceActiveTextBlock, syncPlainValue]);
  const getVoiceDictationTextarea = useCallback(() => textareaRef.current, []);
  const getVoiceDictationValue = useCallback(() => (quoteCtrl.isSegmented ? getActiveTextValue() : (fieldRef.current?.getValue() ?? contentRef.current)), [getActiveTextValue, quoteCtrl.isSegmented]);
  const voiceDictation = useComposerVoiceDictation({ channelId, adoptedFromChannelId: migrateDraftFromChannelId, variant, disabled: submitDisabled || conversionBlocked, maxLength, fieldRef, getValue: getVoiceDictationValue, syncComposerValue: syncVoiceDictationValue, onAfterCompositionEnd: adoptBypassedComposerValue, ownerWindow });

  const handleSegmentedActiveTextChange = useCallback((val: string, cursorPos: number) => {
    const undoSnapshot = mentionUndoSnapshotRef.current;
    if (undoSnapshot && val !== undoSnapshot.afterContent) {
      mentionUndoSnapshotRef.current = null;
    }
    submittedDraftIntentRef.current = null;
    setSelectedMentions((prev) => prev.filter((selected) => mentionStillAppears(contentRef.current, selected)));
    if (plainText) return;
    const textBeforeCursor = val.slice(0, cursorPos);
    if (detectMentionTrigger(textBeforeCursor, cursorPos)) {
      dismissChannelPopover();
    } else {
      detectChannelTrigger(textBeforeCursor, cursorPos);
    }
  }, [plainText, detectMentionTrigger, detectChannelTrigger, dismissChannelPopover]);

  const handleSegmentedTextChange = useCallback((blockId: string, value: string, cursorPos: number, el: HTMLTextAreaElement) => {
    handleQuoteTextBlockChange(blockId, value, cursorPos, el, handleSegmentedActiveTextChange);
  }, [handleQuoteTextBlockChange, handleSegmentedActiveTextChange]);

  // The box can change behind our back with no render to notice it, so Send
  // would stay disabled: check whenever the caret moves in it, it gains focus,
  // or an input method finishes.
  useEffect(() => {
    const onSelectionChange = () => {
      if (fieldRef.current?.hasFocus()) adoptBypassedComposerValue();
    };
    ownerDocument.addEventListener("selectionchange", onSelectionChange);
    return () => ownerDocument.removeEventListener("selectionchange", onSelectionChange);
  }, [adoptBypassedComposerValue, ownerDocument]);

  // Handle pasting copied files from the OS clipboard into the attachment flow.
  /** A paste of files attaches them; true when it carried any. */
  const takePastedFiles = useCallback((data: DataTransfer | null) => {
    const pastedFiles = extractClipboardFiles(data);
    // Copied into memory now: the clipboard File can become unreadable once the event ends.
    if (pastedFiles.length > 0) void materializePastedFiles(pastedFiles).then(({ files, unreadable }) => {
      if (unreadable) setError(formatMessageRef.current({ id: "message.composer.fileUnreadable" }));
      if (files.length > 0) addFiles(files, "paste");
    });
    return pastedFiles.length > 0;
  }, [addFiles]);
  const handlePaste = useCallback((e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    if (takePastedFiles(e.clipboardData)) { e.preventDefault(); return; }
    // Plain text goes in from the paste event itself (task #777). Chrome
    // reads the clipboard a second time to insert, and a dictation tool that
    // pastes then restores the old clipboard (Typeless) can swap it in
    // between: Chrome then inserts nothing and the sentence is lost.
    if (insertPastedText(textareaComposerField(e.currentTarget), e.clipboardData)) e.preventDefault();
  }, [takePastedFiles]);
  const handleEditorPaste = useCallback((e: ClipboardEvent) => takePastedFiles(e.clipboardData), [takePastedFiles]);

  // ── Drag-and-drop file upload ──────────────────────────────────────
  // tygg / cindyz 2026-05-06 #proj-uiux task #121:
  //   "input box 应该可以支持文件拖拽上传，这个小心点做"
  //
  // The "small care" cindyz called for translates to four things:
  //   1. Only react to file drags. Text drags must not trigger the overlay
  //      or push 0-byte files into pendingFiles. We gate on
  //      `dataTransfer.types.includes("Files")` (set by the browser only
  //      when the OS-level drag carries files).
  //   2. Don't flicker the overlay when the cursor crosses nested children
  //      inside the composer (textarea, attachment chips, send button).
  //      `dragenter` / `dragleave` fire on every parent/child crossing —
  //      track an enter-count ref and only hide when it returns to 0.
  //   3. Don't conflict with the existing paste path. Both reuse `addFiles`,
  //      which already enforces the per-file size cap, the empty-file
  //      reject, and the message attachment cap.
  //   4. No-op on touch devices. Touch doesn't fire HTML5 drag events at
  //      all, so the overlay simply never appears — no extra mobile guard
  //      needed.
  const [isDraggingFiles, setIsDraggingFiles] = useState(false);
  const dragCounterRef = useRef(0);

  const isFileDrag = (e: React.DragEvent): boolean => {
    if (!e.dataTransfer) return false;
    // `types` is a DOMStringList; spec guarantees "Files" when the OS-level
    // drag is files. Text drags carry "text/plain" / "text/html" instead.
    return Array.from(e.dataTransfer.types).includes("Files");
  };

  // Compact (comment composer): file drags must show NO attach affordance
  // (Dozy review of 09b5292e) — but dragover/drop still need preventDefault,
  // otherwise releasing a file over the composer triggers the browser's
  // default "open file" navigation. So compact swallows the drag with a
  // "none" drop cursor, never tracks counters, never reveals the overlay,
  // never adds files.
  const handleDragEnter = useCallback((e: React.DragEvent) => {
    if (!isFileDrag(e)) return;
    e.preventDefault();
    if (variant === "compact") return;
    dragCounterRef.current += 1;
    if (dragCounterRef.current === 1) setIsDraggingFiles(true);
  }, [variant]);

  const handleDragLeave = useCallback((e: React.DragEvent) => {
    if (!isFileDrag(e)) return;
    e.preventDefault();
    if (variant === "compact") return;
    dragCounterRef.current -= 1;
    if (dragCounterRef.current <= 0) {
      dragCounterRef.current = 0;
      setIsDraggingFiles(false);
    }
  }, [variant]);

  const handleDragOver = useCallback((e: React.DragEvent) => {
    if (!isFileDrag(e)) return;
    // Required to allow the drop event. Without preventDefault on dragover
    // the browser falls back to its default "open file" behavior (which
    // would navigate the tab away from Slock — exactly the disaster
    // cindyz's "小心点做" is asking us to avoid).
    e.preventDefault();
    e.dataTransfer.dropEffect = variant === "compact" ? "none" : "copy";
  }, [variant]);

  const handleDrop = useCallback((e: React.DragEvent) => {
    if (!isFileDrag(e)) return;
    e.preventDefault();
    if (variant === "compact") return;
    dragCounterRef.current = 0;
    setIsDraggingFiles(false);

    // Folder filter — cindyz #proj-uiux:040edcd0 follow-up:
    //   "现在好像一整个文件夹拖入也是会显示 overlay?".
    //
    // The overlay can't be suppressed during drag (DataTransfer.items only
    // exposes `kind`/`type` synchronously, not the underlying File-vs-Folder
    // distinction — `webkitGetAsEntry()` is what tells you that, and it's
    // only safely callable on drop in some browsers). So we let the overlay
    // reveal, then on drop we walk the items, identify folders via
    // `webkitGetAsEntry()`, skip them, and surface a clear error so the
    // user knows what happened. Without this, dropping a folder would
    // produce a 0-byte phantom File which `addFiles` rejects as "Empty
    // files cannot be uploaded." — accurate but confusing.
    let folderSkipped = false;
    const items = e.dataTransfer.items;
    if (items && items.length > 0) {
      const fileItems: File[] = [];
      const seen = new Set<string>();
      for (const item of Array.from(items)) {
        if (item.kind !== "file") continue;
        const entry = (item as { webkitGetAsEntry?: () => { isDirectory: boolean } | null })
          .webkitGetAsEntry?.();
        if (entry && entry.isDirectory) {
          folderSkipped = true;
          continue;
        }
        const file = item.getAsFile();
        if (!file) continue;
        const key = `${file.name}::${file.size}::${file.type}`;
        if (seen.has(key)) continue;
        seen.add(key);
        fileItems.push(file);
      }
      if (fileItems.length > 0) void addFiles(fileItems, "drop");
      if (folderSkipped && fileItems.length === 0) {
        setError(formatMessageRef.current({ id: "message.composer.foldersCantUpload" }));
      } else if (folderSkipped) {
        // Mixed drop: at least one real file went through, plus at least
        // one folder was skipped. Best-effort: surface a softer notice.
        setError(formatMessageRef.current({ id: "message.composer.foldersSkipped" }));
      }
      return;
    }
    // Fallback for browsers / events without `items` — use `files` directly.
    // No way to tell folders apart in this branch; addFiles' empty-file
    // reject will catch most cases.
    const fallback = e.dataTransfer.files ? Array.from(e.dataTransfer.files) : [];
    if (fallback.length > 0) void addFiles(fallback, "drop");
  }, [addFiles, variant]);

  const restoreFailedSendDraft = useCallback((
    failedContent: string,
    failedMentions: MessageMention[],
    targetChannelId: string,
    targetDraftCacheKey: string,
    failedFiles: PendingFile[] = [],
  ): "restored" | "aside" | "elsewhere" => {
    // The request may settle after the user has switched threads. Restore into
    // the channel that owned the send, never into whichever composer happens
    // to be visible when the failure callback runs.
    const committedOwner = committedComposerOwnershipRef.current;
    const isCurrentComposer = isCommittedComposerOwner(targetChannelId, targetDraftCacheKey);
    const currentDraft = isCurrentComposer
      ? contentRef.current
      : useMessageStore.getState().drafts[targetChannelId] ?? "";
    if (isCurrentComposer && currentDraft && committedOwner) { // Typed since: aside, never merged (#triage:#791).
      keepFailedSendAside({ channelId: committedOwner.channelId, draftCacheKey: committedOwner.draftCacheKey, text: failedContent, mentions: failedMentions, files: failedFiles });
      return "aside";
    }
    const restoredContent = mergeFailedSendIntoDraft(failedContent, currentDraft);
    if (isCurrentComposer && committedOwner && committedOwner.channelId !== targetChannelId) {
      useMessageStore.getState().setDraft(committedOwner.channelId, restoredContent);
      useMessageStore.getState().clearDraft(targetChannelId);
    } else {
      useMessageStore.getState().setDraft(targetChannelId, restoredContent);
    }
    const previousMentions = failedSendMentionsByDraftKey.get(targetDraftCacheKey) ?? [];
    const mergedMentions = mergeFailedSendMentions(previousMentions, failedMentions);
    if (!isCurrentComposer) {
      failedSendMentionsByDraftKey.set(
        targetDraftCacheKey,
        mergedMentions.filter((mention) => mentionStillAppears(restoredContent, mention)),
      );
      return "elsewhere";
    }
    failedSendMentionsByDraftKey.delete(targetDraftCacheKey);
    const currentDraftCacheKey = committedOwner?.draftCacheKey;
    if (isCurrentComposer && currentDraftCacheKey && currentDraftCacheKey !== targetDraftCacheKey) {
      failedSendMentionsByDraftKey.set(
        currentDraftCacheKey,
        mergedMentions.filter((mention) => mentionStillAppears(restoredContent, mention)),
      );
    }
    contentRef.current = restoredContent;
    setContent(restoredContent);
    setSelectedMentions((currentMentions) => {
      return mergeFailedSendMentions(mergedMentions, currentMentions)
        .filter((mention) => mentionStillAppears(restoredContent, mention));
    });
    return "restored";
  }, [isCommittedComposerOwner, keepFailedSendAside]);

  const handleSubmit = useCallback(async (e: React.FormEvent | ComposerKeyboardEvent, options?: { forceAsTask?: boolean }) => {
    // Taken before any await: a tap on Send set it just before this submit.
    const sentByTouch = touchSendRef.current;
    touchSendRef.current = false;
    e.preventDefault();
    if (submitDisabled || submitBusy || readChannelConversionBlocked(membershipChannelId)) return;
    const blockingFileErrorId = (files: readonly PendingFile[]) =>
      files.some((pf) => pf.uploadStatus === "validating") ? "message.composer.waitForAttachmentChecks"
      : files.some((pf) => pf.uploadStatus === "uploading") ? "message.composer.waitForUploads"
      : files.some((pf) => pf.notAttached) ? "message.composer.removeNotAttached"
      : files.some((pf) => pf.uploadStatus === "error") ? "message.composer.removeOrRetryBeforeSend"
      : null;
    const preFlushFileErrorId = blockingFileErrorId(pendingFilesRef.current);
    if (preFlushFileErrorId) { setError(formatMessage({ id: preFlushFileErrorId })); return; }
    const submittedComposerChannelId = channelId;
    const submittedDraftPendingFilesCacheKey = draftPendingFilesCacheKey;
    const preparedDictation = voiceDictation.flushBeforeSubmit();
    const submitDictation = "then" in preparedDictation ? await preparedDictation : preparedDictation;
    if (submitDictation.status === "cancelled") return;
    if (submitDictation.waited && (!isCommittedComposerOwner(submittedComposerChannelId, submittedDraftPendingFilesCacheKey) || readChannelConversionBlocked(membershipChannelId))) return;
    const flushedDictation = submitDictation.flushedDeferredFinal || submitDictation.waited;
    // Send what the box shows. Text written into it without an input event
    // since the last sync (a dictation tool that writes without one) is not in
    // `content` yet; sending `content` alone would leave that text in the box
    // and the clear below would adopt it back together with what was just sent,
    // which then rode along with the next message (#triage:#501).
    const boxValue = fieldRef.current?.getValue();
    const currentPendingFiles = submitDictation.waited ? pendingFilesRef.current : pendingFiles;
    const hasFiles = currentPendingFiles.length > 0;
    const segmentedPayload = quoteCtrl.isSegmented
      ? buildQuoteSendPayload(
          formatMessage({ id: "message.composer.attachmentsOnlyBody" }, { count: currentPendingFiles.length }),
          hasFiles,
        )
      : null;
    const sendContent = segmentedPayload
      ? segmentedPayload.serializedDraft
      : (boxValue !== undefined && (flushedDictation || boxValue !== lastSyncedValueRef.current || lastSyncedValueRef.current !== content) ? boxValue : (flushedDictation ? contentRef.current : content));
    const hasContent = segmentedPayload ? segmentedPayload.hasReplyText : sendContent.trim().length > 0;
    if (!hasContent && !hasFiles && !(allowEmptySubmit && onSendOverride)) return;
    const submitAsTask = alsoCreateTask || options?.forceAsTask === true;
    const postFlushFileErrorId = blockingFileErrorId(currentPendingFiles);
    if (postFlushFileErrorId) { setError(formatMessage({ id: postFlushFileErrorId })); return; }

    const msg = sendContent;
    const mentionsToSend = selectedMentions.filter((selected) => mentionStillAppears(msg, selected));
    let filesToSend = [...currentPendingFiles];
    // Stryker disable all: source contract pins this stale-render duplicate-submit guard; the duplicate window is same-draft event replay before React state flush.
    const submittedDraftIntent = JSON.stringify({
      channelId,
      content: msg,
      attachmentIds: filesToSend.map((file) => file.attachmentId ?? `pending:${file.id}`),
      submitAsTask,
      mentions: mentionsToSend.map((mention) => `${mention.type}:${mention.id}:${mention.name}`),
    });
    if (submittedDraftIntentRef.current === submittedDraftIntent) {
      return;
    }
    submittedDraftIntentRef.current = submittedDraftIntent;
    // Stryker restore all
    let deliveryChannelId: string;
    try {
      deliveryChannelId = await resolveDeliveryChannelId();
    } catch (err) {
      submittedDraftIntentRef.current = releaseSubmittedDraftIntent(
        submittedDraftIntentRef.current,
        submittedDraftIntent,
      );
      const outageId = primaryUnavailableMessageId(err, "write");
      const errorMessage = outageId ? formatMessage({ id: outageId }) :
        typeof err === "object" &&
        err !== null &&
        "response" in err &&
        typeof (err as { response?: { data?: { error?: string } } }).response?.data?.error === "string"
          ? (err as { response?: { data?: { error?: string } } }).response!.data!.error!
          : formatMessage({ id: "message.composer.failedCreateThread" });
      if (isCommittedComposerOwner(submittedComposerChannelId, submittedDraftPendingFilesCacheKey)) {
        setError(errorMessage);
      }
      return;
    }
    const uploadedByPendingId = new Map<string, string>();
    const queuedFiles = filesToSend.filter((file) => file.uploadStatus === "queued");
    if (queuedFiles.length > 0) {
      // A resized photo's original preview URL is revoked: the optimistic row must use the resized file's.
      const resizedSwaps = new Map<string, (file: PendingFile) => PendingFile>();
      const uploadedIds = await Promise.all(queuedFiles.map((file) => startAttachmentUpload(file, {
        channelId: submittedComposerChannelId,
        draftCacheKey: submittedDraftPendingFilesCacheKey,
      }, (swap) => resizedSwaps.set(file.id, swap))));
      for (let index = 0; index < queuedFiles.length; index += 1) {
        const attachmentId = uploadedIds[index];
        if (attachmentId) uploadedByPendingId.set(queuedFiles[index]!.id, attachmentId);
      }
      if (uploadedByPendingId.size !== queuedFiles.length) {
        submittedDraftIntentRef.current = releaseSubmittedDraftIntent(
          submittedDraftIntentRef.current,
          submittedDraftIntent,
        );
        // A file the quota refused came off with the upgrade dialog; only another failure is something to retry.
        const failedToRetry = queuedFiles.some((file) => !uploadedByPendingId.has(file.id) && !quotaRefusedIdsRef.current.has(file.id));
        if (failedToRetry && isCommittedComposerOwner(submittedComposerChannelId, submittedDraftPendingFilesCacheKey)) {
          setError(formatMessage({ id: "message.composer.removeOrRetryBeforeSend" }));
        }
        return;
      }
      filesToSend = filesToSend.map((sent) => {
        const attachmentId = uploadedByPendingId.get(sent.id);
        const file = resizedSwaps.get(sent.id)?.(sent) ?? sent;
        return attachmentId
          ? {
              ...file,
              uploadStatus: "ready",
              uploadProgress: 100,
              attachmentId,
              uploadError: undefined,
            }
          : file;
      });
    }
    const attachmentIds = filesToSend.map((file) => file.attachmentId);
    if (hasFiles && attachmentIds.some((id) => !id)) {
      submittedDraftIntentRef.current = releaseSubmittedDraftIntent(
        submittedDraftIntentRef.current,
        submittedDraftIntent,
      );
      if (isCommittedComposerOwner(submittedComposerChannelId, submittedDraftPendingFilesCacheKey)) {
        setError(formatMessage({ id: "message.composer.waitForUploads" }));
      }
      return;
    }
    if (readChannelConversionBlocked(membershipChannelId)) {
      submittedDraftIntentRef.current = releaseSubmittedDraftIntent(submittedDraftIntentRef.current, submittedDraftIntent);
      return;
    }
    const submittedInput = fieldRef.current;
    // Enter, and a finger's tap on Send, keep the keyboard up for the next
    // message (every chat app does); a mouse click on Send lets focus go.
    const keepComposerFocused = e.type === "keydown" || sentByTouch;
    // The box's text is taken (above): the clear below empties it rather than adopting it back.
    if (submittedInput) lastSyncedValueRef.current = submittedInput.getValue();
    voiceDictation.reportSubmitted(msg); resetQuoteBlocks();
    contentRef.current = "";
    setContent("");
    setHandoffNotice(null);
    setSelectedMentions([]);
    clearDraft(channelId);
    // Stryker disable next-line ArrayDeclaration: clearing the draft-pending cache is pinned by the remount/send DOM test; `setPendingFiles([])` also keeps the in-memory chip state clear.
    saveDraftPendingFiles(draftPendingFilesCacheKeyRef.current, []);
    setPendingFiles([]);
    dismissMentionPopover();
    dismissChannelPopover();
    collapseExpanded();
    // Cancel the measurement queued by the last keystroke so it cannot run
    // after this clear and overwrite the height (task #513).
    cancelScheduledAutoResize();
    if (textareaRef.current) textareaRef.current.style.height = "";
    if (submittedInput && !keepComposerFocused) submittedInput.blur();
    if (segmentedPayload && keepComposerFocused) {
      setTimeout(() => fieldRef.current?.focus({ preventScroll: true }), 0);
    }

    // Override path (compact comment composer): the caller owns delivery and
    // list refresh; no optimistic row exists to reconcile. Failure restores
    // the typed content + mentions exactly like the store path below.
    if (onSendOverride) {
      try {
        await onWillSend?.();
        if (readChannelConversionBlocked(membershipChannelId)) throw new Error(conversionBlockedMessage);
        setError("");
        await onSendOverride(msg, mentionsToSend);
      } catch (err) {
        submittedDraftIntentRef.current = releaseSubmittedDraftIntent(
          submittedDraftIntentRef.current,
          submittedDraftIntent,
        );
        const isCurrentComposer = restoreFailedSendDraft(
          msg,
          mentionsToSend,
          submittedComposerChannelId,
          submittedDraftPendingFilesCacheKey,
        ) !== "elsewhere";
        if (isCurrentComposer && submittedInput && mayTakeFocus(submittedInput.element)) submittedInput.focus();
        // The server's sentence (peer_not_member only picked wording), else the generic line.
        const errorMessage = err instanceof ComposerSendRefusal
          ? err.sentence
          : refusalSentenceOf(err) ?? formatMessage({ id: primaryUnavailableMessageId(err, "write") ?? "message.composer.failedToSend" });
        if (isCurrentComposer) setError(errorMessage);
      }
      return;
    }

    // Stryker disable next-line all: attachment-only fallback copy predates the stale-submit guard; this source oracle is not a DOM copy test.
    const messageContent = segmentedPayload
      ? segmentedPayload.messageContent
      : (hasContent
          ? msg
          : formatMessage({ id: "message.composer.attachmentsOnlyBody" }, { count: filesToSend.length }));
    const optimisticResolvedQuotes = segmentedPayload?.optimisticResolvedQuotes;
    const optimisticDraft = createOptimisticMessageDraft();
    const optimisticId = optimisticDraft.id;

    try {
      await onWillSend?.();
      if (readChannelConversionBlocked(membershipChannelId)) throw new Error(conversionBlockedMessage);
      setError("");
      setUnresolvedMentionHandles([]);
      setDeliveryWarnings([]);

      // Create optimistic message immediately. Images get local blob previews; other files get filename cards.
      const optimisticAttachments = filesToSend.map((pf, i) => ({
        id: `optimistic-att-${i}`,
        filename: pf.file.name,
        mimeType: pf.file.type,
        sizeBytes: pf.file.size,
        width: pf.previewWidth ?? null,
        height: pf.previewHeight ?? null,
        // Only a preview this browser decoded; an undecodable one (HEIC
        // outside Safari) would paint a broken image in the timeline.
        localPreviewUrl: getPendingFileLocalPreview(pf),
        thumbnailUrl: pf.serverThumbnailUrl ?? null,
      }));
      addOptimisticMessage({
        id: optimisticId,
        channelId: deliveryChannelId,
        randomId: optimisticDraft.randomId,
        senderType: "user",
        senderId: currentUser?.id || "",
        senderName: currentUser?.displayName || currentUser?.name || formatMessage({ id: "message.author.you" }),
        // Stryker disable next-line all: optimistic row message type predates the stale-submit guard and is covered by reconciliation tests.
        messageType: "chat",
        content: messageContent,
        mentions: hasContent ? mentionsToSend : undefined,
        createdAt: optimisticDraft.createdAt,
        ...(optimisticResolvedQuotes ? { resolvedQuotes: optimisticResolvedQuotes } : {}),
        // Stryker disable next-line all: optimistic attachment shape is covered by reconciliation/attachment tests outside this mobile keyboard oracle.
        attachments: optimisticAttachments.length > 0 ? optimisticAttachments : undefined,
      });

      // Send message with already-uploaded attachment ids — server response
      // arrives via socket, which auto-replaces the optimistic message.
      // Stryker disable next-line MethodExpression: the preceding missing-id guard makes the defensive filter equivalent for UI submits; behavior tests pin the forwarded ids.
      const sendResult = await sendMessage(deliveryChannelId, messageContent, attachmentIds.filter((id): id is string => Boolean(id)), submitAsTask || undefined, optimisticId, optimisticDraft.randomId, hasContent ? mentionsToSend : undefined);
      onChannelResolved?.(deliveryChannelId);
      setPendingMentionActions(sendResult.pendingMentionActions);
      setUnresolvedMentionHandles(sendResult.unresolvedMentionHandles ?? []);
      setDeliveryWarnings(sendResult.deliveryWarnings ?? []);
      setPendingMentionActionState({});
      setPendingMentionActionRemoving({});
      setPendingMentionActionExecuting({});
      setMentionActionNotice("");
      // Do not revoke image blob URLs here. The message store preserves them
      // through the optimistic -> persisted handoff so sent images do not
      // flash/reload when the server ack replaces the local row.

      if (alsoCreateTask) {
        // Stryker disable next-line all: checkbox reset predates the stale-submit guard; shortcut/source tests cover task-submit wiring.
        setAlsoCreateTask(false);
      }
    } catch (err) {
      // The echo already landed: the server has it, only the reply was lost.
      // Treat it as sent (no sendResult, so no mention/delivery strips).
      if (isSendAlreadyEchoed(deliveryChannelId, optimisticDraft.randomId)) {
        removeOptimisticMessage(optimisticId, deliveryChannelId); // no-op once the echo swapped it; never leaves a row stuck sending
        onChannelResolved?.(deliveryChannelId);
        if (alsoCreateTask) setAlsoCreateTask(false);
        console.error("Send reply failed after its echo landed:", err);
        return;
      }
      // Remove optimistic message on failure, restore content
      submittedDraftIntentRef.current = releaseSubmittedDraftIntent(
        submittedDraftIntentRef.current,
        submittedDraftIntent,
      );
      removeOptimisticMessage(optimisticId, deliveryChannelId);
      const response = getApiErrorResponse(err);
      // A dead attachment id fails every resend: those files come back as failed uploads to re-upload.
      const restoredFiles = markDeadAttachmentsForReupload(filesToSend, response, formatMessage);
      // Kept aside (text typed since): its files stay with its text, out of the box (#triage:#791).
      const restored = restoreFailedSendDraft(
        msg,
        mentionsToSend,
        submittedComposerChannelId,
        submittedDraftPendingFilesCacheKey,
        restoredFiles,
      );
      const isCurrentComposer = restored !== "elsewhere";
      if (isCurrentComposer) {
        if (restored === "restored") setPendingFiles(restoredFiles);
        const focusInput = fieldRef.current ?? submittedInput;
        if (focusInput && mayTakeFocus(focusInput.element)) focusInput.focus();
      } else {
        saveDraftPendingFiles(
          submittedDraftPendingFilesCacheKey,
          restoredFiles,
        );
      }
      // 503 primary_unavailable: the send may have landed, so "unconfirmed", not "failed"; the draft is back either way.
      const errorMessage = isDeadAttachmentSendError(response)
        ? formatMessage({ id: "message.composer.attachmentsNeedReupload" })
        : refusalSentenceOf(err) ?? formatMessage({ id: primaryUnavailableMessageId(err, "write") ?? "message.composer.failedToSendMessage" });
      if (isCurrentComposer) setError(errorMessage);
      console.error("Failed to send message:", err);
    }
  }, [
    submitDisabled, submitBusy, membershipChannelId, content, pendingFiles,
    allowEmptySubmit, onSendOverride, alsoCreateTask, formatMessage, channelId,
    draftPendingFilesCacheKey, selectedMentions, resolveDeliveryChannelId,
    isCommittedComposerOwner, startAttachmentUpload, restoreFailedSendDraft,
    clearDraft, dismissMentionPopover, dismissChannelPopover, collapseExpanded,
    cancelScheduledAutoResize, onWillSend, addOptimisticMessage, currentUser,
    conversionBlockedMessage, sendMessage, onChannelResolved, setAlsoCreateTask,
    removeOptimisticMessage, quoteCtrl.isSegmented, buildQuoteSendPayload, resetQuoteBlocks, voiceDictation,
  ]);

  const clearPendingMentionActionRemovalTimers = useCallback((resolutionId?: string) => {
    const clearTimers = (timers: ReturnType<typeof setTimeout>[] | undefined) => {
      timers?.forEach((timer) => clearTimeout(timer));
    };
    if (resolutionId) {
      clearTimers(pendingMentionActionRemovalTimersRef.current.get(resolutionId));
      pendingMentionActionRemovalTimersRef.current.delete(resolutionId);
      return;
    }
    pendingMentionActionRemovalTimersRef.current.forEach(clearTimers);
    pendingMentionActionRemovalTimersRef.current.clear();
  }, []);

  const removePendingMentionAction = useCallback((resolutionId: string, preserveFeedback = false) => {
    clearPendingMentionActionRemovalTimers(resolutionId);
    if (!preserveFeedback) {
      setError("");
      setMentionActionNotice("");
    }
    setPendingMentionActions((prev) => prev.filter((action) => action.resolutionId !== resolutionId));
    setPendingMentionActionState((prev) => {
      const { [resolutionId]: _removed, ...rest } = prev;
      return rest;
    });
    setPendingMentionActionRemoving((prev) => {
      const { [resolutionId]: _removed, ...rest } = prev;
      return rest;
    });
    setPendingMentionActionExecuting((prev) => {
      const { [resolutionId]: _removed, ...rest } = prev;
      return rest;
    });
  }, [clearPendingMentionActionRemovalTimers]);

  useEffect(() => () => {
    clearPendingMentionActionRemovalTimers();
  }, [clearPendingMentionActionRemovalTimers]);

  const schedulePendingMentionActionRemoval = useCallback((
    resolutionId: string,
    state: PendingMentionActionLocalState,
    preserveFeedback = false,
  ) => {
    clearPendingMentionActionRemovalTimers(resolutionId);
    setPendingMentionActionState((prev) => ({ ...prev, [resolutionId]: state }));
    const fadeTimer = setTimeout(() => {
      setPendingMentionActionRemoving((prev) => ({ ...prev, [resolutionId]: true }));
    }, 450);
    const removeTimer = setTimeout(() => {
      removePendingMentionAction(resolutionId, preserveFeedback);
    }, 750);
    pendingMentionActionRemovalTimersRef.current.set(resolutionId, [fadeTimer, removeTimer]);
  }, [clearPendingMentionActionRemovalTimers, removePendingMentionAction]);

  const markPendingMentionAction = useCallback(async (resolutionId: string, state: PendingMentionActionLocalState) => {
    const action = state === "added" ? "add" : "notify";
    setPendingMentionActionExecuting((prev) => ({ ...prev, [resolutionId]: state }));
    setError("");
    setMentionActionNotice("");
    try {
      const { data } = await api.post<PendingMentionActionExecuteResponse>("/messages/mention-actions/execute", {
        action,
        resolutionIds: [resolutionId],
      });
      const result = data.results?.find((row) => row.resolutionId === resolutionId);
      if (!mentionActionSucceeded(action, result)) {
        setMentionActionNotice(formatMentionActionStatusNotice(result, formatMessageRef.current));
        return;
      }
      if (state === "added") {
        notifyChannelMembersChanged(membershipChannelId);
      }
      schedulePendingMentionActionRemoval(resolutionId, state);
    } catch (err) {
      const errorMessage =
        typeof err === "object" &&
        err !== null &&
        "response" in err &&
        typeof (err as { response?: { data?: { error?: string } } }).response?.data?.error === "string"
          ? (err as { response?: { data?: { error?: string } } }).response!.data!.error!
          : formatMessageRef.current({ id: "message.composer.failedMentionAction" });
      setError(errorMessage);
      console.error("Failed to execute mention action:", err);
    } finally {
      setPendingMentionActionExecuting((prev) => {
        const { [resolutionId]: _done, ...rest } = prev;
        return rest;
      });
    }
  }, [membershipChannelId, schedulePendingMentionActionRemoval]);

  const addAllPendingMentionActions = useCallback(async (resolutionIds: string[]) => {
    const uniqueResolutionIds = Array.from(new Set(resolutionIds));
    if (uniqueResolutionIds.length < 2 || pendingMentionActionBatchInFlightRef.current) return;
    pendingMentionActionBatchInFlightRef.current = true;

    setPendingMentionActionExecuting((prev) => {
      const next = { ...prev };
      uniqueResolutionIds.forEach((resolutionId) => {
        next[resolutionId] = "added";
      });
      return next;
    });
    setError("");
    setMentionActionNotice("");
    try {
      const { data } = await api.post<PendingMentionActionExecuteResponse>("/messages/mention-actions/execute", {
        action: "add",
        resolutionIds: uniqueResolutionIds,
      });
      const resultsById = new Map(data.results?.map((result) => [result.resolutionId, result]) ?? []);
      const succeededIds = uniqueResolutionIds.filter((resolutionId) => (
        mentionActionSucceeded("add", resultsById.get(resolutionId))
      ));
      const failedIds = uniqueResolutionIds.filter((resolutionId) => !succeededIds.includes(resolutionId));

      if (succeededIds.length > 0) {
        notifyChannelMembersChanged(membershipChannelId);
      }
      if (failedIds.length > 0) {
        const failureNotice = formatMentionActionStatusNotice(
          resultsById.get(failedIds[0]!),
          formatMessageRef.current,
        );
        setMentionActionNotice(
          succeededIds.length > 0
            ? `${formatMessageRef.current(
              { id: "message.composer.mentionAddedPartial" },
              { succeeded: succeededIds.length, total: uniqueResolutionIds.length },
            )}${failureNotice}`
            : `${formatMessageRef.current({ id: "message.composer.mentionAddedNone" })}${failureNotice}`,
        );
      }
      succeededIds.forEach((resolutionId) => {
        schedulePendingMentionActionRemoval(resolutionId, "added", failedIds.length > 0);
      });
    } catch (err) {
      const errorMessage =
        typeof err === "object" &&
        err !== null &&
        "response" in err &&
        typeof (err as { response?: { data?: { error?: string } } }).response?.data?.error === "string"
          ? (err as { response?: { data?: { error?: string } } }).response!.data!.error!
          : formatMessageRef.current({ id: "message.composer.mentionAddFailed" });
      setError(errorMessage);
      console.error("Failed to add mentioned people:", err);
    } finally {
      pendingMentionActionBatchInFlightRef.current = false;
      setPendingMentionActionExecuting((prev) => {
        const next = { ...prev };
        uniqueResolutionIds.forEach((resolutionId) => {
          delete next[resolutionId];
        });
        return next;
      });
    }
  }, [membershipChannelId, schedulePendingMentionActionRemoval]);

  const dismissPendingMentionAction = useCallback((resolutionId: string) => {
    removePendingMentionAction(resolutionId);
  }, [removePendingMentionAction]);

  const dismissUnresolvedMentionWarning = useCallback(() => {
    setUnresolvedMentionHandles([]);
  }, []);

  const dismissDeliveryWarning = useCallback(() => {
    setDeliveryWarnings([]);
  }, []);


  const handlePreviewDraftImage = useCallback((attachmentId: string) => {
    openDraftImagePreview(attachmentId);
  }, [openDraftImagePreview]);

  const handlePendingPreviewError = useCallback((pendingId: string, src: string) => {
    setPendingFiles((prev) => prev.map((pf) => (
      pf.id === pendingId && !pf.failedPreviewSrcs?.includes(src)
        ? { ...pf, failedPreviewSrcs: [...(pf.failedPreviewSrcs ?? []), src] }
        : pf
    )));
  }, []);

  const handleAttachmentDragEnd = useCallback((event: DragEndEvent) => {
    const { active, over } = event;
    if (over && active.id !== over.id) {
      setPendingFiles((prev) => {
        const oldIndex = prev.findIndex((p) => p.id === active.id);
        const newIndex = prev.findIndex((p) => p.id === over.id);
        return arrayMove(prev, oldIndex, newIndex);
      });
    }
  }, []);

  // When the month is used up the dialog opens instead of the picker: it must
  // decide inside this click, which a file picker needs (monthlyUploadQuotaStore).
  const handleAttachImageClick = useCallback(() => {
    if (!openUpgradeIfMonthUsedUp("attach_media")) imageInputRef.current?.click();
  }, []);

  const handleAttachFileClick = useCallback(() => {
    if (!openUpgradeIfMonthUsedUp("attach_file")) fileInputRef.current?.click();
  }, []);

  const handleSelectMentionCandidate = useCallback((candidate: MentionCandidate) => {
    doInsertMention(candidate);
  }, [doInsertMention]);

  const handleSelectChannelCandidate = useCallback((ch: { name: string }) => {
    doInsertChannel(ch);
  }, [doInsertChannel]);

  const handleKeyDown = useCallback((e: ComposerKeyboardEvent) => {
    if (isImeComposing(e)) return;
    if (voiceDictation.handleKeyDown(e)) return;

    const undoSnapshot = mentionUndoSnapshotRef.current;
    if (undoSnapshot && matchesShortcut(e, "undo-mention") && getActiveTextValue() === undoSnapshot.afterContent) {
      e.preventDefault();
      mentionUndoSnapshotRef.current = null;
      replaceActiveTextBlock(undoSnapshot.beforeContent, undoSnapshot.beforeCursor);
      setSelectedMentions(undoSnapshot.beforeMentions);
      pendingSenderMentionCursorRef.current = undoSnapshot.beforeCursor;
      return;
    }

    if (handleComposerFormatShortcut(e, fieldRef.current)) return; // ⌘B, ⌘I…: the format bar's inline tools, in either field
    if (handleMentionKeyDown(e, doInsertMention)) return;

    if (handleChannelKeyDown(e, filteredChannels.length, () => {
      const item = filteredChannels[channel.index];
      if (item) doInsertChannel(item);
    })) return;
    if (onEscape && e.key === "Escape") {
      e.preventDefault();
      onEscape();
      return;
    }

    // What Enter does is the account's choice (composerSendKey.ts, #triage:#210):
    // Cmd/Ctrl+Shift+Enter sends as a task (cindyz #proj-uiux:306ce5ff; Task v2
    // keeps it where the As task checkbox is); touch-primary portrait keeps plain
    // Enter a newline (cindyz #proj-uiux:3e2aa689); a newline is the browser's.
    // Send as task on the person's own keys (the shortcuts panel), when they changed it; at its default it is the
    // Enter decision's ⌘/Ctrl+Shift+Enter below.
    if (!asTaskShortcutDisabled && isShortcutOverridden("send-as-task")) {
      if (matchesShortcut(e, "send-as-task")) {
        e.preventDefault();
        handleSubmit(e, { forceAsTask: true });
        return;
      }
    }
    const action = composerEnterAction(e, activeSendKey, { sendAsTask: !asTaskShortcutDisabled && !isShortcutOverridden("send-as-task") });
    if (action === "sendAsTask" || action === "send") {
      e.preventDefault();
      handleSubmit(e, action === "sendAsTask" ? { forceAsTask: true } : undefined);
    }
  }, [handleMentionKeyDown, handleChannelKeyDown, filteredChannels, channel.index, doInsertMention, doInsertChannel, handleSubmit, asTaskShortcutDisabled, activeSendKey, getActiveTextValue, replaceActiveTextBlock, voiceDictation, onEscape]);

  const handleSegmentedKeyDown = useCallback((blockId: string, blockIndex: number, e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    handleQuoteTextBlockKeyDown(blockId, blockIndex, e, handleKeyDown);
  }, [handleQuoteTextBlockKeyDown, handleKeyDown]);


  // The same box and draft either way; the caret stays in it.
  const toggleExpanded = useCallback(() => {
    toggleExpand();
    fieldRef.current?.focus({ preventScroll: true });
  }, [toggleExpand]);

  const toggleTaskModeWithoutBlur = useCallback((e: React.MouseEvent<HTMLElement>) => {
    e.preventDefault();
    setAlsoCreateTask((prev) => !prev);
  }, []);
  // A channel Tasks card's "+" (task v2): As task on, the cursor at the end of the input.
  const turnOnTaskMode = useCallback(() => {
    setAlsoCreateTask(true);
    const input = fieldRef.current;
    const end = input?.getValue().length ?? 0;
    input?.focus(); input?.setSelection({ start: end, end });
  }, []);
  useComposerTaskModeTarget(showTaskButton ? channelId : null, turnOnTaskMode);

  const hasValidatingAttachments = pendingFiles.some((pf) => pf.uploadStatus === "validating");
  const hasUploadingAttachments = pendingFiles.some((pf) => pf.uploadStatus === "uploading");
  const hasFailedAttachments = pendingFiles.some((pf) => pf.uploadStatus === "error");
  const hasNotAttached = pendingFiles.some((pf) => pf.notAttached);
  // A file that isn't attached stays on its chip, saying why; an upload that failed gets the retry bar.
  const visibleUploadFailures = pendingFiles.filter((pf) => pf.uploadStatus === "error" && !pf.notAttached);
  const compactPendingFiles = pendingFiles.filter((pf) => pf.uploadStatus !== "error" || pf.notAttached);
  const freePlan = useServerStore((s) => (s.billing?.plan || s.current?.plan || "free") === "free");
  const sortablePendingFileIds = useMemo(() => compactPendingFiles.map((pf) => pf.id), [compactPendingFiles]);
  const visibleRecoverableUploads = useMemo(() => {
    const locallyOwnedUploadIds = new Set(pendingFiles.flatMap((file) => (file.directUploadSession ? [file.directUploadSession.uploadId] : [])));
    return recoverableUploads.filter((upload) => !locallyOwnedUploadIds.has(upload.uploadId));
  }, [pendingFiles, recoverableUploads]);
  const composing = quoteCtrl.hasReplyText || pendingFiles.length > 0;
  const canSubmit = composing || (allowEmptySubmit && Boolean(onSendOverride));
  const submitBlocked = !canSubmit || hasValidatingAttachments || hasUploadingAttachments || hasFailedAttachments || submitDisabled || submitBusy || conversionBlocked || voiceDictation.isSubmitFlushing;
  // Stryker disable next-line ConditionalExpression,LogicalOperator: spinner state is covered by MessageInput DOM tests; generated mutants hang tsx.
  const showSubmitSpinner = submitBusy || hasValidatingAttachments || hasUploadingAttachments || voiceDictation.isSubmitFlushing;
  // As task on: the send button and the input say the next message becomes a task (screen readers too).
  const sendLabel = alsoCreateTask ? formatMessage({ id: "message.composer.sendAsTaskTooltip" }) : formatMessage({ id: "message.composer.send" });
  const submitTitle = conversionBlocked ? conversionBlockedMessage : voiceDictation.isSubmitFlushing
    ? formatMessage({ id: "message.composer.dictation.finishing" })
    : submitBusy
    ? formatMessage({ id: "message.composer.sending" })
    : submitDisabled
      ? submitDisabledReason ?? formatMessage({ id: "message.composer.sendDisabled" })
      : hasValidatingAttachments
        ? formatMessage({ id: "message.composer.checkingAttachmentsTitle" })
        : hasUploadingAttachments
          ? formatMessage({ id: "message.composer.uploadingTitle" })
          : hasNotAttached
            ? formatMessage({ id: "message.composer.removeNotAttached" })
            : hasFailedAttachments
              ? formatMessage({ id: "message.composer.retryFailedTitle" })
              : submitTitleOverride ?? (activeSendKey === "mod_enter" ? labelWithShortcut(sendLabel, MOD_ENTER_SEND_SHORTCUT, formatMessage) : sendLabel);
  const submitLabel = conversionBlocked ? conversionBlockedMessage : submitDisabled
    ? submitDisabledReason ?? formatMessage({ id: "message.composer.sendDisabled" })
    : showSubmitSpinner
      ? submitLabelOverride ?? sendLabel
      : hasNotAttached
        ? formatMessage({ id: "message.composer.removeNotAttached" })
        : hasFailedAttachments
          ? formatMessage({ id: "message.composer.retryFailedTitle" })
          : submitLabelOverride ?? sendLabel;
  // Stryker disable next-line ConditionalExpression: icon branch is covered by MessageInput DOM tests; generated JSX mutants hang tsx.
  const submitIcon = showSubmitSpinner ? <Spinner size="sm" aria-hidden role="presentation" aria-label={undefined} /> : <Send size={18} />;
  const inputPlaceholder = placeholder ?? (alsoCreateTask
    ? formatMessage({ id: "message.composer.messagePlaceholderAsTask" }, { channel: channelName })
    : formatMessage({ id: "message.composer.messagePlaceholder" }, { channel: channelName }));

  return (
    <ComposerRoot
      ref={toastFloorRef}
      onSubmit={handleSubmit}
      onDragEnter={handleDragEnter}
      onDragLeave={handleDragLeave}
      onDragOver={handleDragOver}
      onDrop={handleDrop}
      // Full: the conversation's own composer, on the 20px edge its messages
      // and header keep (DS: "the composer below" shares the header's edge),
      // on the panel colour so it covers the timeline it floats over.
      // Compact: the host docks it (COMPOSER_DOCK_CLASS) and owns the
      // surface around it.
      className={variant === "compact" ? "relative flex min-w-0 w-full items-center" : `relative flex min-w-0 w-full items-center bg-layer-canvas ${COMPOSER_FULL_EDGE_CLASS} ${expanded ? COMPOSER_EXPANDED.root : ""}`}
      data-composer-expanded={expanded ? "" : undefined}
    >
      {/* Drop overlay — only visible while a file drag is in progress over
          the composer area. Pointer-events are kept on so the overlay
          itself is the drop target (browser fires drop on the topmost
          element under the cursor at drop time). */}
      {isDraggingFiles && (
        <ComposerDropOverlay
          aria-hidden
          data-testid="composer-drop-overlay"
        >
          <ComposerDropOverlayLabel>
            {formatMessage({ id: "message.composer.dropToAttach" })}
          </ComposerDropOverlayLabel>
        </ComposerDropOverlay>
      )}
      <ComposerFilePickers
        imageInputRef={imageInputRef}
        fileInputRef={fileInputRef}
        onChange={stableAttachmentPickerChange}
      />

      {/* `relative`: the suggestion lists below anchor here, so they span the
          composer's own column (the frame's width), not the padded root. */}
      <div className={`relative flex w-full flex-col gap-2 ${expanded ? COMPOSER_EXPANDED.column : ""}`}>
        {/* Marked as the composer's notices (data-composer-notices). */}
        {activationBanner ? <div className="empty:hidden" data-composer-notices="">{activationBanner}</div> : null}
        {error && (
          <Banner intent="warning" density="sm">
            {error}
          </Banner>
        )}
        <FailedSendAsideBanner aside={failedSendAside.controls} />
        {handoffNotice ? (
          <Banner intent="info" density="sm" data-testid="composer-handoff-notice">
            {helperText(handoffNotice.text, { why: "recovery", about: "message edit" })}
          </Banner>
        ) : null}

        {mentionActionNotice && (
          <div className="rounded-control bg-fill-muted px-2.5 py-1.5 text-caption font-semibold text-foreground-muted">
            {mentionActionNotice}
          </div>
        )}

        {isDmComposer && deliveryWarnings.length > 0 && (
          <Banner
            intent="warning"
            density="sm"
            onClose={dismissDeliveryWarning}
            closeLabel={formatMessage({ id: "message.composer.dismissDeliveryWarning" })}
          >
            {formatMessage({
              id: deliveryWarnings.some((warning) => warning.reason === "agent_stopped")
                ? "message.composer.agentStoppedDeliveryWarning"
                : "message.composer.agentStuckDeliveryWarning",
            })}
          </Banner>
        )}

        {!isDmComposer && unresolvedMentionHandles.length > 0 && (
          <Banner
            intent="warning"
            density="sm"
            onClose={dismissUnresolvedMentionWarning}
            closeLabel={formatMessage({ id: "message.composer.dismissUnresolvedMentions" })}
          >
            {formatMessage(
              { id: "message.composer.unresolvedMentions" },
              { handles: unresolvedMentionHandles.join(", ") },
            )}
          </Banner>
        )}

        {pendingMentionActions.length > 0 && (
          <PendingMentionActionStrip
            actions={pendingMentionActions}
            actionState={pendingMentionActionState}
            actionRemoving={pendingMentionActionRemoving}
            actionExecuting={pendingMentionActionExecuting}
            channelName={pendingMentionChannelName}
            mentionMap={pendingMentionNames}
            onMarkAction={markPendingMentionAction}
            onAddAllActions={addAllPendingMentionActions}
            onDismissAction={dismissPendingMentionAction}
          />
        )}

        <RecoverableUploadsBanner uploads={visibleRecoverableUploads} onCancel={cancelRecoverableUpload} />

        {/* Pending attachments */}
        {compactPendingFiles.length > 0 && (
          <DndContext
            sensors={dndSensors}
            collisionDetection={closestCenter}
            onDragEnd={handleAttachmentDragEnd}
          >
            <SortableContext items={sortablePendingFileIds} strategy={horizontalListSortingStrategy}>
              <ComposerAttachments>
                {compactPendingFiles.map((pf) => (
                  <SortableAttachment
                    key={pf.id}
                    id={pf.id}
                    preview={getPendingFileDisplayPreview(pf)}
                    fileName={pf.file.name}
                    mimeType={pf.file.type}
                    uploadStatus={pf.uploadStatus}
                    uploadProgress={pf.uploadProgress}
                    attachmentId={pf.attachmentId ?? null}
                    failedReason={pf.notAttached
                      ? notAttachedCopy({ ...pf.notAttached, size: pf.file.size, freePlan }, formatMessage)
                      : undefined}
                    onRemove={handleRemovePendingFile}
                    onRecheck={pf.notAttached?.reason === "unchecked" ? handleRecheckAttachment : undefined}
                    onPreview={
                      getPendingFileDisplayPreview(pf) && pf.uploadStatus === "ready" && pf.attachmentId
                        ? handlePreviewDraftImage
                        : undefined
                    }
                    onPreviewError={handlePendingPreviewError}
                  />
                ))}
              </ComposerAttachments>
            </SortableContext>
          </DndContext>
        )}

        {visibleUploadFailures.map((pf) => (
          <UploadFailureBanner
            key={`upload-error-${pf.id}`}
            fileId={pf.id}
            fileName={pf.file.name}
            error={pf.uploadError}
            progress={pf.uploadProgress}
            canRetry={pf.uploadCanRetry !== false}
            onRetry={retryFile}
            onRemove={handleRemovePendingFile}
          />
        ))}
        {voiceDictation.enabled ? <ComposerVoiceDictationNotice {...voiceDictation.noticeProps} /> : null}

        {/* Composer shell — single bordered card holding the textarea AND the action toolbar. */}
        {/* Accessory chips ride ABOVE the composer card — the same slot as
            pending attachments — so the input itself stays clean. */}
        {accessoryRow ? (
          <div className="flex flex-wrap items-center gap-1.5">
            {accessoryRow}
          </div>
        ) : null}

        {/* @mention dropdown — placed before <Composer> (outside the card) per
            the RUI spec, so the card never clips it. */}
        <MentionSuggestionList picker={mention} onSelect={handleSelectMentionCandidate} testId="mention-autocomplete-popover" />

        {/* #channel dropdown */}
        <ChannelAutocompleteList
          visible={channel.show}
          channels={filteredChannels}
          highlightedIndex={channel.index}
          popupRef={channel.popupRef}
          onSelect={handleSelectChannelCandidate}
        />

        {/* Focusable only from code (requestComposerFocus). Its ring is the
            frame's own focus ring, for keyboard focus only: raft-ui rings the
            frame while a field inside has focus-visible, and the frame itself
            matches that ring here. */}
        <div
          className={`group/composer-frame relative ${expanded ? COMPOSER_EXPANDED.frameBox : ""}`}
          data-composer-frame-edge=""
          data-composing={composing ? "" : undefined}
        >
        <Composer
          ref={composerFrameCallbackRef}
          tabIndex={-1}
          className={`outline-none focus-visible:shadow-focus ${expanded ? COMPOSER_EXPANDED.frame : ""}`}
          data-testid="composer-frame" data-composer-autocomplete={mention.show ? "mention" : channel.show ? "channel" : undefined}
        >
          {expanded ? <ComposerFormatBar fieldRef={fieldRef} onCollapse={toggleExpanded} /> : null}{anchor}
          {quoteCtrl.isSegmented ? (
            <ComposerQuoteBlocks
              controller={quoteCtrl}
              textareaId={textareaId}
              composerFontStyle={composerFontStyle}
              placeholder={inputPlaceholder}
              maxLength={maxLength}
              onTextBlockChange={handleSegmentedTextChange}
              onTextBlockKeyDown={handleSegmentedKeyDown}
              onPaste={handlePaste}
              onCompositionStart={voiceDictation.onCompositionStart} onCompositionEnd={voiceDictation.onCompositionEnd}
              fill={expanded}
            />
          ) : liveMarkdown ? (
            <ComposerLiveMarkdownInput module={liveMarkdown} value={content} id={textareaId} placeholder={inputPlaceholder} maxLength={maxLength} style={composerFontStyle} mentions={selectedMentions} provisionalRange={voiceDictation.enabled ? voiceDictation.state.provisionalRange : null}
              onField={bindLiveMarkdownField} onChange={handleFieldChange} onKeyDown={handleKeyDown} onPaste={handleEditorPaste} onCompositionStart={voiceDictation.onCompositionStart} onCompositionEnd={voiceDictation.onCompositionEnd} />
          ) : (
            <ComposerInput
              id={textareaId}
              data-testid="composer-textarea"
              // Hebrew, Arabic: right to left from the first letter, skipping mentions (Hands 82e3ca69).
              dir={textDirection(content) ?? "auto"}
              style={composerFontStyle}
              ref={composerTextareaRef}
              onChange={handleChange}
              onFocus={adoptBypassedComposerValue}
              onCompositionStart={voiceDictation.onCompositionStart} onCompositionEnd={voiceDictation.onCompositionEnd}
              onKeyDown={handleKeyDown}
              onPaste={handlePaste}
              placeholder={inputPlaceholder}
              maxLength={maxLength}
              rows={1}
              className={expanded ? COMPOSER_EXPANDED.input : undefined}
              wrapperClassName={expanded ? COMPOSER_EXPANDED.inputFrame : undefined}
            />
          )}
          {voiceDictation.enabled && voiceDictation.state.provisionalRange && !liveMarkdown ? <ComposerVoiceDictationComposingOverlay getTextarea={getVoiceDictationTextarea} provisionalRange={voiceDictation.state.provisionalRange} textValue={content} /> : null}
          <ComposerToolbar>
            {variant === "compact" ? (
              <div />
            ) : (
              <ComposerActions>
                <Tooltip content={formatMessage({ id: "message.composer.attachImage" })}>
                <ComposerIconButton
                  onPointerDown={preventToolbarButtonPointerDownBlur}
                  onClick={handleAttachImageClick}
                  data-slot="button"
                  aria-label={formatMessage({ id: "message.composer.attachImage" })}
                >
                  <ImagePlus size={18} />
                </ComposerIconButton>
                </Tooltip>
                <Tooltip content={formatMessage({ id: "message.composer.attachFile" })}>
                <ComposerIconButton
                  onPointerDown={preventToolbarButtonPointerDownBlur}
                  onClick={handleAttachFileClick}
                  data-slot="button"
                  aria-label={formatMessage({ id: "message.composer.attachFile" })}
                >
                  <Paperclip size={18} />
                </ComposerIconButton>
                </Tooltip>
              </ComposerActions>
            )}
            <div className="flex items-center gap-2">
              <ComposerQuoteCountBadge count={quoteCtrl.quoteCount} />
              {!voiceDictation.isActive && (expanded || (sendKey === "mod_enter" && composing)) ? <ComposerSendKeyHint /> : null}
              {showTaskButton && (
                <Tooltip content={sendAsTaskShortcut.combos[0] ? labelWithShortcut(formatMessage({ id: "message.composer.sendAsTaskTooltip" }), sendAsTaskShortcut.combos[0], formatMessage) : formatMessage({ id: "message.composer.sendAsTaskTooltip" })}>
                {/* raft-ui's composer toolbar label (DS `rf-check` in the
                    composer bar), drawn as a button so a tap toggles without
                    taking focus from the input. */}
                <ComposerToolbarLabel
                  render={<button type="button" />}
                  role="checkbox"
                  data-testid="composer-as-task-toggle"
                  aria-checked={alsoCreateTask}
                  className="rounded-control outline-none focus-visible:shadow-focus"
                  onPointerDown={preventTaskTogglePointerDownBlur}
                  onClick={toggleTaskModeWithoutBlur}
                >
                  <CheckboxIndicator
                    checked={alsoCreateTask}
                  />
                  {formatMessage({ id: "message.composer.asTask" })}
                </ComposerToolbarLabel>
                </Tooltip>
              )}
              {canExpand && !expanded ? <ComposerExpandButton onExpand={toggleExpanded} /> : null}
              {voiceDictation.enabled ? <ComposerVoiceDictationControls {...voiceDictation.controlProps} /> : null}
              <Tooltip content={submitTitle}>
              <ComposerSubmit
                size="icon-md"
                data-slot="button"
                onPointerDown={preventSendButtonPointerDownBlur}
                onTouchEnd={handleSendTouchEnd}
                // focusableWhenDisabled: a blocked Send keeps hover, focus and
                // touch, so the reason in its tooltip (uploading, sending, the
                // channel's own reason) reaches the mouse, the keyboard and a
                // press and hold (DS Tooltip › Touch screens). aria-disabled;
                // the click submits nothing.
                disabled={submitBlocked}
                focusableWhenDisabled
                aria-busy={showSubmitSpinner || undefined}
                aria-label={submitLabel}
              >
                {submitIcon}
              </ComposerSubmit>
              </Tooltip>
            </div>
          </ComposerToolbar>
        </Composer>
        </div>
      </div>
    </ComposerRoot>
  );
}
