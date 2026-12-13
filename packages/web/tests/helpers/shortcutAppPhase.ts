import { SHORTCUT_BUBBLE_PHASE_DEBT } from "../../src/features/shortcuts/tests/fixtures/shortcutBubblePhaseDebt";
import type { ShortcutPhase } from "../../src/features/shortcuts/dispatcher";

/**
 * The phase the app registers a shortcut in at `site` (`<file> useShortcut(<id>)`, as shortcutBubblePhaseDebt.ts
 * lists it): bubble while it is listed there, else the capture default. For a test's stand-in of an app handler, so
 * moving the app's to capture moves the stand-in too, and the test shows what that changes (#triage:#727).
 */
export function appShortcutPhase(site: string): ShortcutPhase {
  return SHORTCUT_BUBBLE_PHASE_DEBT.includes(site) ? "bubble" : "capture";
}
