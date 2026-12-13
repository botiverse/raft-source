import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from "react";
import type { MouseEvent as ReactMouseEvent, ReactNode } from "react";
import { useIntl } from "react-intl";
import { ArrowLeft } from "lucide-react";
import {
  PanelAction,
  PanelHeader,
  PanelHeaderContent,
  PanelHeading,
  PanelMeta,
  PanelTitle,
} from "@botiverse/raft-ui";
import { ArtifactIcon } from "@botiverse/ricons";
import { WORKSPACE_ARTIFACTS_FEATURE_FLAG_KEY } from "@botiverse/raft-shared";
import type {
  ArtifactCard,
  ArtifactDashboardAuthor,
  ArtifactWebDashboardAll,
} from "@botiverse/raft-shared";

import { showToast } from "../../components/toastBridge";
import EmptyState from "../../components/ui/EmptyState";
import { useMediaQuery } from "../../hooks/effectPrimitives";
import { useServerFeatureFlag } from "../../store/serverFeatureFlags";
import { useServerPageDocumentLabel } from "../../utils/browserDocumentTitle";
import { useFocusRestore } from "../../hooks/useFocusRestore";
import { usePagePerformance } from "../../observability/usePagePerformance";
import { watchFocusIntent } from "../../utils/focusRequest";
import { artifactErrorCode } from "./artifactApi";
import { useArtifactReaderId } from "./artifactAuthorText";
import { cacheDashboardPage, cachedDashboardPage, forgetDashboardPages } from "./artifactDashboardCache";
import { useDashboardFilters } from "./artifactDashboardFilters";
import type { AllState, ArtifactPlace, ShownCounts } from "./artifactDashboardParts";
import { useArtifactDashboardPrefs } from "./artifactDashboardPrefs";
import type { ArtifactHomeSort } from "./artifactDashboardPrefs";
import { DashboardList } from "./ArtifactDashboardList";
import { ViewToggle } from "./ArtifactDashboardToolbar";
import { openObject } from "../../workspace/openObject";
import { artifactObjectRef, withArtifactTitleHint } from "./artifactLegacyOpener";
import type { ArtifactLinkTarget, ArtifactOpenAddress, ArtifactOpenShown } from "./artifactLinks";
import type { ArtifactOpenSource } from "./artifactAnalytics";
import { rememberArtifactCard } from "./artifactOpenIntent";
import { PHONE_QUERY } from "./artifactPhoneHistory";
import { artifactSource } from "./artifactSource";
import ArtifactViewer from "./ArtifactViewer";
import { isPlainPrimaryClick, registerArtifactsPageOpener } from "./openArtifactInPlace";
import { useArtifactActivityChanged } from "./useArtifactActivityRefresh";

/**
 * The Artifacts home page (#362): two-row header + toolbar (`PanelHeader` with
 * title and count line over `DashboardToolbar`: one `TasksPanelToolbar` row on
 * desktop, 2-row `FilterStrip` on phone), compact grid cards and 2-column
 * thumbnail list rows, settled status filter (default Unsettled, keeping
 * mentioned/unseen-comment items visible), collapsible "For you" section, and
 * adaptive date grouping. Filter choices persist in `localStorage` per
 * `(account, server)` across navigation, server switches, and reloads.
 */
export interface ArtifactsDashboardProps {
  serverId: string | null;
  /** The phone header's Back (the host's navigation); none on a wider screen. */
  onMobileBack?: () => void;
  /**
   * What is open over or beside the page, kept by the host (`?artifact=<id>`, `&version=<n>`).
   */
  address?: ArtifactOpenAddress;
  /** Desktop split mode (`#394`): the viewer stands beside the list in `MainLayout`'s row instead of covering it. */
  beside?: boolean;
  /** Custom host container for the open viewer (e.g. `ArtifactsRoute`'s `#189` row portal). */
  renderViewer?: (viewer: ReactNode) => ReactNode;
}

/** Typing waits for a pause before the list asks again (the dashboard's 120 a minute). */
const ALL_SEARCH_DEBOUNCE_MS = 300;

