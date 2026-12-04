import { useCallback, useContext, useRef, useState } from "react";
import type { MouseEvent, ReactElement, ReactNode, RefObject } from "react";
import { useIntl } from "react-intl";
import { ArrowUpRight, CircleCheck, Link, PanelRightOpen, Undo2 } from "lucide-react";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "@botiverse/raft-ui";
import { FollowArtifactIcon, OpenInNewWindowIcon, UnfollowArtifactIcon } from "@botiverse/ricons";
import type { ArtifactCard } from "@botiverse/raft-shared";

import { closeToast, showToast } from "../../components/toastBridge";
import { artifactUrl } from "./artifactLinks";
import { artifactMenuFromKeyboard, artifactMenuKey } from "./artifactMenuKeys";
import { rememberArtifactCard } from "./artifactOpenIntent";
import { ArtifactHomeFollowContext, useOwnFollow } from "./artifactOwnFollows";
import type { ArtifactHomeFollow } from "./artifactOwnFollows";
import { readsInOwnServer } from "./artifactOwnServer";
import { ArtifactHomeSettleContext } from "./artifactSettled";
import type { ArtifactHomeSettle } from "./artifactSettled";
import { setArtifactFollowingHere } from "./artifactSource";
import { artifactOpenLabelId, isStandaloneMobileWebApp, openArtifactWindow, opensArtifactWindows } from "./artifactWindow";
import { useCopyArtifactLink } from "./artifactCopyLink";
import { isNewWindowClick, openArtifactInWindow, useArtifactMiniWindows } from "./artifactWindowOpening";

/**
 * After the reader's own settle or unsettle from the menu, while focus went nowhere (the menu gave it back to the row,
 * and the row left: into the folded Other, or remounted in the other group): to the same row where it is now, else to
 * the row that took its place (the next one), else to Other's head. Focus somewhere else is the reader's: left there.
 */
function keepFocus(root: HTMLElement | null, id: string, index: number) {
  if (!root?.isConnected) return;
  const active = document.activeElement;
  if (active && active !== document.body && active.isConnected) return;
  const same = root.querySelector<HTMLElement>(`[data-artifact-id="${CSS.escape(id)}"] [data-artifact-open]`);
  const openers = [...root.querySelectorAll<HTMLElement>("[data-artifact-open]")];
  const next = index >= 0 && index < openers.length ? openers[index] : null;
  (same ?? next ?? root.querySelector<HTMLElement>("[data-testid='artifacts-group-other']"))?.focus();
}

/**
 * A home page tile or row as the trigger of its menu (#334, #386; raft-ui ContextMenu: right-click, a long press on a
 * touch screen, Shift+F10 or the ContextMenu key while its title has focus): Open (in a window when Artifact mini
 * windows are enabled, or Open + Open in new page when off), Copy link, Follow or Unfollow, then Settle or Unsettle
 * when the server has settled enabled (`ArtifactHomeSettleContext`). Always enabled regardless of the settled flag.
 */
export function ArtifactHomeMenu({ card, onOpen, render, children }: {
  card: ArtifactCard;
  /** Open it over the page, as its title does; `from` is the title, where focus goes back. */
  onOpen: (from: HTMLElement) => void;
  /** The tile or row element, without children. */
  render: ReactElement;
  children: ReactNode;
}) {
  const home = useContext(ArtifactHomeSettleContext);
  const follow = useContext(ArtifactHomeFollowContext);
  const trigger = useRef<HTMLDivElement | null>(null);
  const open = useCallback(() => {
    const root = trigger.current;
    const from = root?.querySelector<HTMLElement>("[data-artifact-open]") ?? root;
    if (from) onOpen(from);
  }, [onOpen]);
  return (
    <ContextMenu>
      <ContextMenuTrigger
        ref={trigger}
        render={render}
        className="select-text pointer-coarse:select-none"
        onKeyDown={artifactMenuKey}
        onContextMenuCapture={artifactMenuFromKeyboard}
      >
        {children}
      </ContextMenuTrigger>
      <ArtifactMenuContent card={card} place="home" onOpen={open} home={home} follow={follow} trigger={trigger} />
    </ContextMenu>
  );
}

/**
 * Where an Artifact's menu is: the home page's tiles and rows (ArtifactHomeMenu), or a message's card (ArtifactCardMenu).
 * A card opens the version it shows (pinned or the latest), as its title and ↗ do; a home row the latest.
 */
export type ArtifactMenuPlace = "home" | "message";

