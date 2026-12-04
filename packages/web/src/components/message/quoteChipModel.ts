import { createContext, useContext, useMemo } from "react";
import type { ResolvedInlineQuote } from "@botiverse/raft-shared";
import { useAgentStore } from "../../store/agentStore";
import { useAuthStore } from "../../store/authStore";
import { useMessageStore } from "../../store/messageStore";
import { useServerStore } from "../../store/serverStore";

/**
 * Quote Reply v1 quote chips (raft-design conversation.md "Quotes in the composer and the message";
 * product owner cindyz, design direction 2). One chip for a quote, in the
 * composer and in the sent message: the author's avatar, the author in
 * semibold, a one-line excerpt in `text-footnote`, `foreground-muted` ink on a
 * `fill-muted` chip. Phone (the type scale's phone: below `md`, or a touch
 * screen at any width) makes every chip the full width of its column so the
 * × line up; desktop hugs the content up to 360px.
 */

/** What leads the chip: the quoted author's avatar (default), or nothing. */
export type QuoteChipLeading = "avatar" | "none";

/** The one switch for the chip's leading avatar (cindyz chose the avatar on 2026-11-22). */
export const QUOTE_CHIP_LEADING_DEFAULT: QuoteChipLeading = "avatar";

/** Lets a surface (the visual-testing comparison) render the other leading without a prop drill. */
export const QuoteChipLeadingContext = createContext<QuoteChipLeading>(QUOTE_CHIP_LEADING_DEFAULT);

export function useQuoteChipLeading(): QuoteChipLeading {
  return useContext(QuoteChipLeadingContext);
}

/** A selected passage starts with "…" so it reads differently from a whole message. */
export function quoteChipExcerpt(excerpt: string, isPartial: boolean): string {
  const oneLine = excerpt.replace(/\s+/g, " ").trim();
  if (!isPartial || !oneLine) return oneLine;
  return oneLine.startsWith("…") ? oneLine : `…${oneLine}`;
}

/**
 * The chip box. Phone first: full width, 30px; desktop with a mouse (raft-ui's
 * desktop type query, `md` + fine pointer): hugs its content, 26px, at most 360px.
 */
export const QUOTE_CHIP_FRAME_CLASS = [
  "flex min-w-0 items-center rounded-chip",
  "h-[30px] w-full md:pointer-fine:h-[26px] md:pointer-fine:w-fit md:pointer-fine:max-w-[360px]",
].join(" ");

/** The chip's fill: `fill-muted`, one step darker (`fill-strong`) on hover; armed (danger-soft, danger ring) wins over hover and flash. */
export function quoteChipFrameStateClass({ armed, flashing, interactive }: { armed?: boolean; flashing?: boolean; interactive?: boolean }): string {
  if (armed) return "bg-danger-soft inset-ring inset-ring-danger-strong";
  if (flashing) return "bg-info-soft";
  return interactive ? "bg-fill-muted hover:bg-fill-strong" : "bg-fill-muted";
}

/** The chip's content row when nothing is pressable (a read-only projection). */
export const QUOTE_CHIP_STATIC_CLASS =
  "flex h-full min-w-0 flex-1 items-center gap-1.5 rounded-chip px-1.5 text-left text-footnote text-foreground-muted";

/** The chip's main control (jumps to the quoted message, in the composer and in a message): fills the chip up to the trailing controls. */
export const QUOTE_CHIP_MAIN_CLASS = [
  QUOTE_CHIP_STATIC_CLASS,
  "cursor-pointer outline-none focus-visible:keyboard:inset-ring-2 focus-visible:keyboard:inset-ring-foreground",
  "disabled:cursor-default disabled:opacity-60",
].join(" ");

/**
 * An icon control inside the chip (×, reply below): 28px on a phone, 22px with
 * a mouse. On a touch screen a transparent `::after` takes its hit area to
 * 44px tall; the width side is set per button (see the two below), so the two
 * neighbours never share a hit area.
 */
