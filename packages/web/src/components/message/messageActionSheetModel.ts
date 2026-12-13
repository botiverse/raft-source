import type { CSSProperties } from "react";
import type { DrawerProps } from "@botiverse/raft-ui";
import type { QuoteReplyAuthorType } from "./selectedTextQuote";

/**
 * Foundations/states.md touch long-press rule: finger must hold still for 500 ms;
 * movement beyond 10 px (or a second finger) cancels the hold.
 */
export const LONG_PRESS_HOLD_MS = 500;
export const LONG_PRESS_MOVE_TOLERANCE_PX = 10;

/**
 * Window after touch-opening the bottom sheet during which a stray synthetic
 * outside-press from lifting the finger is ignored so the sheet stays open.
 */
export const TOUCH_SHEET_OPEN_SHIELD_MS = 350;

/**
 * Two detents for the phone message action bottom sheet (#proj-frontend:#117,
 * sized as the App's, #proj-frontend:#120 / #proj-mobile:#462):
 * - Compact: the sheet opens at its actions' own height, so a normal menu
 *   shows whole (its last row is no longer cut in half) and a short one hugs
 *   its rows. A longer one stops under `MESSAGE_ACTION_SHEET_COMPACT_MAX_FRACTION`
 *   of the viewport with its last row cut in half, and drags up.
 * - Full: `1`, the sheet's whole height (`82dvh`, the most a bottom sheet
 *   rises, raft-ui drawer.md). It unlocks `DrawerBody` scrolling and hosts
 *   Select Text / Emoji Picker. The App's 80% Expanded detent is this one on
 *   the web: an 80% stop 2% under the 82% top would be a dead step.
 */
export const MESSAGE_ACTION_SHEET_COMPACT_MAX_FRACTION = 0.66;
export const MESSAGE_ACTION_SHEET_FULL_SNAP = 1;

export type MessageActionSheetDetent = "compact" | "full";

/** A Base UI drawer snap point: a viewport fraction (≤ 1) or a `px` length. */
export type MessageActionSheetSnapPoint = number | `${number}px`;

/**
 * The actions as laid out, measured from the sheet's top edge: where they end
 * (`contentPx`: the last row, the body's bottom padding and the bottom safe
 * area) and the middle of each row (plus the safe area), in the viewport they
 * were measured in.
 */
export interface MessageActionSheetFit {
  contentPx: number;
  rowMidsPx: readonly number[];
  viewportPx: number;
}

/**
 * The Compact snap point. Actions that fit under 66% of the viewport show
 * whole, at their own height. Longer ones stop at the middle of the last row
 * whose middle fits under the 66% cap: that half row says there is more below
 * (a cut on a sliver or on a nearly whole row reads as a mistake, and showed
 * up on Edit's text; #proj-frontend:#120). Before it is measured (or where
 * layout reports nothing), the cap itself.
 */
export function messageActionSheetCompactSnapPoint(fit: MessageActionSheetFit | null): MessageActionSheetSnapPoint {
  if (!fit || fit.contentPx <= 0 || fit.viewportPx <= 0) return MESSAGE_ACTION_SHEET_COMPACT_MAX_FRACTION;
  const capPx = Math.floor(fit.viewportPx * MESSAGE_ACTION_SHEET_COMPACT_MAX_FRACTION);
  if (fit.contentPx <= capPx) return `${Math.ceil(fit.contentPx)}px`;
  const halfRow = fit.rowMidsPx.filter((mid) => mid <= capPx).at(-1);
  return `${Math.floor(halfRow ?? capPx)}px`;
}

/**
 * Full-height subviews (`select-text`, `emoji-picker`) lock to the single Full
 * detent so sticky footers (Copy / Quote) never slip below the viewport on a
 * partial downward drag; swiping down dismisses cleanly.
 */
export const MESSAGE_ACTION_SHEET_SUBVIEW_SNAP_POINTS = [
  MESSAGE_ACTION_SHEET_FULL_SNAP,
] satisfies NonNullable<DrawerProps["snapPoints"]>;

export const MESSAGE_ACTION_SHEET_CONTENT_STYLE = {
  "--drawer-content-height": "82dvh",
} as CSSProperties;