type AllAction =
  | { type: "read"; generation: number; keepRows: boolean; keepCounts: boolean }
  | { type: "loaded"; generation: number; serverId: string | null; page: ArtifactWebDashboardAll; byOpened: boolean; narrowed: boolean }
  | { type: "failed"; generation: number; off: boolean }
  | { type: "paging" }
  | { type: "paged"; generation: number; page: ArtifactWebDashboardAll | null };

const INITIAL_ALL: AllState = { generation: 0, reloadGeneration: 0, status: "idle", page: null, pageServerId: null, pageGeneration: 0, pageByOpened: false, counts: null, paging: false, extended: false };

/** The list's first state: the unfiltered home page last read for that reader, server and sort, else nothing yet. */
function cachedAllState({ readerId, serverId, sort, narrowed }: { readerId: string | null; serverId: string | null; sort: string; narrowed: boolean }): AllState {
  if (narrowed || serverId === null) return INITIAL_ALL;
  const hit = cachedDashboardPage(readerId, serverId, sort);
  if (!hit) return INITIAL_ALL;
  const counts: ShownCounts | null = hit.page.counts ? { ...hit.page.counts, narrowed: false } : null;
  return { ...INITIAL_ALL, status: "ok", page: hit.page, pageServerId: serverId, pageByOpened: hit.byOpened, counts };
}

function allReducer(state: AllState, action: AllAction): AllState {
  switch (action.type) {
    case "read":
      return { ...state, generation: action.generation, reloadGeneration: action.keepRows ? state.reloadGeneration : action.generation, status: "loading", page: action.keepRows ? state.page : null, pageServerId: action.keepRows ? state.pageServerId : null, counts: action.keepCounts ? state.counts : null, paging: false };
    case "loaded": {
      if (action.generation !== state.generation) return state;
      const counts: ShownCounts | null = action.page.counts ? { ...action.page.counts, narrowed: action.narrowed } : state.counts;
      return { ...state, status: "ok", page: action.page, pageServerId: action.serverId, pageGeneration: action.generation, pageByOpened: action.byOpened, counts, extended: false };
    }
    case "failed":
      if (action.generation !== state.generation) return state;
      return { ...state, status: action.off ? "off" : "failed" };
    case "paging":
      return { ...state, paging: true };
    case "paged": {
      const current = action.generation === state.pageGeneration && state.status !== "loading";
      if (!action.page || !current || !state.page) return { ...state, paging: false };
      const seen = new Set(state.page.rows.map((row) => row.card.id));
      const rows = [...state.page.rows, ...action.page.rows.filter((row) => !seen.has(row.card.id))];
      return { ...state, paging: false, page: { rows, nextCursor: action.page.nextCursor }, extended: true };
    }
  }
}

