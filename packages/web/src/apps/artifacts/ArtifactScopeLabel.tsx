import { useCallback, useId, useState } from "react";
import { useIntl } from "react-intl";
import type { IntlShape } from "react-intl";
import {
  Badge,
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@botiverse/raft-ui";
import { PopoverBody } from "@botiverse/raft-ui/wip";
import type { ArtifactHome, ArtifactViewerData, ChannelId } from "@botiverse/raft-shared";

import Tooltip from "../../components/ui/Tooltip";
import { useShortcutLayer } from "../../features/shortcuts";
import { useOverflowTitle } from "../../hooks/useOverflowTitle";
import { artifactHomeIcon, artifactScopeText } from "./artifactHomePresentation";
import { artifactHomeWords, conversationLabel, conversationName, useLoungeNamedHome } from "./artifactHomeWords";
import { useArtifactServerName } from "./artifactServerName";
import type { ArtifactServerName } from "./artifactServerName";
import { useCloseOnExternalLeave } from "./useCloseOnExternalLeave";

const homeIcon = artifactHomeIcon;

/**
 * The people in a DM besides the reader, named: "You and Judith"; a group
 * names up to three, then "You and 4 others".
 */
export function dmAudience(formatMessage: IntlShape["formatMessage"], others: readonly string[]): string {
  const [first = "", second = "", third = ""] = others;
  return formatMessage({ id: "artifacts.scope.whoDm" }, { count: others.length, first, second, third });
}

/**
 * Who can see an Artifact at a home, in words, wherever its scope is named
 * (the chip's popover, the Share panel's `Who can open` Select): "You and Judith"
 * for a DM, "Members of #growth" for a channel ("Members of acme-partners" for a
 * joint one, by its bare name: conversationLabel), "Everyone in Northwind Labs"
 * (the server by its name, `server`), "Anyone with the link".
 */
export function artifactAudience(formatMessage: IntlShape["formatMessage"], home: ArtifactHome, server: ArtifactServerName): string {
  if (home.kind === "server") return formatMessage({ id: "artifacts.scope.whoServer" }, server);
  if (home.kind === "public") return formatMessage({ id: "artifacts.scope.whoPublic" });
  // A DM's home carries the one peer, by the name the reader's sidebar shows (dm identities are 1:1 today).
  // TODO(Remy): a self-DM's "peer" is the reader, so it reads "You and <own name>"; the home
  // would have to say it is a self-DM (a shared-contract field) for "Only you".
  if (home.conversation.type === "dm") return dmAudience(formatMessage, [conversationName(home.conversation)]);
  // A joint the reader's server has no copy of comes with no name (homeConversationLabel).
  if (home.conversation.type === "joint" && home.conversation.name === "") return formatMessage({ id: "artifacts.scope.whoSharedChannel" });
  const id = home.conversation.type === "joint" ? "artifacts.scope.whoJoint" : "artifacts.scope.whoConversation";
  return formatMessage({ id }, { name: conversationLabel(home.conversation) });
}

type HomeKind = ArtifactHome["kind"];
const HOME_ORDER: HomeKind[] = ["conversation", "server", "public"];

/** What this viewer may move the Artifact to, and how (F13, D15, #375). */
export interface ArtifactVisibility {
  home: ArtifactHome;
  /** The homes offered, narrowest first; the current one among them. */
  options: HomeKind[];
  /** The one conversation a narrowing may go back to (#75, `originalHome`), when `conversation` is offered from a larger home. */
  originalConversationId: ChannelId | null;
  change: (to: HomeKind) => void;
}

/** What choosing another home does: move it there, or (a smaller home / public) ask first. */
export interface ArtifactVisibilityActions {
  /** A larger home: the whole server at once (D15); anyone with the link after its confirmation. */
  onWiden: (to: "server" | "public") => void;
  /** Public back to the whole server through unpublish, for viewer data that has no `narrowHome`: after its confirmation. */
  onUnpublish: () => void;
  /** A smaller home (`capabilities.narrowHome`): the preview and its confirmation first; a conversation is the original one. */
  onNarrow: (to: "server" | "conversation") => void;
}

/**
 * The visibility choices for Share's `Who can open` Select (#proj-workspace:#375),
 * all from the server's capabilities. Null: this viewer may not change it (Share
 * shows the read-only audience and reason instead).
 *
 * - A larger home while `changeHome` (conversation → server → public).
 * - A smaller one while `narrowHome` (the home is the server or public):
 *   public → the whole server, and the server or public → its original
 *   conversation (`originalHome`, #75: the only one; none without it),
 *   each previewed and confirmed (onNarrow).
 * - Without `narrowHome`, public goes back to the whole server through its
 *   own route (unpublish) while the server says this viewer may.
 */
export function artifactVisibility(data: ArtifactViewerData, actions: ArtifactVisibilityActions): ArtifactVisibility | null {
  const { home } = data.card;
  const { changeHome, narrowHome } = data.capabilities;
  const unpublishable = home.kind === "public" && data.capabilities.unpublish;
  const at = HOME_ORDER.indexOf(home.kind);
  const originalConversationId = narrowHome ? data.originalHome?.conversationId ?? null : null;
  const options = HOME_ORDER.filter((kind, index) => index === at
    || (index > at && changeHome)
    || (index < at && (kind === "conversation" ? originalConversationId !== null : narrowHome || unpublishable)));
  // Nowhere else to move it: nothing to choose.
  if (options.length < 2) return null;
  const change = (to: HomeKind) => {
    const index = HOME_ORDER.indexOf(to);
    if (index === at || !options.includes(to)) return;
    if (index > at) actions.onWiden(to === "public" ? "public" : "server");
    else if (narrowHome) actions.onNarrow(to === "conversation" ? "conversation" : "server");
    else actions.onUnpublish();
  };
  return { home, options, originalConversationId, change };
}

const CHIP_CLASS = "relative z-raised max-w-full cursor-pointer [&_svg]:size-3";
// On an Artifact card, where raft-ui gives a button badge its 44px touch
// target (coarse pointer, anchor-scope), the chip stays static so that target
// isn't clipped: it comes after the card's stretched link, so its own anchored
// ::after paints above the link and takes the tap. Elsewhere (the details popover)
// it keeps its own box, so it can't cover its neighbours.
const HEADER_CHIP_CLASS = `${CHIP_CLASS} shrink`;
// A chip that opens nothing (#250: any home but a DM's, read only) is a plain label: no pointer, and on a card no
// layer of its own, so the card's stretched link covers it.
const STATIC_CHIP_CLASS = "max-w-full [&_svg]:size-3";
const CARD_CHIP_CLASS = `${CHIP_CLASS} supports-[anchor-scope:all]:pointer-coarse:static supports-[anchor-scope:all]:pointer-coarse:z-auto`;
// Another server's chip says a fixed, short label, never cut (Raft DS writing.md: a label wraps or the layout makes
// room): it doesn't shrink and isn't held to the line's width (raft-ui Badge clips at max-w-full), so its neighbours
// give way instead.
const OUTSIDER_CHIP_CLASS = "max-w-none shrink-0";

/**
 * Read-only scope chip showing where an Artifact lives (D15: one home, F31 option A;
 * changing who can open lives in Share's `Who can open` Select, #proj-workspace:#375):
 * the conversation, everyone in the server (by its name), or anyone with the link.
 * For a DM (or an icon-only tile chip), hover on desktop and tap on touch name who
 * that is ("You and Judith"); any other chip says it itself, so it opens nothing (#250).
 *
 * Another server's public Artifact, read here as an outsider (`fromAnotherServer`,
 * #proj-workspace:#128): "From another server" with the globe, and on hover or focus
 * a tooltip of two lines: who can see it ("Anyone with the link"), then "User-generated,
 * not verified by Raft".
 */
const scopeText = artifactScopeText;

export default function ArtifactScopeLabel({ home: rawHome, fromAnotherServer = false, onCard = false, iconOnly = false, className }: {
  home: ArtifactHome;
  /**
   * The icon alone, at the end of a home page tile's author line (design D7; #proj-workspace:#177: the tile no
   * longer says where it lives in words). Its name is the place in words ("Direct message with cindyz",
   * artifactHomeWords: the hidden icon can't say the kind of conversation), the popover says who can see it;
   * another server's public one has both lines in its tooltip.
   */
  iconOnly?: boolean;
  /** The card's `fromAnotherServer`: another server's public Artifact, read as an outsider. */
  fromAnotherServer?: boolean;
  /** On an Artifact card, under its stretched link (see CARD_CHIP_CLASS). */
  onCard?: boolean;
  /** Added to the chip's own classes: where it sits shapes its touch target (a home page tile's, ArtifactTile). */
  className?: string;
}) {
  const { formatMessage } = useIntl();
  // A Lounge by its agent's name, never its reserved slug.
  const home = useLoungeNamedHome(rawHome);
  const server = useArtifactServerName();
  const whoId = useId();
  const chipBase = onCard ? CARD_CHIP_CLASS : HEADER_CHIP_CLASS;
  const chipClass = className ? `${chipBase} ${className}` : chipBase;
  // A long server name is cut off in the chip: its whole text as the title, while it is (a DM's
  // popover says who in full on hover already, so every other chip takes it).
  const overflowTitle = useOverflowTitle<HTMLSpanElement>();
  // Who can see it (the popover below): no backdrop, so a press in the Artifact's page beside it closes it too.
  const [whoOpen, setWhoOpen] = useState(false);
  const closeWho = useCallback(() => setWhoOpen(false), []);
  useCloseOnExternalLeave(whoOpen, closeWho);
  // Esc typed in Raft's document closes it, and only it (#proj-workspace:#385). A hover opens it with the focus left
  // where it was (a head button, a card), so Base UI hears that Esc only at the document, after the viewer's own Esc
  // (the surface's onKeyDown: the card on top, else the viewer) has acted on it too. One layer on the shortcut
  // registry, in the capture phase, takes it first and leaves the focus where it is; the next Esc is the card's, then
  // the viewer's. Esc in the page closes it through the line above (the bus asks what opened last first).
  // The Esc stops there (stopPropagation): in the viewer the chip is inside the details (ArtifactDetailsTitle), whose
  // Base UI Popover closes on an Esc at its trigger or popup without asking defaultPrevented, only whether a popover
  // inside it is open; React has rendered this one closed by then, so the same Esc would close the details too.
  useShortcutLayer("menu", whoOpen, { phase: "capture", stopPropagation: true, onEscape: () => { closeWho(); } });
  if (fromAnotherServer && home.kind === "public") {
    const name = formatMessage({ id: "artifacts.scope.publicFromAnotherServer" });
    const who = formatMessage({ id: "artifacts.scope.whoPublic" });
    const unverified = formatMessage({ id: "artifacts.public.unverified" });
    // The tooltip says who can see it, then why to be careful (DS Tooltip: a second line in on-hud-muted, 4px under).
    const tip = <><span className="block">{who}</span><span className="mt-1 block text-foreground-on-hud-muted">{unverified}</span></>;
    return (
      <Tooltip content={tip}>
        <Badge
          appearance="outline"
          variant="muted"
          render={<button type="button" />}
          className={`${chipClass} ${OUTSIDER_CHIP_CLASS}`}
          data-testid="artifact-scope-label"
          data-from-another-server=""
        >
          {homeIcon(home)}
          <span className={iconOnly ? "sr-only" : undefined}>{name}</span>
        </Badge>
      </Tooltip>
    );
  }
  const text = iconOnly ? artifactHomeWords(formatMessage, home, server) : scopeText(formatMessage, home, server);
  // The popover says what the chip doesn't: a DM's people, or where an icon-only chip lives.
  const opens = iconOnly || (home.kind === "conversation" && home.conversation.type === "dm");
  const chip = (
    <>
      {homeIcon(home)}
      <span ref={!opens ? overflowTitle : undefined} className={iconOnly ? "sr-only" : "truncate"}>{text}</span>
    </>
  );
  if (!opens) {
    // Nothing to open: a plain label (no button, no pointer), which a card's stretched link covers.
    return (
      <Badge appearance="outline" variant="muted" className={`${STATIC_CHIP_CLASS} ${onCard ? "" : "shrink"} ${className ?? ""}`} data-testid="artifact-scope-label">
        {chip}
      </Badge>
    );
  }
  return (
    <Popover open={whoOpen} onOpenChange={setWhoOpen}>
      <PopoverTrigger
        openOnHover
        render={<Badge appearance="outline" variant="muted" render={<button type="button" />} className={chipClass} />}
        aria-label={formatMessage({ id: "artifacts.scope.label" }, { scope: text })}
        data-testid="artifact-scope-label"
      >
        {chip}
      </PopoverTrigger>
      {/* DS Popover: 300px wide, its text 16px in (PopoverBody). Who can see it is a value, not helper text:
          a line in ink, not PopoverDescription, still the popover's description for assistive tech. */}
      <PopoverContent className="w-[300px] max-w-[calc(100vw-2rem)]" aria-describedby={whoId} data-testid="artifact-scope-who">
        <PopoverBody>
          <p id={whoId} className="m-0 flex items-center gap-2 font-sans text-callout text-foreground [&_svg]:size-3.5 [&_svg]:shrink-0">
            {homeIcon(home)}
            {artifactAudience(formatMessage, home, server)}
          </p>
        </PopoverBody>
      </PopoverContent>
    </Popover>
  );
}
