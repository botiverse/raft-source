/**
 * The agent status row above the composer as chips (#proj-mobile:#640, option C, artin; flag
 * `agent_status_chips_v0`): one row that never wraps, with a failed-turn chip (AgentFailedTurnChip)
 * and a working chip (AgentTypingLine). Shapes from raft-design foundations/shape.md: a 28px chip
 * takes `radius-chip` (Jasper, 2026-12-13), on every device; on a touch screen its hit area grows to
 * 44px tall with a pseudo-element while the chip stays 28px. The row's left edge is the composer
 * frame's (COMPOSER_EDGE_CLASS), not the composer text's.
 */
import { COMPOSER_EDGE_CLASS } from "./composerHost";

/** The row: 32px (the 28px chip and 2px above and below, about the text line's old rhythm), never wraps. */
export const STATUS_CHIP_ROW_CLASS = `absolute inset-x-0 bottom-0 flex h-8 min-w-0 flex-nowrap items-center gap-1.5 ${COMPOSER_EDGE_CLASS}`;

/** The row's height while it shows. It floats over the list's end, which grows by it while it shows (AgentTypingLine STATUS_ROW_HEIGHT, AgentTypingListEnd). */
export const STATUS_CHIP_LINE_CLASS = "relative h-8";

/**
 * On a touch screen an `::after` 44px tall across the control (the chip itself stays 28px). It grows
 * upward from the row's bottom edge, over the list, never down into the composer painted below:
 * `bottom: calc(50% - 16px)` puts its foot on the edge of the 32px row for any control centred in it.
 */
const TOUCH_HIT_CLASS = "pointer-coarse:after:absolute pointer-coarse:after:inset-x-0 pointer-coarse:after:bottom-[calc(50%-16px)] pointer-coarse:after:h-11";

/** A chip's frame: 28px, `radius-chip`, a hairline border, footnote type. */
const STATUS_CHIP_SHAPE_CLASS = "pointer-events-auto relative h-7 min-w-0 max-w-full rounded-chip border text-footnote";

/** A chip that is one button. */
const STATUS_CHIP_BUTTON_CLASS = `${STATUS_CHIP_SHAPE_CLASS} inline-flex items-center gap-1.5 ps-1.5 pe-2 text-left outline-none focus-visible:shadow-focus ${TOUCH_HIT_CLASS}`;

const FAILED_INK_CLASS = "border-warning-muted bg-warning-soft text-warning-strong";

/** The failed-turn chip as one button (2+ agents): warning soft ground, warning muted hairline, warning strong ink. */
export const FAILED_STATUS_CHIP_CLASS = `${STATUS_CHIP_BUTTON_CLASS} ${FAILED_INK_CLASS}`;

/** The failed-turn chip of one agent: a frame holding its label's button and its fix action's (no nested buttons). */
export const FAILED_STATUS_CHIP_FRAME_CLASS = `${STATUS_CHIP_SHAPE_CLASS} inline-flex items-stretch ${FAILED_INK_CLASS}`;

/** The label's button inside a chip's frame: the chip's full height, its start padding. */
export const STATUS_CHIP_PART_CLASS = `relative flex min-w-0 items-center gap-1.5 rounded-chip ps-1.5 pe-2 text-left outline-none focus-visible:shadow-focus ${TOUCH_HIT_CLASS}`;

/**
 * The fix action in a failed chip. TextLink gives it a 44px touch area centred on it; here it is
 * moved up to stand on the row's bottom edge like the chips' (TOUCH_HIT_CLASS), so it does not reach
 * into the composer. Important: TextLink's own centring has the same variants and would win.
 */
export const FAILED_STATUS_CHIP_ACTION_BUTTON_CLASS = "pointer-events-auto whitespace-nowrap text-footnote font-semibold text-warning-strong pointer-coarse:after:top-auto! pointer-coarse:after:bottom-[calc(50%-16px)]! pointer-coarse:after:translate-y-0!";

/** The working chip's shape and ground; its ink is the typing line's (AgentTypingLine LINE_INK). */
export const WORKING_STATUS_CHIP_CLASS = `${STATUS_CHIP_BUTTON_CLASS} border-line-hairline bg-fill-subtle hover:bg-fill-medium open-popup:bg-fill-medium`;

