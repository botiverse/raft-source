import { useCallback, useId, useMemo, useState } from "react";
import type { ChangeEvent, MouseEvent, ReactNode, Ref } from "react";
import { useIntl } from "react-intl";
import { Search, TriangleAlert } from "lucide-react";
import {
  Banner,
  BannerAction,
  Button,
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
  ScrollArea,
  BannerTitle,
} from "@botiverse/raft-ui";
import { ArtifactIcon } from "@botiverse/ricons";
import { WEB_SEARCH_QUERY_MAX_CHARS } from "@botiverse/raft-shared";
import type { ArtifactCard, ArtifactDashboardAuthor, ArtifactShownActor } from "@botiverse/raft-shared";

import EmptyState from "../../components/ui/EmptyState";
import { ArtifactAuthorFilter } from "./ArtifactAuthorFilter";
import { ArtifactConversationFilter } from "./ArtifactConversationFilter";
import { DEFAULT_DASHBOARD_FILTERS } from "./artifactDashboardFilters";
import { allItems } from "./artifactDashboardItems";
import type { ArtifactDashboardItem } from "./artifactDashboardItems";
import { LIST_GRID_CLASS, TILE_GRID_CLASS } from "./artifactDashboardParts";
import type { AllArtifacts, ArtifactPlace, DashboardLayout, OpenRow } from "./artifactDashboardParts";
import type { ArtifactHomeSort } from "./artifactDashboardPrefs";
import { ArtifactListRow } from "./ArtifactDashboardRows";
import { ArtifactDashboardSkeleton } from "./ArtifactDashboardSkeleton";
import { DashboardToolbar, RelevantToggle, SortPicker, StatusPicker } from "./ArtifactDashboardToolbar";
import { DASHBOARD_SEARCH_CLASS } from "./artifactDashboardToolbarLayout";
import { isArtifactDimmed } from "./artifactHomeDateGroups";
import type { ArtifactHomeStatusFilter } from "./artifactHomeDateGroups";
import { ArtifactDateGroupHead, ArtifactForYouHead, ArtifactSettledStrip } from "./ArtifactHomeGroupHeads";
import { ArtifactHomeFollowContext } from "./artifactOwnFollows";
import { ArtifactHomeSettleContext } from "./artifactSettled";
import { ArtifactSettleOpenCommentsDialog } from "./ArtifactSettleOpenCommentsDialog";
import { ArtifactTile } from "./ArtifactTile";
import { useArtifactHomeGroups } from "./useArtifactHomeGroups";

const EMPTY_UNFOLLOWED: ReadonlySet<string> = new Set();

/**
 * The Artifacts home page's list (#362): `DashboardToolbar` under `PanelHeader`
 * (one `TasksPanelToolbar` row on desktop, 2-row `FilterStrip` on phone),
 * settled filter + inline quiet strip, collapsible "For you" section, adaptive
 * date groups (week-with-day-split in grid, day in list), and flat mode while
 * searching.
 */