export const QUOTE_CHIP_ICON_BUTTON_CLASS = [
  "relative inline-flex shrink-0 items-center justify-center rounded-sticker text-foreground-hint outline-none",
  "pointer-coarse:after:absolute pointer-coarse:after:-inset-y-2",
  "size-7 md:pointer-fine:size-[22px] [&>svg]:size-4 md:pointer-fine:[&>svg]:size-3.5",
  "hover:bg-fill-medium hover:text-foreground active:bg-fill-medium",
  "focus-visible:keyboard:inset-ring-2 focus-visible:keyboard:inset-ring-foreground",
].join(" ");

export type QuoteAuthorType = ResolvedInlineQuote["author"]["type"];

export interface QuoteChipAvatar {
  type: "agent" | "human" | "app";
  url: string | null;
}

/**
 * The quoted author's avatar, or null when the author can't be told for sure.
 * The quote carries the author's name and kind, not their id:
 * - the quoted message is loaded: its sender, by id (a missing profile draws
 *   the kind's placeholder: the author is still known);
 * - else exactly one agent (for an agent) or one person (for a person) has
 *   that display name: that one;
 * - else (no match, or several): null, and the chip shows no avatar. Never
 *   guess between two people with the same name.
 */
export function useQuoteAuthorAvatar(messageId: string, authorName: string, authorType: QuoteAuthorType): QuoteChipAvatar | null {
  const agents = useAgentStore((s) => s.agents);
  const members = useServerStore((s) => s.members);
  const currentUser = useAuthStore((s) => s.user);
  const sender = useMemo(() => {
    const buckets = useMessageStore.getState().channelMessages;
    for (const list of Object.values(buckets)) {
      const found = list.find((m) => m.id === messageId);
      if (found) return { id: found.senderId, type: found.senderType, avatarUrl: found.externalAuthor?.avatarUrl ?? null };
    }
    return null;
  }, [messageId]);

  return useMemo<QuoteChipAvatar | null>(() => {
    if (sender) {
      if (sender.type === "agent") {
        return { type: "agent", url: agents.find((a) => a.id === sender.id)?.avatarUrl ?? null };
      }
      if (sender.type === "user") {
        if (currentUser && sender.id === currentUser.id) return { type: "human", url: currentUser.avatarUrl ?? null };
        return { type: "human", url: members.find((m) => m.userId === sender.id)?.avatarUrl ?? null };
      }
      return { type: "app", url: sender.avatarUrl };
    }
    if (authorType === "agent") {
      const matches = agents.filter((a) => (a.displayName || a.name) === authorName);
      return matches.length === 1 ? { type: "agent", url: matches[0]!.avatarUrl ?? null } : null;
    }
    if (authorType === "user") {
      const candidates = members
        .filter((m) => (m.displayName || m.name) === authorName)
        .map((m) => ({ id: m.userId, url: m.avatarUrl ?? null }));
      if (currentUser && (currentUser.displayName || currentUser.name) === authorName
        && !candidates.some((c) => c.id === currentUser.id)) {
        candidates.push({ id: currentUser.id, url: currentUser.avatarUrl ?? null });
      }
      if (candidates.length !== 1) return null;
      const only = candidates[0]!;
      // Your own avatar comes from your profile, which a member snapshot can lag behind.
      return { type: "human", url: currentUser && only.id === currentUser.id ? (currentUser.avatarUrl ?? null) : only.url };
    }
    return null;
  }, [agents, authorName, authorType, currentUser, members, sender]);
}

/** × ends the chip: its touch hit area reaches 16px past the chip's end (44px wide), never toward Reply below. */
export const QUOTE_CHIP_REMOVE_HIT_CLASS = "pointer-coarse:after:left-0 pointer-coarse:after:-right-4";

/** Reply below sits before ×: its touch hit area reaches 16px toward the excerpt (44px wide), never toward ×. */
export const QUOTE_CHIP_INSERT_HIT_CLASS = "pointer-coarse:after:-left-4 pointer-coarse:after:right-0";
