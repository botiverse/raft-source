import { useCallback } from "react";
import type { MouseEvent, ReactNode } from "react";
import { useIntl } from "react-intl";
import { Paperclip } from "lucide-react";
import { ArtifactIcon } from "@botiverse/ricons";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuItemLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@botiverse/raft-ui";
import { DropdownMenuPinnedFooter, PanelTitleTrigger } from "@botiverse/raft-ui/wip";
import { artifactLinkId, parseArtifactId } from "@botiverse/raft-shared";
import type { ArtifactId, ChannelId } from "@botiverse/raft-shared";

import { formatRelativeTime, formatShortRelativeTime } from "../../utils/relativeTime";
import { openObject } from "../../workspace/openObject";
import { artifactObjectRef } from "./artifactLegacyOpener";
import { useRecentArtifactsHere } from "./artifactRecentConversation";
import { RecentArtifactRecord } from "./ArtifactRecentRecord";
import type { ArtifactConversationPlace } from "./artifactRecentConversation";
import type { RecentArtifact } from "./artifactRecentStore";
import { ArtifactPopoverRowButton } from "./ArtifactPresence";

/**
 * The side card's title on a phone, and the App's own bar's (#proj-workspace:#291; a desktop head's title opens the
 * details instead, ArtifactDetailsTitle, which lists these too). With two or more Artifacts recently opened in this conversation
 * (artifactRecentStore: per person, per device) it is the trigger of their menu: raft-ui's PanelTitleTrigger, the title
 * and a small chevron after it, which stays when the title truncates. Picking one opens it in this card
 * as any in-app opening does (the viewer store: one Artifact in front, the page's `?artifact=` follows), at its
 * latest version. With fewer it is `plain`, the title as it always was. The version tag stays its own control
 * after it.
 *
 * `record`: the viewer data has loaded, so this Artifact (its title and the version shown) goes into the list;
 * not while the opener's card stands in for it.
 */
export function ArtifactRecentTitle({ card, record = false, plain, after }: {
  card: { id: ArtifactId; title: string; version: number };
  record?: boolean;
  /** The title as it is with no menu (the surface's, or the opener's card's). */
  plain: ReactNode;
  /** What follows the trigger in the heading (the file shown's path). */
  after?: ReactNode;
}) {
  const { place, items, trigger } = useRecentArtifactsHere();
  const current = artifactLinkId(card.id);
  const recorded = record && place ? <RecentArtifactRecord id={current} title={card.title} version={card.version} /> : null;
  if (!trigger || !place) return <>{recorded}{plain}</>;
  return (
    <>
      {recorded}
      {/* raft-ui's title trigger (DS Panel › A title that switches): the title's first letter stays where the plain
          title's is, and on a phone it is as tall as the title's line with a 44px tap target, so the two-line head
          keeps its height (a 44px trigger pushed the line under the title onto the head's edge: staging, 2026-11-14). */}
      <DropdownMenu>
        <DropdownMenuTrigger render={<PanelTitleTrigger />} data-testid="artifact-viewer-recent-trigger">
          <span data-testid="artifact-viewer-title">{card.title}</span>
        </DropdownMenuTrigger>
        <RecentArtifactsMenu place={place} items={items} current={current} />
      </DropdownMenu>
      {after}
    </>
  );
}

/**
 * The menu's rows (raft-design dropdown-menu): the Artifact icon, the title (truncated), then how long ago it was
 * opened, as short as the Artifacts home's rows say it ("3m ago", "2d ago"), in Space Mono; no version: picking one
 * opens its latest, which says nothing about its version (#proj-mobile:#440); the
 * current one is the checked radio item.
 * Then the conversation's Files card, where all its Artifacts are.
 */
function RecentArtifactsMenu({ place, items, current }: { place: ArtifactConversationPlace; items: readonly RecentArtifact[]; current: string }) {
  const { formatMessage, locale } = useIntl();
  const pick = useRecentPick(place, current);
  return (
    <DropdownMenuContent
      align="start"
      aria-label={place.name ? formatMessage({ id: "artifacts.viewer.recent.menuLabel" }, { conversation: place.name }) : formatMessage({ id: "artifacts.viewer.recent.menuLabelPlain" })}
      className="w-88"
      data-testid="artifact-recent-menu"
    >
      <DropdownMenuRadioGroup value={current} onValueChange={pick}>
        {items.map((item) => {
          const opened = new Date(item.openedAt).toISOString();
          return (
            <DropdownMenuRadioItem
              key={item.id}
              value={item.id}
              aria-label={formatMessage({ id: "artifacts.viewer.recent.itemLabel" }, { title: item.title, time: formatRelativeTime(opened, locale) ?? "" })}
              data-testid="artifact-recent-row"
              data-artifact-recent={item.id}
            >
              <ArtifactIcon aria-hidden />
              <DropdownMenuItemLabel>{item.title}</DropdownMenuItemLabel>
              <span className="shrink-0 font-mono text-mono-meta font-normal whitespace-nowrap text-foreground-hint">
                {formatShortRelativeTime(opened, locale) ?? ""}
              </span>
            </DropdownMenuRadioItem>
          );
        })}
      </DropdownMenuRadioGroup>
      {place.onShowAll ? (
        <DropdownMenuPinnedFooter>
          <DropdownMenuItem onClick={place.onShowAll} data-testid="artifact-recent-all">
            <Paperclip aria-hidden />
            <DropdownMenuItemLabel>{formatMessage({ id: "artifacts.viewer.recent.all" }, { conversation: place.name })}</DropdownMenuItemLabel>
          </DropdownMenuItem>
        </DropdownMenuPinnedFooter>
      ) : null}
    </DropdownMenuContent>
  );
}