/** The working chip when it is not a button (a DM's or thread's typing beside a failed chip). */
export const WORKING_STATUS_CHIP_STATIC_CLASS = `${STATUS_CHIP_SHAPE_CLASS} inline-flex items-center gap-1.5 ps-1.5 pe-2 border-line-hairline bg-fill-subtle`;

/** The divider before a single failure's fix action inside its chip. */
export const FAILED_STATUS_CHIP_ACTION_CLASS = "flex shrink-0 items-center gap-1 border-s border-warning-muted px-2";

/** Marks the failed chip (`failed`) and the chips' labels (the working chip's: `working`) for the row's measurement. */
export const STATUS_CHIP_ATTR = "data-status-chip";
export const STATUS_CHIP_LABEL_ATTR = "data-status-chip-label";

/**
 * What the working chip says: `full` its sentence ("3 agents working here"), `short` the summary
 * ("3 agents working", layout.workingNow.summary) and `count` faces and a number. No new strings.
 */
export type WorkingChipLevel = "full" | "short" | "count";

export interface WorkingChipFit {
  /** The row's inner width (padding off). 0 or less: not measured yet (or no layout, as in tests). */
  available: number;
  /** The gap between the chips. */
  gap: number;
  /** Whether a failed chip shares the row (the working chip then starts at its summary). */
  withFailure: boolean;
  /** The failed chip's width with its label untruncated; 0 while it is not in the row yet. */
  failedWidth: number;
  /** The working chip's width without its label (faces, padding, border, gaps). */
  workingChrome: number;
  /** Each label's natural width. */
  labelWidths: Readonly<Record<WorkingChipLevel, number>>;
}

/**
 * The working chip steps down by room: alone it says its sentence, then the summary, then the count;
 * beside a failed chip it starts at the summary. When even that does not fit it shows faces and the
 * count, which never shrink, and the failed chip's label truncates instead.
 */
export function chooseWorkingChipLevel(fit: WorkingChipFit): WorkingChipLevel {
  const order: readonly WorkingChipLevel[] = fit.withFailure ? ["short", "count"] : ["full", "short", "count"];
  if (!(fit.available > 0)) return order[0]!;
  const used = fit.withFailure ? fit.failedWidth + fit.gap : 0;
  for (const level of order) {
    if (level === "count") break;
    // Half a pixel of slack for subpixel widths.
    if (used + fit.workingChrome + fit.labelWidths[level] <= fit.available + 0.5) return level;
  }
  return "count";
}

/** The width a truncating element would take untruncated: its box less its label's clipped width plus the label's full width. */
export function naturalChipWidth(chip: HTMLElement): number {
  const label = chip.querySelector<HTMLElement>(`[${STATUS_CHIP_LABEL_ATTR}]`);
  const box = chip.getBoundingClientRect().width || chip.offsetWidth;
  if (!label) return box;
  return box - label.clientWidth + label.scrollWidth;
}

/** Reads the row as laid out now; the label widths come from the hidden measuring spans. */
export function measureWorkingChipFit(
  row: HTMLElement,
  measures: Readonly<Record<WorkingChipLevel, HTMLElement | null>>,
  withFailure: boolean,
): WorkingChipFit | null {
  const workingLabel = row.querySelector<HTMLElement>(`[${STATUS_CHIP_LABEL_ATTR}="working"]`);
  const working = workingLabel?.parentElement;
  if (!workingLabel || !working) return null;
  const failed = row.querySelector<HTMLElement>(`[${STATUS_CHIP_ATTR}="failed"]`);
  const style = getComputedStyle(row);
  const available = row.clientWidth - (parseFloat(style.paddingLeft) || 0) - (parseFloat(style.paddingRight) || 0);
  const gap = parseFloat(style.columnGap) || 0;
  const workingBox = working.getBoundingClientRect().width || working.offsetWidth;
  const width = (el: HTMLElement | null) => (el ? el.getBoundingClientRect().width || el.offsetWidth : 0);
  return {
    available,
    gap,
    withFailure,
    failedWidth: withFailure && failed ? naturalChipWidth(failed) : 0,
    workingChrome: workingBox - width(workingLabel),
    labelWidths: { full: width(measures.full), short: width(measures.short), count: width(measures.count) },
  };
}
