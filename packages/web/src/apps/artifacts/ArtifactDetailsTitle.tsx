import { Fragment, useCallback, useState } from "react";
import type { ReactNode } from "react";
import { useIntl } from "react-intl";
import { ChevronRight, Link2 } from "lucide-react";
import { ListRow, Popover, PopoverContent, PopoverTrigger, Separator } from "@botiverse/raft-ui";
import { PanelTitleTrigger, PopoverBody } from "@botiverse/raft-ui/wip";
import { artifactLinkId } from "@botiverse/raft-shared";
import type { ArtifactHome } from "@botiverse/raft-shared";

import { ArtifactVersionBadge } from "./ArtifactMessageCard";
import { ArtifactPresenceRows } from "./ArtifactPresence";
import { othersHereNow, presenceModel, presenceViewer, someoneElse } from "./artifactPresenceModel";
import { useRecentArtifactsHere } from "./artifactRecentConversation";
import { RecentArtifactRecord } from "./ArtifactRecentRecord";
import { ArtifactRecentRows } from "./ArtifactRecentTitle";
import ArtifactScopeLabel from "./ArtifactScopeLabel";
import { ArtifactShownFilePath } from "./ArtifactShownFilePath";
import { useArtifactSurface } from "./ArtifactSurface";
import { ArtifactVersionLine } from "./ArtifactVersionHistory";
import { settledShown } from "./artifactSettled";
import { ArtifactStatusSection } from "./ArtifactSettledParts";
import { useArtifactBacklinksHere } from "./useArtifactBacklinks";
import { useCloseOnExternalLeave } from "./useCloseOnExternalLeave";

/**
 * A desktop head's title (the side card, expanded, Activity's viewer, the Artifact's own page): the head is one line at
 * the row's shared height, the title and the version tag beside the buttons, nothing under it. What the line under
 * the title used to say is one press away instead: the title is raft-ui's PanelTitleTrigger (the title and a small
 * chevron, as the recent Artifacts' title was) opening the details, in the order a reader asks it:
 *
 * 0. Status (#334), where its server has Settled on: Settled, who settled it when, or Working (again since vN after a
 *    new version), and the same Settle / Unsettle as ⋯ for whoever may comment (ArtifactStatusSection).
 * 1. Who can see it: the read-only scope chip (ArtifactDetailsScope / ArtifactScopeLabel; changing who can open lives
 *    in the header's Share menu, #proj-workspace:#375).
 * 2. Version: the one shown, Latest, and Version history › (ArtifactVersionLine).
 * 3. Who's seen it (ArtifactPresenceRows): here now first, then who has read it; none while the reader is alone.
 * 4. The Artifacts opened lately in this conversation (ArtifactRecentRows), from two on, beside a conversation.
 *
 * The original message lives in "Linked from" (marked "Original message", #proj-workspace:#426) instead of repeating
 * here beside the header's "Linked from N" chip.
 *
 * While someone else is here now, a small dot on the chevron says so, taking no width; the details say who, and the
 * trigger's name says how many. The viewer data has loaded, so this Artifact joins the conversation's recent list
 * (RecentArtifactRecord). Used on both desktop and phone one-line headers (#375).
 */
export function ArtifactDetailsTitle({ testId, pageHeading = false }: {
  /** The title's test id (`artifact-viewer-title`, `artifact-page-title`). */
  testId: string;
  /** The title is the page's h1 (the Artifact's own page). */
  pageHeading?: boolean;
}) {
  const { data } = useArtifactSurface();
  const { title } = data.card;
  return (
    <>
      <ArtifactDetailsTrigger name={title} pageHeading={pageHeading}>
        <span data-testid={testId}>{title}</span>
      </ArtifactDetailsTrigger>
      <ArtifactShownFilePath data={data} />
    </>
  );
}

/**
 * An object window's tool row (ArtifactViewer `inWindow`): the title is the window's frame bar's, which only names it,
 * so the version tag leading the row opens the same details (raft-design #1345): the tag and the title's chevron
 * ("v3 ▾"), its presence dot. The versions themselves are the details' Version history › and ⋯'s.
 */
export function ArtifactDetailsVersion() {
  const { formatMessage } = useIntl();
  const { version } = useArtifactSurface().data.card;
  return (
    <ArtifactDetailsTrigger name={formatMessage({ id: "artifacts.card.version" }, { version })}>
      <ArtifactVersionBadge version={version} />
    </ArtifactDetailsTrigger>
  );
}

/**
 * raft-ui's PanelTitleTrigger (what it shows, then the chevron) opening the details; `name`: the words it shows, which
 * its accessible name starts with (WCAG 2.5.3).
 */