export function DashboardList({
  all,
  serverId,
  place,
  onPlace,
  author,
  authorActor = null,
  onAuthor,
  status,
  onStatus,
  search,
  onSearch,
  query,
  relevant,
  onRelevant,
  onResetFilters,
  sort,
  onSort,
  listRef,
  onOpen,
  onOpenComments,
  currentId = null,
  layout,
  phone,
  view,
  readerId,
}: {
  all: AllArtifacts;
  serverId: string | null;
  place: ArtifactPlace | null;
  onPlace: (place: ArtifactPlace | null) => void;
  author: ArtifactDashboardAuthor | null;
  authorActor?: ArtifactShownActor | null;
  onAuthor: (author: ArtifactDashboardAuthor | null, actor?: ArtifactShownActor | null) => void;
  status: ArtifactHomeStatusFilter;
  onStatus: (status: ArtifactHomeStatusFilter) => void;
  /** What the field holds now. */
  search: string;
  onSearch: (search: string) => void;
  /** The settled search the rows are read for. */
  query: string;
  relevant: boolean;
  onRelevant: (relevant: boolean) => void;
  /** Atomic reset across every persisted filter field (including search and status). */
  onResetFilters?: () => void;
  /** The sort the reader chose (kept on the device; the server sorts): 和我有关 leaves it as it is. */
  sort: ArtifactHomeSort;
  onSort: (sort: ArtifactHomeSort) => void;
  listRef: Ref<HTMLDivElement>;
  onOpen: OpenRow;
  /** Open an Artifact directly onto its comments pane (from the open-comments settle prompt, #516). */
  onOpenComments?: (card: ArtifactCard) => void;
  /** Currently open Artifact id in the viewer (`#394` selected state). */
  currentId?: string | null;
  layout: DashboardLayout;
  phone: boolean;
  view: ReactNode;
  readerId: string | null;
}) {
  const { formatMessage } = useIntl();
  const { state, read, loadMore } = all;
  const { page, pageByOpened } = state;
  const rows = useMemo(() => page?.rows ?? [], [page]);
  const listed = useMemo(() => allItems(rows, pageByOpened), [rows, pageByOpened]);
  const searching = query.trim() !== "";
  const reloadKey = `${readerId ?? ""}|${serverId ?? ""}|${state.reloadGeneration ?? 0}|${page === null ? "loading" : "ready"}`;
  const { grouped, settledEnabled, settle, settleDialog, follow } = useArtifactHomeGroups({
    items: listed,
    page,
    serverId,
    pageServerId: state.pageServerId,
    reloadKey,
    relevant,
    view: layout,
    status,
    searching,
    byOpened: pageByOpened,
    extended: state.extended,
    read,
  });

  const handleShowSettleComments = useCallback(() => {
    const card = settleDialog.state?.card;
    settleDialog.close();
    if (card) onOpenComments?.(card);
  }, [settleDialog, onOpenComments]);
  const handleConfirmSettle = useCallback((resolveAll: boolean) => {
    void settleDialog.confirm(resolveAll);
  }, [settleDialog]);

  const [forYouOpen, setForYouOpen] = useState(true);
  const forYouId = useId();
  const toggleForYou = useCallback(() => setForYouOpen((open) => !open), []);

  const nextCursor = page?.nextCursor ?? null;
  const refreshing = state.status === "loading" && page !== null;
  const changeSearch = useCallback((event: ChangeEvent<HTMLInputElement>) => onSearch(event.target.value), [onSearch]);
  const clearFilters = useCallback(() => {
    if (onResetFilters) {
      onResetFilters();
      return;
    }
    onSearch("");
    onPlace(null);
    onAuthor(null, null);
    onStatus(DEFAULT_DASHBOARD_FILTERS.status);
    onRelevant(false);
  }, [onResetFilters, onSearch, onPlace, onAuthor, onStatus, onRelevant]);
  const seeAll = useCallback(() => onRelevant(false), [onRelevant]);
  const showAllStatus = useCallback(() => onStatus("all"), [onStatus]);
  const retry = useCallback(() => void read(page !== null), [read, page]);
  const more = useCallback(() => {
    if (nextCursor) loadMore(nextCursor);
  }, [nextCursor, loadMore]);
  const statusActive = settledEnabled && status !== DEFAULT_DASHBOARD_FILTERS.status;
  const filtered = place !== null || author !== null;
  const hasNonSearchFilter = filtered || relevant || statusActive;
  const hasToolbarFilter = hasNonSearchFilter || search.trim() !== "";
  const narrowed = searching || filtered;
  const clearLabel = searching && hasNonSearchFilter
    ? "artifacts.dashboard.all.clearAll"
    : searching ? "artifacts.dashboard.all.clearSearch" : "artifacts.dashboard.clearFilters";
  const clear = useCallback(() => {
    clearFilters();
  }, [clearFilters]);
  const seen = useMemo(() => rows.map((row) => row.card.author), [rows]);

  // In-place dimming + "Unfollowed" badge apply ONLY under "Relevant to me" (#386, Kirby rule 2).
  const shownUnfollowedIds = relevant ? follow.unfollowedIds : EMPTY_UNFOLLOWED;

  const renderItems = useCallback((part: readonly ArtifactDashboardItem[], start: number) => (
    layout === "grid" ? (
      <TileGrid
        items={part}
        start={start}
        readerId={readerId}
        onOpen={onOpen}
        currentId={currentId}
        status={grouped.status}
        settledEnabled={settledEnabled}
        unfollowedIds={shownUnfollowedIds}
      />
    ) : (
      <ListRows
        items={part}
        start={start}
        readerId={readerId}
        onOpen={onOpen}
        currentId={currentId}
        status={grouped.status}
        settledEnabled={settledEnabled}
        byOpened={pageByOpened}
        unfollowedIds={shownUnfollowedIds}
      />
    )
  ), [layout, readerId, onOpen, currentId, grouped.status, settledEnabled, pageByOpened, shownUnfollowedIds]);

  const dateGroupSections = useMemo(() => {
    const sections: Array<{ group: (typeof grouped.dateGroups)[number]; start: number }> = [];
    let offset = forYouOpen ? grouped.forYou.length : 0;
    for (const group of grouped.dateGroups) {
      sections.push({ group, start: offset });
      offset += group.items.length;
    }
    return sections;
  }, [forYouOpen, grouped.forYou.length, grouped.dateGroups]);

  const empty = relevant && !narrowed ? (
    <EmptyState
      className="flex flex-1 flex-col items-center justify-center p-6"
      icon={<ArtifactIcon width={36} height={36} />}
      title={formatMessage({ id: "artifacts.dashboard.emptyRelevantTitle" })}
      titleHeading="h2"
      action={<Button size="md" variant="outline" onClick={seeAll} data-testid="artifacts-all-see-all">{formatMessage({ id: "artifacts.dashboard.seeAll" })}</Button>}
      data-testid="artifacts-all-empty"
    />
  ) : (
    <EmptyState
      className="flex flex-1 flex-col items-center justify-center p-6"
      icon={<ArtifactIcon width={36} height={36} />}
      title={formatMessage({ id: searching ? "artifacts.dashboard.all.noResults" : filtered ? "artifacts.dashboard.emptyFilteredTitle" : "artifacts.dashboard.emptyTitle" })}
      titleHeading="h2"
      action={narrowed ? <Button size="md" variant="outline" onClick={clear}>{formatMessage({ id: clearLabel })}</Button> : undefined}
      data-testid="artifacts-all-empty"
    />
  );

  const settledEmpty = grouped.status === "unsettled" && grouped.hiddenSettledCount > 0 ? (
    <EmptyState
      className="flex flex-1 flex-col items-center justify-center p-6"
      icon={<ArtifactIcon width={36} height={36} />}
      title={formatMessage({ id: "artifacts.dashboard.emptyUnsettledTitle" })}
      titleHeading="h2"
      action={<Button size="md" variant="outline" onClick={showAllStatus} data-testid="artifacts-all-show-settled">{formatMessage({ id: "artifacts.dashboard.showSettled" })}</Button>}
      data-testid="artifacts-all-empty"
    />
  ) : grouped.status === "settled" ? (
    <EmptyState
      className="flex flex-1 flex-col items-center justify-center p-6"
      icon={<ArtifactIcon width={36} height={36} />}
      title={formatMessage({ id: "artifacts.dashboard.emptySettledTitle" })}
      titleHeading="h2"
      action={<Button size="md" variant="outline" onClick={showAllStatus} data-testid="artifacts-all-see-all">{formatMessage({ id: "artifacts.dashboard.seeAll" })}</Button>}
      data-testid="artifacts-all-empty"
    />
  ) : empty;

  return (
    <ArtifactHomeFollowContext.Provider value={follow}>
      <ArtifactHomeSettleContext.Provider value={settledEnabled ? settle : null}>
      <DashboardToolbar
        phone={phone}
        view={view}
        clear={hasToolbarFilter ? clearFilters : null}
        sort={relevant ? null : <SortPicker sort={sort} onChange={onSort} />}
        search={(
          <div role="search" className={DASHBOARD_SEARCH_CLASS}>
            <InputGroup size="md">
              <InputGroupAddon>
                <Search aria-hidden size={14} />
              </InputGroupAddon>
              <InputGroupInput
                type="search"
                value={search}
                onChange={changeSearch}
                maxLength={WEB_SEARCH_QUERY_MAX_CHARS}
                placeholder={formatMessage({ id: phone ? "layout.mobileTabBar.search" : "artifacts.dashboard.all.searchPlaceholder" })}
                aria-label={formatMessage({ id: "artifacts.dashboard.all.searchLabel" })}
                data-testid="artifacts-all-search"
              />
            </InputGroup>
          </div>
        )}
        filters={(
          <>
            <ArtifactConversationFilter value={place} onChange={onPlace} testId="artifacts-all-conversation-filter" />
            <ArtifactAuthorFilter key={`${readerId ?? ""}|${serverId ?? ""}`} value={author} selectedActor={authorActor} onChange={onAuthor} seen={seen} readerId={readerId} testId="artifacts-all-author-filter" />
            {settledEnabled ? <StatusPicker status={status} onChange={onStatus} /> : null}
            <RelevantToggle on={relevant} count={state.counts?.relevant ?? null} onChange={onRelevant} />
          </>
        )}
      />
      <ScrollArea
        ref={listRef}
        tabIndex={-1}
        className="@container/artifacts-list min-h-0 flex-1 outline-none"
        contentClassName="flex min-h-full flex-col pb-6 safe-bottom"
        aria-busy={state.status === "loading" || state.status === "idle" || undefined}
        data-testid="artifacts-all-list"
        data-layout={layout}
      >
        {state.status === "failed" ? (
          <div className="px-(--column-margin) pt-2">
            <Banner status="warning" role="alert" data-testid="artifacts-all-failed">
              <TriangleAlert />
              <BannerTitle>{formatMessage({ id: "artifacts.dashboard.failedTitle" })}</BannerTitle>
              <BannerAction>
                <Button type="button" variant="outline" size="md" onClick={retry}>{formatMessage({ id: "artifacts.dashboard.retry" })}</Button>
              </BannerAction>
            </Banner>
          </div>
        ) : null}
        {state.status === "failed" && page === null ? null : page === null ? (
          <ArtifactDashboardSkeleton layout={layout} phone={phone} grouped={!search.trim()} />
        ) : (
          <>
            {settledEnabled && (grouped.visible.length > 0 || nextCursor !== null) ? (
              <ArtifactSettledStrip
                status={grouped.status}
                hiddenCount={grouped.hiddenSettledCount}
                dimmedCount={grouped.dimmedSettledCount}
                onStatusChange={onStatus}
              />
            ) : null}
            {rows.length === 0 ? empty : grouped.visible.length === 0 ? (nextCursor === null ? settledEmpty : null) : grouped.searching ? (
              renderItems(grouped.visible, 0)
            ) : (
              <div className="flex flex-col gap-2 py-1" data-testid="artifacts-groups">
                {grouped.forYou.length > 0 ? (
                  <section className="flex flex-col" data-group="for-you">
                    <ArtifactForYouHead
                      count={grouped.forYou.length}
                      open={forYouOpen}
                      onToggle={toggleForYou}
                      controls={forYouId}
                    />
                    {forYouOpen ? (
                      <div id={forYouId} data-testid="artifacts-foryou-container">
                        {renderItems(grouped.forYou, 0)}
                      </div>
                    ) : null}
                  </section>
                ) : null}
                {dateGroupSections.map(({ group, start }) => (
                  <section key={group.key} className="flex flex-col" data-group={group.key}>
                    <ArtifactDateGroupHead label={group.label} />
                    {renderItems(group.items, start)}
                  </section>
                ))}
              </div>
            )}
          </>
        )}
        {nextCursor ? (
          <div className="px-(--column-margin) pt-2">
            <Button
              size="md"
              variant="ghost"
              loading={state.paging}
              loadingLabel={formatMessage({ id: "common.loading" })}
              disabled={refreshing}
              onClick={more}
              data-testid="artifacts-all-more"
            >
              {formatMessage({ id: "artifacts.dashboard.showMore" })}
            </Button>
          </div>
        ) : null}
      </ScrollArea>
      {settleDialog.state ? (
        <ArtifactSettleOpenCommentsDialog
          prompt={settleDialog.state.prompt}
          busy={settleDialog.busy}
          onClose={settleDialog.close}
          onShowComments={handleShowSettleComments}
          onSettle={handleConfirmSettle}
        />
      ) : null}
      </ArtifactHomeSettleContext.Provider>
    </ArtifactHomeFollowContext.Provider>
  );
}

