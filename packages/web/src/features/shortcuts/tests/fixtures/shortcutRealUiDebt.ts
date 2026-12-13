/**
 * Shortcuts with no real-UI test yet (#727): no test file holds a `shortcut-test` marker for them
 * (shortcutRealUiDebtRatchet.test.ts). This list only shrinks: when you add a real-UI test that presses one of these
 * keys and checks what it does, mark the test and delete the id here (the ratchet test fails until you do). Never add
 * an id: a new shortcut lands with its real-UI test (docs/development/test-judgment.md).
 */
export const SHORTCUT_REAL_UI_DEBT: readonly string[] = [
  // global
  "open-help",
  // channels and threads
  "search-channel",
  "search-thread",
  "previous-match",
  "jump-ends",
  // previews and comments
  "comment-selection",
  // artifacts
  "comment-new-line",
  "comment-other-action",
  // tabs
  "new-tab",
  "next-tab",
  "previous-tab",
  "previous-tab-other",
  "next-pane",
  "previous-pane",
  // other
  "save-computer-description",
  "resize-big-steps",
  "open-actions-menu",
];