function useAllArtifacts(active: boolean, serverId: string | null, place: ArtifactPlace | null, q: string, author: ArtifactDashboardAuthor | null, sort: ArtifactHomeSort, relevant: boolean, onSortFailed: (sort: ArtifactHomeSort) => void) {
  const { formatMessage } = useIntl();
  const readerId = useArtifactReaderId();
  const placeKey = place === null ? "" : place.kind === "home" ? `home:${place.home}` : place.conversation.id;
  const filterKey = `${serverId ?? ""}|${placeKey}|${q}|${author ?? ""}|${relevant}`;
  const key = `${filterKey}|${sort}`;
  const narrowed = place !== null || q !== "" || author !== null || relevant;
  const [state, dispatch] = useReducer(allReducer, { readerId, serverId, sort, narrowed }, cachedAllState);
  const generation = useRef(0);
  useEffect(() => () => { generation.current += 1; }, []);
  const options = useMemo(() => ({
    ...(place?.kind === "home" ? { home: place.home } : place ? { conversation: place.conversation.id } : {}),
    ...(q ? { q } : {}),
    ...(author ? { author: [author] } : {}),
    ...(relevant ? { relevant } : sort === "updated" ? {} : { sort }),
  }), [place, q, author, sort, relevant]);
  const shownOptions = useRef(options);
  const answeredSort = useRef(sort);

  const read = useCallback((keepRows: boolean, keepCounts = true) => {
    const current = ++generation.current;
    dispatch({ type: "read", generation: current, keepRows, keepCounts });
    return artifactSource().dashboardAll(options).then(
      (page) => {
        if (current === generation.current) {
          shownOptions.current = options;
          answeredSort.current = sort;
          if (!narrowed && serverId !== null) cacheDashboardPage(readerId, serverId, sort, { page, byOpened: sort === "opened" });
        }
        dispatch({ type: "loaded", generation: current, serverId, page, byOpened: !relevant && sort === "opened", narrowed });
      },
      (error: unknown) => {
        const off = artifactErrorCode(error) === "ARTIFACTS_NOT_ENABLED";
        if (serverId !== null) forgetDashboardPages(serverId);
        dispatch({ type: "failed", generation: current, off });
        if (off || current !== generation.current || answeredSort.current === sort) return;
        showToast({ title: formatMessage({ id: "artifacts.dashboard.failedTitle" }), type: "warning" });
        onSortFailed(answeredSort.current);
      },
    );
  }, [options, sort, relevant, narrowed, readerId, serverId, formatMessage, onSortFailed]);

  const readFor = useRef<string | null>(state.page ? filterKey : null);
  const readServer = useRef(serverId);
  useEffect(() => {
    if (!active) return;
    const keepRows = readFor.current === filterKey;
    const keepCounts = readServer.current === serverId;
    readFor.current = filterKey;
    readServer.current = serverId;
    // oxlint-disable-next-line react-doctor/no-event-handler -- A read keyed on the server, the flag, the filter, the sort and the (settled) search.
    void read(keepRows, keepCounts);
  }, [active, key, filterKey, serverId, read]);

  const { pageGeneration } = state;
  const shownGeneration = useRef(pageGeneration);
  shownGeneration.current = pageGeneration;
  const loadMore = useCallback((cursor: string) => {
    dispatch({ type: "paging" });
    void artifactSource().dashboardAll({ ...shownOptions.current, cursor }).then(
      (next) => dispatch({ type: "paged", generation: pageGeneration, page: next }),
      (error: unknown) => {
        dispatch({ type: "paged", generation: pageGeneration, page: null });
        if (shownGeneration.current !== pageGeneration) return;
        // refusal-ok: a 400 on a next page is its cursor refused (stale): read from the first page again.
        if ((error as { status?: unknown } | null)?.status === 400) {
          void read(true);
          return;
        }
        showToast({ title: formatMessage({ id: "artifacts.dashboard.moreFailed" }), type: "warning" });
      },
    );
  }, [pageGeneration, formatMessage, read]);

  return { state, read, loadMore };
}

function useLocalOpenAddress(): ArtifactOpenAddress {
  const [shown, setShown] = useState<ArtifactOpenShown | null>(null);
  const open = useCallback((target: ArtifactLinkTarget, source: ArtifactOpenSource) => setShown({ ...target, source }), []);
  const close = useCallback(() => setShown(null), []);
  const showVersion = useCallback((version: number | null) => setShown((current) => (current ? { ...current, version } : current)), []);
  return useMemo(() => ({ shown, open, close, showVersion }), [shown, open, close, showVersion]);
}

