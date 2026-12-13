/**
 * Shortcuts still offered their key in the bubble phase (#triage:#727): each a `phase: "bubble"` in app code
 * registration (shortcutBubblePhaseRatchet.test.ts), as `<file> useShortcut(<command id>)`. Since #727 a shortcut
 * registration defaults to the capture phase, where an overlay or popup that stops a key can no longer swallow it
 * (#triage:#721: the image viewer's arrows), and a field, menu or list keeps the keys it owns (dispatcher.ts
 * `ownsKey`). These kept the old phase so the change had no user-visible effect. Layers (useShortcutLayer) are out
 * of scope: they keep their own `phase` (default bubble, which orders Escs between layers), unchanged by #727.
 *
 * This list only shrinks. To move one to capture: drop its `phase: "bubble"`, delete its line here, and check what
 * its key does in the controls that stop keys today (tests/searchFieldShortcutKeys.behavior.test.tsx,
 * tests/savedTaskMessageOpen.behavior.test.tsx, tests/imageLightboxArrowKeys.behavior.test.tsx: their stand-ins for
 * "search", "open-help" and "close-tab" read their phase from this list). Never add a line: a new shortcut takes the
 * capture default.
 */
export const SHORTCUT_BUBBLE_PHASE_DEBT: readonly string[] = [
  "src/apps/artifacts/ArtifactReviewParts.tsx useShortcut(redo-draft)",
  "src/apps/artifacts/ArtifactReviewParts.tsx useShortcut(undo-draft)",
  "src/apps/artifacts/ArtifactShellComments.tsx useShortcut(comment-selection)",
  "src/apps/artifacts/artifactFind.ts useShortcut(artifact-find)",
  "src/components/FileViewerShell.tsx useShortcut(close-preview)",
  "src/components/layout/MainLayout.tsx useShortcut(search)",
  "src/components/layout/MainLayout.tsx useShortcut(sidebar)",
  "src/components/message/AttachmentCommentMargin.tsx useShortcut(comment-selection)",
  "src/components/message/SelectShareLightbox.tsx useShortcut(close-preview)",
  "src/features/channel/ChatPanel.tsx useShortcut(search-channel)",
  "src/features/keyboard-shortcuts/ShortcutHelpColumn.tsx useShortcut(open-help)",
  "src/features/settings/search/SettingsSearch.tsx useShortcut(search-settings)",
  "src/features/thread/useThreadSearch.ts useShortcut(search-thread)",
  "src/workspace/shell/shellKeys.ts useShortcut(close-tab)",
  "src/workspace/shell/shellKeys.ts useShortcut(maximize-pane)",
  "src/workspace/shell/shellKeys.ts useShortcut(new-tab)",
  "src/workspace/shell/shellKeys.ts useShortcut(next-pane)",
  "src/workspace/shell/shellKeys.ts useShortcut(next-tab)",
  "src/workspace/shell/shellKeys.ts useShortcut(next-tab-other)",
  "src/workspace/shell/shellKeys.ts useShortcut(previous-pane)",
  "src/workspace/shell/shellKeys.ts useShortcut(previous-tab)",
  "src/workspace/shell/shellKeys.ts useShortcut(previous-tab-other)",
  "src/workspace/shell/shellKeys.ts useShortcut(reopen-tab)",
];
