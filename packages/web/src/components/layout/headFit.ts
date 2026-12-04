import { useCallback, useLayoutEffect, useState } from "react";
import type { Ref } from "react";

import { resizeObserverOf } from "../../utils/ownerDocument";

/**
 * #189 rule 6 (#proj-raft-ui:#189, the design lead's prototype `headModel`): a column's head always fits it. The title
 * ellipsizes; where the buttons don't fit, the column's own actions fold into ⋯, the last first, while ⋯, Expand and
 * Close never fold. ⋯ shows only with something in it. PanelAction is 32px, 4px apart (raft-design panel.md).
 */

export const HEAD_ACTION_WIDTH = 32;
export const HEAD_ACTION_GAP = 4;
/** The Agent followers button in a thread's or a task's head (up to three faces and the count). */
export const FOLLOWERS_HEAD_WIDTH = 64;
/** The title's least room before the actions fold (the prototype's 56; tabs in its place, 120). */
const TITLE_MIN = 56;
const TABS_MIN = 120;

export interface HeadFit {
  /** The head's width; 0 where it isn't measured yet (everything shows). */
  width: number;
  /** Buttons before the title (Back, a stacked section's fold chevron): 40px each, the head's start margin 13. */
  lead: number;
  /** Each of the column's own actions' width, in order (32 for a PanelAction; a row of faces wider). */
  own: readonly number[];
  /** The window controls shown: Expand and Close (0 to 2). */
  controls: number;
  /** What ⋯ holds besides folded actions (the column's own commands, Move Left / Move Right). */
  menuItems: number;
  /** Tabs stand in the title's place (rule 4). */
  tabs?: boolean;
  /** What else the head's content needs beside the title, at the least (an Artifact's readers in its meta line). */
  content?: number;
  /**
   * What else stands before the title, in px (the side window's switch chip and its separator, PanelHeadLead): room
   * the title and the buttons don't have. It never folds itself.
   */
  leadWidth?: number;
}

/** How many of the head's own actions show as buttons; the rest go into ⋯. */
export function shownOwnActions({ width, lead, own, controls, menuItems, tabs = false, content = 0, leadWidth = 0 }: HeadFit): number {
  if (width <= 0) return own.length;
  const room = width - (lead > 0 ? 13 : 20) - 13 - 40 * lead - leadWidth - (tabs ? TABS_MIN : TITLE_MIN) - content;
  for (let shown = own.length; shown > 0; shown -= 1) {
    const menu = menuItems + (own.length - shown) > 0 ? 1 : 0;
    const fixed = controls + menu;
    const need = own.slice(0, shown).reduce((total, w) => total + w, 0) + HEAD_ACTION_WIDTH * fixed + HEAD_ACTION_GAP * (shown + fixed - 1);
    if (need <= room) return shown;
  }
  return 0;
}

/** The icon buttons a phone's pushed page has after its title, at most (raft-design page-structure.md, Phone). */
const PHONE_HEAD_BUTTONS = 2;

/**
 * On a phone a conversation's head is a pushed page's: Back, the title, and at most two icon buttons (raft-design
 * page-structure.md, Phone). Its own actions are 44px there, not the 32 `shownOwnActions` counts, and one layout at
 * every phone width reads better than one that changes its buttons between 360 and 430px: so one of them (Search, or
 * the one `mobile_phone_header_action_v0` picks, `phoneHeadPrimary`) and ⋯ show, and every other folds into ⋯, as many
 * as the head has. A head of two keeps both, with no ⋯. Returns how many of `own` actions fold, the last first.
 */
export function phoneHeadFold(own: number): number {
  return own > PHONE_HEAD_BUTTONS ? own - (PHONE_HEAD_BUTTONS - 1) : 0;
}

/** An action a phone's conversation head can show beside ⋯, as `mobile_phone_header_action_v0` names it. */
export type PhoneHeadAction = "search" | "call" | "tasks" | "files" | "details";
/** What the flag's order can say: an action, or `none` (⋯ alone). */
export type PhoneHeadChoice = PhoneHeadAction | "none";

/**
 * What a phone's head shows beside ⋯ (ChannelOverflowMenu `primary`): a choice, or `pending`, the flag still being read
 * with no variant remembered for the server: the one button's place is kept empty and every action is in ⋯.
 */
export type PhoneHeadShown = PhoneHeadChoice | "pending";

const PHONE_HEAD_CHOICES: readonly PhoneHeadChoice[] = ["search", "call", "tasks", "files", "details", "none"];

/**
 * The order `mobile_phone_header_action_v0`'s variant gives, as the mobile App reads it
 * (parsePhoneConversationHeaderPrimaryConfig): comma-separated, trimmed, any case; `settings` is `details`; a name it
 * doesn't know is skipped, a repeat counts once, and nothing after `none` counts. Empty (no variant, or no name it
 * knows): Search, as before.
 */
export function parsePhoneHeadOrder(variant: string | null | undefined): readonly PhoneHeadChoice[] {
  const order: PhoneHeadChoice[] = [];
  for (const token of (variant ?? "").split(",")) {
    const word = token.trim().toLowerCase();
    const name = PHONE_HEAD_CHOICES.find((choice) => choice === (word === "settings" ? "details" : word));
    if (!name || order.includes(name)) continue;
    order.push(name);
    if (name === "none") break;
  }
  return order;
}

/**
 * The one action a phone's conversation head shows beside ⋯ (artin, 2026-11-25; the mobile App's
 * splitPhoneConversationHeaderActions): the first in `order` the head has (`available`), or `none` reached first,
 * which leaves ⋯ alone with every action in it, on every head, one of two (`fold` 0) too. Everything else is in ⋯, in
 * the head's order. Null where `fold` decides, as before: Search beside ⋯ (nothing in the order is there, or it names
 * Search first), or a head of two keeping both.
 */
export function phoneHeadPrimary(order: readonly PhoneHeadChoice[], available: readonly PhoneHeadAction[], fold: number): PhoneHeadChoice | null {
  const chosen = order.find((choice) => choice === "none" || available.includes(choice)) ?? null;
  if (chosen === "none") return chosen;
  return fold === 0 || chosen === "search" ? null : chosen;
}

/** A head's width as it lays out (a ref callback and the width), measured again whenever it changes. */
export function useHeadWidth(): [(element: HTMLElement | null) => void, number, HTMLElement | null] {
  const [element, setElement] = useState<HTMLElement | null>(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    if (!element) return;
    const measure = () => setWidth(Math.round(element.getBoundingClientRect().width));
    measure();
    const Observer = resizeObserverOf(element);
    const observer = Observer ? new Observer(measure) : null;
    observer?.observe(element);
    return () => observer?.disconnect();
  }, [element]);
  const ref = useCallback((node: HTMLElement | null) => setElement(node), []);
  return [ref, width, element];
}

const assign = <T,>(ref: Ref<T> | undefined, node: T | null) => {
  if (typeof ref === "function") ref(node);
  else if (ref) (ref as { current: T | null }).current = node;
};

/** Two refs as one, stable while they are (a head both measured and a drag's node). */
export function useMergedRef<T>(a: Ref<T> | undefined, b: Ref<T> | undefined): (node: T | null) => void {
  return useCallback((node: T | null) => {
    assign(a, node);
    assign(b, node);
  }, [a, b]);
}