function useStandaloneFollow(card: ArtifactCard, homeFollow: ArtifactHomeFollow | null) {
  const { formatMessage } = useIntl();
  const ownFollow = useOwnFollow(homeFollow ? null : card.id);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const undoToastRef = useRef<string | null>(null);

  const following = homeFollow ? card.following : (ownFollow ?? card.following);

  const applyStandaloneFollow = useCallback(async (nextFollowing: boolean): Promise<boolean | null> => {
    if (busyRef.current) return null;
    if (nextFollowing) {
      closeToast(undoToastRef.current);
      undoToastRef.current = null;
    }
    busyRef.current = true;
    setBusy(true);
    try {
      const answer = await setArtifactFollowingHere(card.id, nextFollowing);
      return answer.following;
    } catch {
      showToast({ title: formatMessage({ id: "artifacts.follow.failed" }), type: "error" });
      return null;
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }, [card.id, formatMessage]);

  const changeFollow = useCallback(async (nextFollowing: boolean) => {
    if (homeFollow) {
      await homeFollow.setFollowing(card, nextFollowing);
      return;
    }
    const answered = await applyStandaloneFollow(nextFollowing);
    if (answered === false) {
      closeToast(undoToastRef.current);
      undoToastRef.current = showToast({
        title: formatMessage({ id: "artifacts.follow.unfollowed" }),
        actionProps: {
          children: formatMessage({ id: "artifacts.follow.undo" }),
          onClick: () => { void applyStandaloneFollow(true); },
        },
      });
    }
  }, [homeFollow, card, applyStandaloneFollow, formatMessage]);

  const pending = homeFollow ? homeFollow.pending.has(card.id) : busy;
  return { following, pending, changeFollow };
}

/**
 * The menu's items, the same on every surface that has it (#386):
 * - Opening: Open (+ Open in new page/window where shown)
 * - Copy link, then Follow or Unfollow (Copy link precedes Follow so non-mutating comes before mutating, matching ⋯)
 * - Settle or Unsettle where `home` gives it (settled flag on).
 */
export function ArtifactMenuContent({ card, place, onOpen, home, follow = null, trigger }: {
  card: ArtifactCard;
  place: ArtifactMenuPlace;
  onOpen: () => void;
  home: ArtifactHomeSettle | null;
  follow?: ArtifactHomeFollow | null;
  /** The tile, row or card: focus goes back to its title (`[data-artifact-open]`) when a window it opened closes. */
  trigger: RefObject<HTMLDivElement | null>;
}) {
  const { formatMessage } = useIntl();
  const miniWindows = useArtifactMiniWindows();
  const opensInWindow = miniWindows || opensArtifactWindows();
  const hideOpenElsewhere = !miniWindows && isStandaloneMobileWebApp();
  const version = place === "message" && card.pinned ? card.version : null;
  const openInNewPage = useCallback((event: MouseEvent<HTMLElement>) => {
    const from = trigger.current?.querySelector<HTMLElement>("[data-artifact-open]") ?? trigger.current;
    if (place === "message") rememberArtifactCard(card);
    if (openArtifactInWindow({ id: card.id, version }, { enabled: miniWindows, source: place === "message" ? "message_card" : "all", additional: isNewWindowClick(event), from, title: card.title })) return;
    openArtifactWindow(artifactUrl(card.id, version), card.id);
  }, [card, place, version, miniWindows, trigger]);
  const copyLink = useCopyArtifactLink(card, "viewer");
  const { following, pending: followPending, changeFollow } = useStandaloneFollow(card, follow);
  const showFollow = following !== undefined && (!card.home || readsInOwnServer(card));
  const toggleFollow = useCallback(() => {
    if (following === undefined) return;
    void changeFollow(!following);
  }, [changeFollow, following]);
  const settled = card.settled != null;
  const toggle = useCallback(() => {
    if (!home) return;
    const row = trigger.current;
    const root = row?.closest<HTMLElement>("[data-testid='artifacts-all-list']") ?? null;
    const index = root && row ? [...root.querySelectorAll<HTMLElement>("[data-artifact-open]")].findIndex((opener) => row.contains(opener)) : -1;
    void home.setSettled(card, !settled).then(() => requestAnimationFrame(() => keepFocus(root, card.id, index)));
  }, [home, card, settled, trigger]);
  const testId = place === "home" ? "artifacts-home-menu" : "artifact-card-menu";
  return (
    <ContextMenuContent aria-label={card.title} className="min-w-48" data-testid={testId}>
      <ContextMenuItem onClick={onOpen} data-testid={`${testId}-open`}>
        <PanelRightOpen />
        {formatMessage({ id: "artifacts.homeMenu.open" })}
      </ContextMenuItem>
      {hideOpenElsewhere ? null : (
        <ContextMenuItem onClick={openInNewPage} data-testid={`${testId}-open-in-new-page`}>
          {opensInWindow ? <OpenInNewWindowIcon /> : <ArrowUpRight />}
          {formatMessage({ id: miniWindows ? "artifacts.card.openInNewWindow" : artifactOpenLabelId("artifacts.card.openInNewPage") })}
        </ContextMenuItem>
      )}
      <ContextMenuSeparator />
      <ContextMenuItem onClick={copyLink} data-testid={`${testId}-copy-link`}>
        <Link />
        {formatMessage({ id: "artifacts.menu.copyLink" })}
      </ContextMenuItem>
      {showFollow ? (
        <ContextMenuItem
          onClick={toggleFollow}
          disabled={followPending}
          data-testid={`${testId}-follow`}
          data-follow={following ? "unfollow" : "follow"}
        >
          {following ? <UnfollowArtifactIcon /> : <FollowArtifactIcon />}
          {formatMessage({ id: following ? "artifacts.menu.unfollow" : "artifacts.menu.follow" })}
        </ContextMenuItem>
      ) : null}
      {home ? (
        <>
          <ContextMenuSeparator />
          <ContextMenuItem onClick={toggle} disabled={home.pending.has(card.id)} data-testid={`${testId}-settle`} data-settle={settled ? "unsettle" : "settle"}>
            {settled ? <Undo2 /> : <CircleCheck />}
            {formatMessage({ id: settled ? "artifacts.settled.unsettle" : "artifacts.settled.settle" })}
          </ContextMenuItem>
        </>
      ) : null}
    </ContextMenuContent>
  );
}
