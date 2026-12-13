// Pure layout rules for the title-bar workspace strip (task #140); see
// WorkspaceStrip.tsx. Kept framework-free so they are unit-testable.

/**
 * The avatar button's width where it can't be measured (no layout, e.g.
 * jsdom): raft-ui Button `icon-md` by touch, 32px. With a mouse on a desktop
 * raft-ui makes it the control height (34px, desktop density), so the bar
 * measures the rendered button instead (useStripLayout, the strip's slot probe).
 */
export const STRIP_BUTTON_PX = 32;
/** The gap between avatars (gap-1): n avatars need n slots minus one gap. */
export const STRIP_GAP_PX = 4;
/** One slot = the avatar button + the gap after it. */
export const STRIP_SLOT_PX = STRIP_BUTTON_PX + STRIP_GAP_PX;
/** The strip's lead before its first avatar (WorkspaceStrip's pl-2). */
const STRIP_LEAD_PX = 8;
/**
 * What the hairline before an out-of-range current workspace adds over a plain
 * gap: one more gap-1 plus the 1px line, so the line sits in the middle of
 * a 9px gap. Always reserved, so the count never depends on which workspace
 * is current.
 */
export const STRIP_DIVIDER_PX = 5;

/**
 * Width the avatars may use, given `spanPx` from the name slot's end to the
 * history controls' box. The strip uses all of it: the air before the
 * controls is their own 8px lead (pl-2), the same 8px the strip keeps after
 * the name, so the avatars sit between two equal gaps, with no spare slot
 * before ‹ ›. What is left over is under one slot and goes to the search
 * field (useElasticSearch): avatars keep a fixed rhythm rather than spreading
 * out with the window.
 */
export function stripFreePx(spanPx: number): number {
  return Math.max(0, spanPx - STRIP_LEAD_PX + STRIP_GAP_PX - STRIP_DIVIDER_PX);
}
/** Pointer travel before a press becomes a drag (a click still switches); the switcher menu uses 6. */
export const STRIP_DRAG_THRESHOLD_PX = 6;

/**
 * New switcher order after dragging the item at `from` by `shift` slots.
 * Only the strip's head items (the list's first ones) are draggable, so the
 * strip index IS the list index.
 */
export function reorderAfterDrag(order: readonly string[], from: number, shift: number): string[] {
  const to = Math.max(0, Math.min(order.length - 1, from + shift));
  if (to === from) return [...order];
  const next = [...order];
  const [moved] = next.splice(from, 1);
  next.splice(to, 0, moved);
  return next;
}

/** A single extra avatar reads as noise, not a switcher. */
export const STRIP_MIN = 2;

/** The widest name the slot reserves room for while the strip shows. */
export const NAME_MAX_PX = 120;
/** The narrowest the slot's name gets (a longer name truncates to it) before the strip hides instead. */
export const NAME_MIN_PX = 72;

/**
 * The name's width in its slot: the longest name (`widestPx`), up to
 * NAME_MAX_PX. Where that leaves less than STRIP_MIN avatars, the name gives
 * up just what they are short of, down to NAME_MIN_PX: otherwise one long name
 * somewhere in the list hid the strip with room to spare beside a short
 * current name. `spanPx` is the width from where the name starts to the
 * history controls' box. Like the rest, from the list alone, never from which
 * workspace is current.
 */
export function stripNamePx(spanPx: number, widestPx: number, total: number, slotPx: number): number {
  const full = Math.min(NAME_MAX_PX, widestPx);
  if (total < STRIP_MIN) return full;
  if (stripCapacity(stripFreePx(spanPx - full), total, slotPx) > 0) return full;
  // What STRIP_MIN avatars leave of the span (stripFreePx, solved for the name).
  const name = Math.floor(stripFreePx(spanPx) - STRIP_MIN * slotPx);
  return name >= Math.min(NAME_MIN_PX, full) ? name : full;
}

/**
 * How many avatars fit in `freePx` (no fixed cap: the space decides), or 0
 * below STRIP_MIN. `slotPx` is one avatar button plus its gap, as rendered
 * (useStripLayout's avatarSlotPx); callers always pass it, so a fixed 32px
 * avatar can't be counted where raft-ui renders 34.
 */
export function stripCapacity(freePx: number, total: number, slotPx: number): number {
  if (total < 2) return 0;
  const fit = Math.min(total, Math.floor(freePx / slotPx));
  return fit >= STRIP_MIN ? fit : 0;
}

/**
 * Which workspaces to show: the first `n` in switcher order. If the current one
 * sits beyond them, it takes the last slot (after a hairline divider) so "where
 * am I" is always visible in the strip.
 */
export function stripItems<T extends { id: string }>(servers: readonly T[], currentId: string | null, n: number): { items: T[]; currentOutside: boolean } {
  if (n <= 0) return { items: [], currentOutside: false };
  const head = servers.slice(0, n);
  const at = servers.findIndex((s) => s.id === currentId);
  if (at === -1 || at < n) return { items: head, currentOutside: false };
  return { items: [...servers.slice(0, n - 1), servers[at]], currentOutside: true };
}

// The CJK characters between which and a letter or digit `text-autospace:
// normal` draws its gap (raft-ui 0.108.0 sets it on the root). Chrome 158
// spaces Han, kana (with the marks kana share, such as ー), Bopomofo and
// Hangul alike; punctuation and full-width letters and digits get none, and a
// combining mark belongs to the letter before it.
const AUTOSPACE_IDEOGRAPH = /[\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}\p{scx=Bopomofo}\p{scx=Hangul}]/u;
const AUTOSPACE_ALNUM = /[\p{L}\p{Nd}]/u;
const AUTOSPACE_FULLWIDTH = /[\uFF10-\uFF19\uFF21-\uFF3A\uFF41-\uFF5A]/u;
const AUTOSPACE_MARK = /\p{M}/u;

function autospaceClass(char: string): "ideograph" | "alnum" | null {
  if (AUTOSPACE_IDEOGRAPH.test(char)) return "ideograph";
  if (AUTOSPACE_FULLWIDTH.test(char)) return null;
  return AUTOSPACE_ALNUM.test(char) ? "alnum" : null;
}

/**
 * The width `text-autospace` adds to `text`: 1/8 em at each place an
 * ideograph meets a letter or a digit. Canvas `measureText` leaves it out, so
 * a name measured there would come out narrower than it renders
 * (#proj-raft-ui:#334).
 */
export function autospaceGapPx(text: string, fontPx: number): number {
  let gaps = 0;
  let prev: ReturnType<typeof autospaceClass> = null;
  for (const char of text) {
    if (AUTOSPACE_MARK.test(char)) continue;
    const cls = autospaceClass(char);
    if (prev && cls && prev !== cls) gaps += 1;
    prev = cls;
  }
  return (gaps * fontPx) / 8;
}