/** Opens a picked one (its link id) as the menu and the details' rows do: in this card, or where `place` says; not the one shown. */
function useRecentPick(place: ArtifactConversationPlace, current: string): (value: unknown) => void {
  const { conversationId, onPick } = place;
  return useCallback((value: unknown) => {
    if (typeof value !== "string" || value === current) return;
    const id = parseArtifactId(value);
    if (!id) return;
    if (onPick) onPick(id);
    else openObject(artifactObjectRef({ id, version: null }), { from: "panel", conversationId: conversationId as ChannelId, analyticsSource: "other" });
  }, [conversationId, current, onPick]);
}

/**
 * The Artifacts opened lately in this conversation, as the details behind a desktop head's title list them
 * (ArtifactDetailsTitle, after who has seen it): the menu's rows above as buttons in a popover, the one shown marked
 * (`aria-current`), then the conversation's Files card. `onPicked`: the popover closes. Nothing with fewer than two
 * (useRecentArtifactsHere `trigger`), as the title is no menu then either.
 */
export function ArtifactRecentRows({ current, onPicked }: { current: ArtifactId; onPicked: () => void }) {
  const { place, items, trigger } = useRecentArtifactsHere();
  if (!trigger || !place) return null;
  return <ArtifactRecentRowsList place={place} items={items} current={artifactLinkId(current)} onPicked={onPicked} />;
}

/** The rows themselves, for a given place and list (the visual case draws them without the viewer around them). */
export function ArtifactRecentRowsList({ place, items, current, onPicked }: { place: ArtifactConversationPlace; items: readonly RecentArtifact[]; current: string; onPicked: () => void }) {
  const { formatMessage, locale } = useIntl();
  const pick = useRecentPick(place, current);
  const showAll = place.onShowAll;
  // One handler for every row: the Artifact is on the row (`data-artifact-recent`), so no row gets a closure of its own.
  const pickRow = useCallback((event: MouseEvent<HTMLButtonElement>) => {
    onPicked();
    pick(event.currentTarget.dataset.artifactRecent);
  }, [onPicked, pick]);
  const openAll = useCallback(() => {
    onPicked();
    showAll?.();
  }, [onPicked, showAll]);
  return (
    // -mx: a row's hover and focus reach past its text, which stays in line with the panel's inset.
    <ul className="-mx-1.5 flex flex-col gap-0.5" data-testid="artifact-details-recent">
      {items.map((item) => {
        const opened = new Date(item.openedAt).toISOString();
        return (
          <li key={item.id} className="text-callout text-foreground">
            <ArtifactPopoverRowButton
              current={item.id === current}
              onClick={pickRow}
              aria-label={formatMessage({ id: "artifacts.viewer.recent.itemLabel" }, { title: item.title, time: formatRelativeTime(opened, locale) ?? "" })}
              data-testid="artifact-recent-row"
              data-artifact-recent={item.id}
            >
              <ArtifactIcon aria-hidden className="size-4 shrink-0" />
              <span className="min-w-0 truncate">{item.title}</span>
              <span className="ms-auto shrink-0 ps-3 font-mono text-mono-meta font-normal whitespace-nowrap text-foreground-hint">
                {formatShortRelativeTime(opened, locale) ?? ""}
              </span>
            </ArtifactPopoverRowButton>
          </li>
        );
      })}
      {showAll ? (
        <li className="text-callout text-foreground">
          <ArtifactPopoverRowButton onClick={openAll} data-testid="artifact-recent-all">
            <Paperclip aria-hidden className="size-4 shrink-0" />
            <span className="min-w-0 truncate">{formatMessage({ id: "artifacts.viewer.recent.all" }, { conversation: place.name })}</span>
          </ArtifactPopoverRowButton>
        </li>
      ) : null}
    </ul>
  );
}