function ListRows({ items, start = 0, readerId, onOpen, currentId = null, status, settledEnabled, byOpened, unfollowedIds }: {
  items: readonly ArtifactDashboardItem[];
  start?: number;
  readerId: string | null;
  onOpen: OpenRow;
  currentId?: string | null;
  status: ArtifactHomeStatusFilter;
  settledEnabled: boolean;
  byOpened: boolean;
  unfollowedIds: ReadonlySet<string>;
}) {
  return (
    <div
      className={LIST_GRID_CLASS}
      data-testid="artifacts-all-rows"
    >
      {items.map((item, index) => {
        const unfollowed = unfollowedIds.has(item.card.id) && item.card.following === false;
        return (
          <ArtifactListRow
            key={item.card.id}
            item={item}
            index={start + index}
            onOpen={onOpen}
            readerId={readerId}
            current={currentId === item.card.id}
            dimmed={unfollowed || isArtifactDimmed(item, status, settledEnabled)}
            unfollowed={unfollowed}
            byOpened={byOpened}
          />
        );
      })}
    </div>
  );
}

function TileGrid({ items, start = 0, readerId, onOpen, currentId = null, status, settledEnabled, unfollowedIds }: {
  items: readonly ArtifactDashboardItem[];
  start?: number;
  readerId: string | null;
  onOpen: OpenRow;
  currentId?: string | null;
  status: ArtifactHomeStatusFilter;
  settledEnabled: boolean;
  unfollowedIds: ReadonlySet<string>;
}) {
  return (
    <div
      className={TILE_GRID_CLASS}
      data-testid="artifacts-dashboard-grid"
    >
      {items.map((item, index) => {
        const unfollowed = unfollowedIds.has(item.card.id) && item.card.following === false;
        return (
          <GridTile
            key={item.card.id}
            item={item}
            index={start + index}
            readerId={readerId}
            onOpen={onOpen}
            current={currentId === item.card.id}
            dimmed={unfollowed || isArtifactDimmed(item, status, settledEnabled)}
            unfollowed={unfollowed}
          />
        );
      })}
    </div>
  );
}

function GridTile({ item, index, readerId, onOpen, current, dimmed, unfollowed }: {
  item: ArtifactDashboardItem;
  index: number;
  readerId: string | null;
  onOpen: OpenRow;
  current: boolean;
  dimmed: boolean;
  unfollowed: boolean;
}) {
  const open = useCallback(
    (card: ArtifactCard, from: HTMLElement, event?: MouseEvent<HTMLElement>) => onOpen(card, from, index, event),
    [onOpen, index],
  );
  return <ArtifactTile item={item} readerId={readerId} onOpen={open} current={current} dimmed={dimmed} unfollowed={unfollowed} />;
}