export default function ArtifactsDashboard({ serverId, onMobileBack, address: hostAddress, beside = false, renderViewer }: ArtifactsDashboardProps) {
  const { formatMessage } = useIntl();
  const flag = useServerFeatureFlag(WORKSPACE_ARTIFACTS_FEATURE_FLAG_KEY);
  const phone = useMediaQuery(PHONE_QUERY);
  const readerId = useArtifactReaderId();
  const { prefs, setView, setSort } = useArtifactDashboardPrefs();
  const layout = prefs.view;
  const localAddress = useLocalOpenAddress();
  const address = hostAddress ?? localAddress;
  const open = address.shown;
  const openedFrom = useRef<number | null>(null);
  const enabled = flag.enabled;

  const { filters, setPlace, setAuthor, setStatus, setSearch, setRelevant, resetFilters } = useDashboardFilters(readerId, serverId);
  const { place, author, authorActor, status, search, relevant } = filters;
  const scopeKey = `${readerId ?? ""}|${serverId ?? ""}`;
  const trimmedSearch = search.trim();
  const [debouncedQuery, setDebouncedQuery] = useState(() => ({ scope: scopeKey, value: trimmedSearch }));
  useEffect(() => {
    const delay = debouncedQuery.scope === scopeKey && trimmedSearch !== "" ? ALL_SEARCH_DEBOUNCE_MS : 0;
    const timer = window.setTimeout(() => setDebouncedQuery({ scope: scopeKey, value: trimmedSearch }), delay);
    return () => window.clearTimeout(timer);
  }, [debouncedQuery.scope, scopeKey, trimmedSearch]);
  const query = trimmedSearch === "" ? "" : debouncedQuery.scope === scopeKey ? debouncedQuery.value : trimmedSearch;
  // Start reading immediately while the feature-flag evaluation is still in
  // flight (so `/artifacts` adopts `<head>` boot prefetch without serializing
  // behind POST /api/feature-flags/evaluate); if the flag is disabled, the
  // server returns ARTIFACTS_NOT_ENABLED (`status: "off"`) and once resolved
  // `flag.resolved && !enabled` hides the list cleanly.
  const all = useAllArtifacts((!flag.resolved || enabled) && serverId !== null, serverId, place, query, author, prefs.listSort, relevant, setSort);
  const artifactsPageState = all.state.status === "failed"
    ? "error"
    : all.state.status === "ok" || all.state.status === "off" || (flag.resolved && !enabled)
      ? "data"
      : "pending";
  usePagePerformance("artifacts", artifactsPageState);
  const listRef = useRef<HTMLDivElement | null>(null);

  const { read } = all;
  const { extended } = all.state;
  useArtifactActivityChanged(enabled && serverId && (beside || open === null) ? serverId : null, null, () => (extended ? Promise.resolve() : read(true)));

  const [openCommentsFor, setOpenCommentsFor] = useState<{ id: ArtifactCard["id"]; open: { at: null } } | null>(null);
  const { open: openAddress, close: closeViewer } = address;
  useLayoutEffect(() => registerArtifactsPageOpener((target, source) => openAddress(target, source)), [openAddress]);
  const openArtifact = useCallback((card: ArtifactCard, from: HTMLElement, index: number, event?: ReactMouseEvent<HTMLElement>) => {
    setOpenCommentsFor(null);
    rememberArtifactCard(card);
    const took = withArtifactTitleHint(card.id, card.title, () => openObject(artifactObjectRef({ id: card.id, version: null }), {
      from: "list",
      list: "artifacts",
      ...(event ? { trigger: event } : { triggerEl: from }),
      analyticsSource: "all",
    }));
    if (took && (!event || isPlainPrimaryClick(event))) openedFrom.current = index;
  }, []);
  const openArtifactComments = useCallback((card: ArtifactCard) => {
    rememberArtifactCard(card);
    setOpenCommentsFor({ id: card.id, open: { at: null } });
    const ref = { ...artifactObjectRef({ id: card.id, version: null }), openComments: true as const };
    withArtifactTitleHint(card.id, card.title, () => openObject(ref, {
      from: "list",
      list: "artifacts",
      analyticsSource: "all",
    }));
  }, []);

  const restoreAt = useRef<number | null>(null);
  const restoreFocus = useFocusRestore(() => {
    const list = listRef.current;
    const index = restoreAt.current;
    const triggers = list && index !== null ? [...list.querySelectorAll<HTMLElement>("[data-artifact-open]")] : [];
    return [triggers[Math.min(index ?? 0, triggers.length - 1)], list];
  });
  const shown = open !== null;
  const wasShown = useRef(shown);
  useEffect(() => {
    const closed = wasShown.current && !shown;
    wasShown.current = shown;
    if (!closed) return;
    restoreAt.current = openedFrom.current;
    openedFrom.current = null;
    const wanted = watchFocusIntent();
    void read(true).then(() => {
      if (wanted()) restoreFocus();
    });
  }, [shown, read, restoreFocus]);

  const [viewerTitle, setViewerTitle] = useState<string | null>(null);
  useServerPageDocumentLabel(open !== null && viewerTitle !== null ? viewerTitle : formatMessage({ id: "artifacts.dashboard.title" }));

  const { counts } = all.state;
  const header = (
    <PanelHeader data-testid="artifacts-dashboard-header">
      {onMobileBack ? (
        <PanelAction aria-label={formatMessage({ id: "artifacts.dashboard.back" })} onClick={onMobileBack} className="md:hidden">
          <ArrowLeft />
        </PanelAction>
      ) : null}
      <PanelHeaderContent>
        <PanelHeading>
          <PanelTitle render={<h1>{formatMessage({ id: "artifacts.dashboard.title" })}</h1>} />
        </PanelHeading>
        {counts ? <PanelMeta render={<p />} data-testid="artifacts-dashboard-count">{countLine(formatMessage, counts)}</PanelMeta> : null}
      </PanelHeaderContent>
    </PanelHeader>
  );

  if ((flag.resolved && !enabled) || all.state.status === "off") {
    return (
      <div className="flex min-h-0 flex-1 flex-col bg-layer-canvas" data-testid="artifacts-dashboard">
        {header}
        <EmptyState
          className="flex flex-1 flex-col items-center justify-center p-6"
          icon={<ArtifactIcon width={36} height={36} />}
          title={formatMessage({ id: "artifacts.dashboard.offTitle" })}
          titleHeading="h2"
          data-testid="artifacts-dashboard-off"
        />
      </div>
    );
  }

  const covering = !beside;
  const viewerNode = open ? (
    <ArtifactViewer
      key={open.id}
      target={open}
      source={open.source}
      comments={openCommentsFor?.id === open.id ? openCommentsFor.open : null}
      expanded={covering}
      covering={covering && phone}
      ownBack={covering && phone}
      onClose={closeViewer}
      onShowVersion={address.showVersion}
      onShownTitle={setViewerTitle}
    />
  ) : null;

  return (
    <div className="relative flex min-h-0 min-w-0 flex-1 flex-col bg-layer-canvas [--column-margin:20px] md:pointer-fine:[--column-margin:var(--page-inset)]" data-testid="artifacts-dashboard">
      <div className="isolate flex min-h-0 flex-1 flex-col" inert={(covering && open !== null) || undefined} data-testid="artifacts-dashboard-page">
        {header}
        <DashboardList
          all={all}
          serverId={serverId}
          place={place}
          onPlace={setPlace}
          author={author}
          authorActor={authorActor}
          onAuthor={setAuthor}
          status={status}
          onStatus={setStatus}
          search={search}
          onSearch={setSearch}
          query={query}
          relevant={relevant}
          onRelevant={setRelevant}
          onResetFilters={resetFilters}
          sort={prefs.listSort}
          onSort={setSort}
          listRef={listRef}
          onOpen={openArtifact}
          onOpenComments={openArtifactComments}
          currentId={open?.id ?? null}
          layout={layout}
          phone={phone}
          view={<ViewToggle view={prefs.view} onChange={setView} />}
          readerId={readerId}
        />
      </div>
      {viewerNode ? (
        renderViewer ? renderViewer(viewerNode) : (
          <div className="absolute inset-0 z-cover flex flex-col bg-layer-canvas" data-testid="artifacts-dashboard-viewer">
            {viewerNode}
          </div>
        )
      ) : null}
    </div>
  );
}

/** The header's line (design, as Tasks': "24 Artifacts", and "5 of 24 Artifacts" with any filter on), its numbers in Space Mono. */
function countLine(formatMessage: ReturnType<typeof useIntl>["formatMessage"], { total, filtered, narrowed }: ShownCounts): ReactNode {
  const filteredNumber = (chunks: ReactNode[]) => <span key="filtered" className="font-mono">{chunks}</span>;
  const totalNumber = (chunks: ReactNode[]) => <span key="total" className="font-mono">{chunks}</span>;
  return narrowed
    ? formatMessage({ id: "artifacts.dashboard.countFiltered" }, { filtered, total, n: filteredNumber, t: totalNumber })
    : formatMessage({ id: "artifacts.dashboard.count" }, { count: total, n: totalNumber });
}
