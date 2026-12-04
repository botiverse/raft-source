# features/composer

The message composer: the input under a channel, thread, DM, attachment
comments and the forward dialog. One component per file, named exports.

- Entry: `MessageInput.tsx` (`MessageInput`). Used by `features/channel/ChatPanel`,
  `features/thread/AuthenticatedThreadPanel`, the attachment comment panel and
  margin, and the forward composer (desktop and mobile).
- Parts: `SortableAttachment.tsx` (an attachment chip, drag to reorder),
  `ComposerFilePickers.tsx` (the two hidden file inputs),
  `UploadFailureBanner.tsx`, `RecoverableUploadCancelButton.tsx`.
- The text field (#triage:#671): `composerField.ts` is the one interface
  everything reads and writes the composer's text through (`ComposerField`:
  text, selection, `replaceRange` as typing / a paste / silently, focus), with
  the textarea behind it (`textareaComposerField`). Autocomplete, file and text
  paste (`composerPaste.ts`), quote reply, drafts, the format tools and voice
  dictation use only it; `textareaRef` stays for what only a textarea has (its
  height, the dictation underline drawn over it).
- Live Markdown editor (#triage:#671, step 1 of #triage:#668;
  `composer_live_markdown_v0`, server-scoped, code-only, default off and kept
  off by staging's default-on; turning it on is a human's call): the expanded
  composer's field becomes CodeMirror 6 holding the Markdown source, drawn as
  the message will show it. `useComposerLiveMarkdown.ts` decides it (flag,
  expanded, fine pointer, no quote segments, not plain text) and lazy-loads
  `liveMarkdownEditor.ts` (the editor and its `ComposerField`: IME freeze,
  dictation's silent writes as one undo step, list keys, mention units,
  textarea-alike keys); `ComposerLiveMarkdownInput.tsx` mounts it;
  `liveMarkdownSpans.ts` reads what to draw from the message renderer's own
  parse; `liveMarkdownPaste.ts` turns rich paste into Markdown. The shared
  corpus is `tests/fixtures/liveMarkdownCorpus.ts` (run against the renderer
  in `tests/liveMarkdownCorpus.behavior.test.tsx`); real-browser keys, IME and
  copy in `packages/visual-testing/tests/composerLiveMarkdown.spec.ts`. To try
  it locally, allow it for your server:
  `INSERT INTO feature_flags (key, description, randomization_unit, default_enabled, salt) VALUES ('composer_live_markdown_v0', 'Composer live Markdown', 'server', false, 'composer_live_markdown_v0') ON CONFLICT (key) DO NOTHING;`
  `INSERT INTO feature_flag_rules (flag_key, stage, decision, values) VALUES ('composer_live_markdown_v0', 'server', 'allow', '["<server id>"]'::jsonb);`
- Shared here:
  - `draftPendingFilesCache.ts`: attachments and failed-send mentions kept per
    channel draft across remounts, cleared when the signed-in user changes
    (module-scope cache, subscribed to `authStore` on import).
  - `pendingMentionActions.ts`: notify/add results for mentions that did not
    reach anyone, and the failed-send draft helpers.
  - `echoedSend.ts`: a send that rejects after its socket echo (same
    `randomId`) landed counts as sent, no draft restore (#triage:#482).
  - `pendingFilePreview.ts`, `composerTypes.ts` (`PendingFile`,
    `ComposerReference`), `composerPointerHandlers.ts`, `useTouchSend.ts`
    (a finger's tap on Send submits on touchend, keeping focus).
  - `composerSendKey.ts`: how the box sends, the account's choice
    (`user.composerSendKey`, #triage:#210): `composerEnterAction` is the one
    place that decides what Enter does (Enter or ⌘/Ctrl+Enter sends, never
    while an IME composes), plus `useComposerSendKey` / `saveComposerSendKey`.
    `ComposerSendKeyHint.tsx` is the toolbar's "⌘Enter to send" in that mode.
    The setting is `features/settings/appearance/ComposerSendKeySetting.tsx`.
  - Expanded composer (#615, #629): `useComposerExpand.ts` (state, Esc, the
    Expand motion), `ComposerExpandButton.tsx` (Expand in the toolbar),
    `ComposerFormatBar.tsx` (the expanded top row: Markdown tools, Collapse) and
    `composerMarkdown.ts` (what each tool writes). Expanded, Enter is a new
    line and ⌘/Ctrl+Enter sends for every account.
  - Voice dictation (`voice_dictation_v1`, #raft-feature-flag:#24):
    `voiceDictationGate.ts` (flag + non-guest + capability gate),
    `voiceDictationMic.ts` / `voiceDictationPcmMath.ts` /
    `workers/voiceDictationPcm.worklet.ts` (same-origin 16 kHz PCM16 capture),
    `voiceDictationText.ts` (streaming partial/final/refined insertion, IME
    safety, one Undo per session start → stop), `voiceDictationDirectTransport.ts`
    (direct permit + `wss://` stream with `refine: "both"` + 30 s renewal), `voiceDictationGesture.ts` (dual-mode
    short-tap toggle + hold-to-talk), `voiceDictationController.ts` /
    `voiceDictationRuntime.ts` / `useComposerVoiceDictation.ts`,
    `voiceDictationPresentation.ts`, `ComposerVoiceDictationControls.tsx`, and
    `ComposerVoiceDictationNotice.tsx`.
    `voiceDictation.ts` is its public entry for a web app (`src/apps/*`, the
    Artifact comment box, #proj-workspace:#462): the one composer module on
    `scripts/ci/check-app-module-boundaries.ts`'s allowlist. An app imports
    dictation only from it; add to it, not to the allowlist.
- Still in `components/message/`: autocomplete (`autocompleteTriggers`,
  `mentionCandidates`, `useComposerAutosize`), `PendingMentionActionStrip`,
  `selectedTextQuote`, `senderMentionInsert`, `composerFocusRequest`,
  `composerHost`. They move here later.
- `MessageInput.tsx` is still one 2.6k-line component (module-shape baseline);
  splitting it is its own task, not a move.
- Tests live in `packages/web/tests/` (`messageInput*`, `composer*`,
  `assistantContextChip`, `senderNameMentionInsert`). Run named files with
  `pnpm --filter @botiverse/raft-web test:dom <files>`.
