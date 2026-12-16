import { findListStrip } from "../../features/composer/useComposerExpand";

/**
 * A card that floats above a conversation's composer (the out-of-channel mention card,
 * PendingMentionActionStrip): hints above the composer float and never move the composer (raft-design
 * working-agents.md, "Hints above the composer"). One hint at a time on the composer's edge: the card
 * sits directly on the composer, and while it shows it covers the status row (AgentTypingLine: who is
 * typing or working, the failed-turn line, the Worker line), which yields until the card is gone
 * (artin, #proj-mobile:7ebe2479 25ea9c79 / 603d5bde / 689f3625). The card asks the reader to act; the
 * row is ambient.
 *
 * The card is a pure float: the list's end makes no room for it (it may cover the end of the newest
 * message while it shows; it is short-lived and dismissible). Only the row reserves room, and only
 * while it is active (AgentTypingListEnd): a row the card covers keeps its room, so the card coming or
 * going never moves the list (as the App, mobile#6892).
 *
 * The card sits in the composer, the row, the list's end and Back to bottom in the list's container
 * (the element marked COMPOSER_LIST_STRIP_ATTR right before the composer's host), so neither can read
 * the other in CSS. While the card floats, this marks the list's container:
 * - COMPOSER_FLOAT_CARD_ATTR: the row is not drawn (nor heard; its list-end room stays), and the end
 *   fade drops the row's band (AgentTypingLine's classes);
 * - `--composer-float-height`: how far the card reaches above the list's edge, which
 *   ABOVE_AGENT_TYPING_LINE_CLASS adds to Back to bottom's `--message-list-bottom-inset`, so the pill
 *   stands above the card.
 * Nothing is written while the card does not float (the expanded composer keeps it in its flow) or
 * outside a conversation (no list's container).
 */
export const COMPOSER_FLOAT_HEIGHT_VAR = "--composer-float-height";
export const COMPOSER_FLOAT_CARD_ATTR = "data-composer-float-card";

/** Sets or clears the variable. */
function setVar(element: HTMLElement, name: string, px: number | null): void {
  const value = px === null ? "" : `${px}px`;
  if (element.style.getPropertyValue(name) === value) return;
  if (px === null) element.style.removeProperty(name);
  else element.style.setProperty(name, value);
}

function setMark(element: HTMLElement, on: boolean): void {
  if (element.hasAttribute(COMPOSER_FLOAT_CARD_ATTR) === on) return;
  if (on) element.setAttribute(COMPOSER_FLOAT_CARD_ATTR, "");
  else element.removeAttribute(COMPOSER_FLOAT_CARD_ATTR);
}

/** Marks the list's container while the card floats on the composer, until the returned cleanup. */
export function attachFloatingComposerCard(card: HTMLElement): () => void {
  const strip = findListStrip(card);
  if (!strip) return () => {};
  const clear = () => {
    setMark(strip, false);
    setVar(strip, COMPOSER_FLOAT_HEIGHT_VAR, null);
  };
  const sync = () => {
    const stripBox = strip.getBoundingClientRect();
    const cardBox = card.getBoundingClientRect();
    // A card inside a hidden composer (editing a message keeps it mounted under `hidden`) has an
    // empty box: it floats nowhere, so it covers nothing.
    const floating = getComputedStyle(card).position === "absolute" && cardBox.height > 0;
    if (!floating || stripBox.height === 0) {
      clear();
      return;
    }
    setMark(strip, true);
    const reach = stripBox.bottom - cardBox.top;
    setVar(strip, COMPOSER_FLOAT_HEIGHT_VAR, reach > 0 ? Math.ceil(reach) : null);
  };
  sync();
  const resize = typeof ResizeObserver === "function" ? new ResizeObserver(sync) : null;
  resize?.observe(card);
  resize?.observe(strip);
  if (card.parentElement) resize?.observe(card.parentElement);
  return () => {
    resize?.disconnect();
    clear();
  };
}