function ArtifactDetailsTrigger({ name, pageHeading = false, children }: {
  name: string;
  pageHeading?: boolean;
  children: ReactNode;
}) {
  const intl = useIntl();
  const { data, actions, presence } = useArtifactSurface();
  const { card } = data;
  const { place } = useRecentArtifactsHere();
  const [open, setOpen] = useState(false);
  const close = useCallback(() => setOpen(false), []);
  // Close details if clicking Settle opened the open-comments confirmation dialog (#516).
  if (open && actions.settle?.confirm) setOpen(false);
  // No backdrop: a press in the Artifact's page beside it closes it too.
  useCloseOnExternalLeave(open, close);
  const model = presence ? presenceModel(presence, presenceViewer(data)) : null;
  const others = model ? othersHereNow(model) : 0;
  const separator = intl.formatMessage({ id: "artifacts.presence.summarySeparator" });
  const detailsLabel = intl.formatMessage({ id: "artifacts.details.title" });
  // Its name starts with what it shows (WCAG 2.5.3), then what it opens, then how many are here (the dot).
  const label = [
    name,
    detailsLabel,
    ...(model && others > 0 ? [intl.formatMessage({ id: "artifacts.presence.metaCount" }, { count: model.here.length, n: (chunks) => chunks.join("") })] : []),
  ].join(separator);
  const trigger = (
    <span className="relative inline-flex min-w-0 shrink">
      {/* max-w-none: the trigger pulls its start back by its inset (-ms), so this span, sized to the trigger's
          margin box, is that much narrower than the trigger; raft-ui's max-w-full would then cut the title's
          last letters while the row still has room. It still shrinks (min-w-0) when the row is full. */}
      <PopoverTrigger render={<PanelTitleTrigger className="max-w-none" />} aria-label={label} data-testid="artifact-details-trigger">
        {children}
      </PopoverTrigger>
      {/* On the chevron's top end, ringed in the head's ground so it reads apart from the chevron: no width of its own. */}
      {others > 0 ? (
        <span aria-hidden className="pointer-events-none absolute end-0.5 top-1 size-2 rounded-full bg-success ring-2 ring-layer-canvas" data-testid="artifact-details-presence-dot" />
      ) : null}
    </span>
  );
  return (
    <>
      {/* Loaded: this Artifact joins the conversation's recent list. */}
      {place ? <RecentArtifactRecord id={artifactLinkId(card.id)} title={card.title} version={card.version} /> : null}
      <Popover open={open} onOpenChange={setOpen}>
        {pageHeading ? <h1 className="m-0 flex min-w-0 shrink">{trigger}</h1> : trigger}
        <PopoverContent side="bottom" align="start" sideOffset={6} className="w-[320px] max-w-[calc(100vw-2rem)]" aria-label={detailsLabel} data-testid="artifact-details">
          {/* Its readers list has no end: raft-ui's PopoverBody scrolls inside the popover's available height. Overflowing,
              the body is a tab stop, so it is a named region. */}
          <PopoverBody role="region" aria-label={detailsLabel}>
            <DetailsSections onDone={close} />
          </PopoverBody>
        </PopoverContent>
      </Popover>
    </>
  );
}

/**
 * The details' read-only "Who can see it" section (#proj-workspace:#371, #375): renders the scope chip alone (whose DM
 * popover holds any extra wording) without repeating conversation audience text beside it.
 */
export function ArtifactDetailsScope({ home, fromAnotherServer = false }: {
  home: ArtifactHome;
  fromAnotherServer?: boolean;
}) {
  return (
    <div className="flex min-w-0 items-center" data-testid="artifact-details-scope-body">
      <ArtifactScopeLabel home={home} fromAnotherServer={fromAnotherServer} />
    </div>
  );
}

function DetailsSections({ onDone }: { onDone: () => void }) {
  const { formatMessage } = useIntl();
  const { data, actions, presence, pickVersion, talkBar } = useArtifactSurface();
  const backlinks = useArtifactBacklinksHere();
  const openBacklinks = useCallback(() => {
    onDone();
    backlinks?.reveal();
  }, [onDone, backlinks]);
  const { card } = data;
  const { place, trigger: recent } = useRecentArtifactsHere();
  const model = presence ? presenceModel(presence, presenceViewer(data)) : null;
  const sections: { key: string; title?: string; body: ReactNode }[] = [
    ...(settledShown(card) ? [{
      key: "status",
      title: formatMessage({ id: "artifacts.settled.status" }),
      body: <ArtifactStatusSection card={card} settle={actions.settle} onOpened={onDone} />,
    }] : []),
    {
      key: "scope",
      title: formatMessage({ id: "artifacts.scope.whoTitle" }),
      body: <ArtifactDetailsScope home={card.home} fromAnotherServer={card.fromAnotherServer} />,
    },
    ...(talkBar && backlinks ? [{
      key: "backlinks",
      body: (
        <ListRow
          variant="entry"
          cell
          onClick={openBacklinks}
          className="h-9 gap-2 px-1 py-0 text-callout text-foreground [&_svg]:size-4 [&_svg]:shrink-0"
          data-testid="artifact-details-backlinks"
        >
          <Link2 aria-hidden className="text-foreground-muted" />
          <span className="min-w-0 flex-1 truncate">{formatMessage({ id: "artifacts.backlinks.title" }, { count: backlinks.countText })}</span>
          <ChevronRight aria-hidden className="text-foreground-hint" />
        </ListRow>
      ),
    }] : []),
    { key: "version", title: formatMessage({ id: "artifacts.details.version" }), body: <ArtifactVersionLine data={data} onPick={pickVersion} onOpenedActor={onDone} /> },
    ...(model && someoneElse(model) ? [{
      key: "presence",
      title: formatMessage({ id: "artifacts.presence.listLabel" }),
      body: <ArtifactPresenceRows rows={model.rows} onOpened={onDone} />,
    }] : []),
    ...(recent && place ? [{
      key: "recent",
      title: place.name
        ? formatMessage({ id: "artifacts.viewer.recent.menuLabel" }, { conversation: place.name })
        : formatMessage({ id: "artifacts.viewer.recent.menuLabelPlain" }),
      body: <ArtifactRecentRows current={card.id} onPicked={onDone} />,
    }] : []),
  ];
  return (
    <div className="flex flex-col gap-2.5 text-callout text-foreground">
      {sections.map((section, index) => (
        <Fragment key={section.key}>
          {index > 0 ? <Separator /> : null}
          {section.title ? (
            <section aria-label={section.title} className="flex flex-col gap-1.5" data-testid={`artifact-details-${section.key}`}>
              <div aria-hidden className="text-caption font-semibold text-foreground-hint">{section.title}</div>
              {section.body}
            </section>
          ) : (
            <div>{section.body}</div>
          )}
        </Fragment>
      ))}
    </div>
  );
}