/**
 * A tapped action row keeps its press fill this long before the sheet closes
 * and the action runs, so a quick tap visibly lands (App #462: 75ms). Skipped
 * under reduced motion, for rows that change the sheet in place, and for
 * actions that focus a text field (iOS raises the keyboard only for a focus
 * made during the tap).
 */
export const MESSAGE_ACTION_SHEET_TAP_CONFIRM_MS = 75;

/** A light tick on an action tap where the browser can vibrate (Android Chrome; iOS Safari can't). */
export function vibrateActionTap(): void {
  try {
    navigator.vibrate?.(10);
  } catch {
    // No vibration here: the press fill is the feedback.
  }
}

export function prefersReducedMotion(): boolean {
  return typeof window !== "undefined"
    && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;
}

export type MessageActionSheetView = "actions" | "select-text" | "emoji-picker";

/** True when touch movement exceeds the 10 px long-press tolerance (scrolling). */
export function isLongPressMoveBeyondTolerance(
  start: { x: number; y: number },
  current: { x: number; y: number },
): boolean {
  return Math.hypot(current.x - start.x, current.y - start.y) > LONG_PRESS_MOVE_TOLERANCE_PX;
}

/**
 * Read the non-whitespace slice currently selected inside a textarea, or `""`
 * when the caret is collapsed or only whitespace is highlighted.
 */
export function selectedTextInTextarea(field: HTMLTextAreaElement | null): string {
  if (!field) return "";
  const start = field.selectionStart ?? 0;
  const end = field.selectionEnd ?? 0;
  if (end <= start) return "";
  const text = field.value.slice(start, end);
  return text.trim() ? text : "";
}

export interface MessageActionSheetSelectTextProps {
  senderName: string;
  time: string;
  markdown: string;
  quoteChannelId: string;
  canQuote: boolean;
  messageId?: string;
  senderType?: QuoteReplyAuthorType;
  createdAt?: string;
  showBack: boolean;
  onBack: () => void;
  onQuoted: () => void;
  onClose: () => void;
}

export interface MessageActionSheetProps {
  open: boolean;
  initialView: MessageActionSheetView;
  initialDetent?: MessageActionSheetDetent;
  openedAtMs: number;
  onClose: () => void;
  onClosed: () => void;
  /** Quick reactions strip */
  showQuickReactions: boolean;
  onQuickReact: (emoji: string) => void;
  onEmojiPickerOpened: () => void;
  onEmojiPicked: (emoji: string) => void;
  /** Thread section */
  showThreadSection: boolean;
  showReplyInThread: boolean;
  onReplyInThread: () => void;
  showOwnThreadFollow: boolean;
  threadFollowed: boolean;
  onToggleOwnThreadFollow: () => void;
  enclosingThreadFollowed: boolean | null;
  enclosingThreadFollowDisabled: boolean;
  onToggleEnclosingThreadFollow: () => void;
  showMarkThreadUnread: boolean;
  onMarkThreadUnread: () => void;
  /** Task section */
  showTaskSection: boolean;
  linkedTaskStatus: "done" | "open" | null;
  onToggleTaskDone: () => void;
  onCreateTask: () => void;
  /** Take elsewhere section */
  showQuote: boolean;
  onQuoteWholeMessage: () => void;
  /** Starts the copy; the sheet closes itself after the tap's hold. */
  onCopyMarkdown: () => void;
  /** Starts the copy; the sheet closes itself after the tap's hold. */
  onCopyLink: () => void;
  showForward: boolean;
  onForward: () => void;
  canSelectText: boolean;
  onSelectTextOpened: () => void;
  showSelectMessage: boolean;
  onSelectMessage: () => void;
  /** Personal section */
  isSaved: boolean;
  onToggleSave: () => void;
  showManualTranslation: boolean;
  manualTranslationPending: boolean;
  onManualTranslate: () => void;
  /** Agent View Context section */
  viewContextAgentId: string | null;
  onViewContext: () => void;
  /** Delete (for everyone): your own message within its window (#proj-chat:#55); opens the confirm. */
  showDelete: boolean;
  onDelete: () => void;
  /** Edit: only alongside Delete (the same messages), unless edited to the limit. */
  showEdit: boolean;
  onEdit: () => void;
  /** Select text subview metadata */
  senderName: string;
  time: string;
  markdown: string;
  quoteChannelId: string;
  messageId?: string;
  senderType?: QuoteReplyAuthorType;
  createdAt?: string;
}
