import { Suspense, useCallback, useContext, useLayoutEffect, useMemo } from "react";
import type { ReactNode } from "react";
import { createPortal } from "react-dom";
import { useIntl } from "react-intl";
import { CHANNEL_SIDE_SECTION_MIN_WIDTH, channelSideSectionWidth } from "@botiverse/raft-shared";

import { loadArtifactsDashboard } from "../../apps/artifacts";
import { deferredPanel } from "../../boot/deferredUi";
import { useMobileBack } from "../../hooks/useAppNavigate";
import { useMediaQuery } from "../../hooks/effectPrimitives";
import { COLUMN_BOUNDS } from "../../lib/panelBounds";
import { useChannelSideLayoutStore } from "../../store/channelSideLayoutStore";
import { useServerStore } from "../../store/serverStore";
import { rowMainColumn } from "../task/ChannelSideArea";
import { ACTIVITY_MASTER_DETAIL_QUERY } from "../thread/activityLayout";
import ColumnResizeHandle from "../ui/ColumnResizeHandle";
import type { ColumnWidthSource } from "../ui/ColumnResizeHandle";
import { useArtifactOpenAddress } from "./artifactOpenAddress";
import { PanelLoading } from "./PanelLoading";
import { ARTIFACTS_PAGE_ARTIFACT } from "./rowPlan";
import { RowColumnSlotContext } from "./rowColumnSlot";
import { useRowPlanStore } from "./rowPlanStore";

const ArtifactsDashboard = deferredPanel(loadArtifactsDashboard);

const ARTIFACT_BESIDE_CLASS = "relative flex min-h-0 shrink-0 flex-col border-l border-line-seam bg-layer-canvas";

function ArtifactsFallback() {
  const { formatMessage } = useIntl();
  return <PanelLoading label={formatMessage({ id: "layout.main.loading" })} />;
}

/**
 * Width source sharing the exact `"artifact"` column in `useChannelSideLayoutStore`
 * (`slock:channelSideLayout` + per-member `channel_side_layout`, 480px default,
 * contentMin 480px, min 160px) with the conversation row's Artifact column (#394).
 */
function useArtifactColumnWidthSource(): ColumnWidthSource {
  const layout = useChannelSideLayoutStore((s) => s.layout);
  const defaultWidth = channelSideSectionWidth("artifact");
  const width = layout.columns.find((c) => c.sections.includes("artifact"))?.width ?? defaultWidth;
  return useMemo<ColumnWidthSource>(() => ({
    width,
    min: COLUMN_BOUNDS.sideCards.min,
    contentMin: CHANNEL_SIDE_SECTION_MIN_WIDTH.artifact,
    get: () => {
      const cols = useChannelSideLayoutStore.getState().layout.columns;
      return cols.find((c) => c.sections.includes("artifact"))?.width ?? defaultWidth;
    },
    preview: (nextWidth) => {
      const store = useChannelSideLayoutStore.getState();
      const idx = store.layout.columns.findIndex((c) => c.sections.includes("artifact"));
      if (idx >= 0) store.resizeColumn(idx, nextWidth, false);
    },
    commit: (nextWidth) => {
      const store = useChannelSideLayoutStore.getState();
      const idx = store.layout.columns.findIndex((c) => c.sections.includes("artifact"));
      if (idx >= 0) store.resizeColumn(idx, nextWidth ?? store.layout.columns[idx]!.width, true);
    },
    reset: () => {
      const store = useChannelSideLayoutStore.getState();
      const idx = store.layout.columns.findIndex((c) => c.sections.includes("artifact"));
      if (idx >= 0) store.resizeColumn(idx, defaultWidth, true);
    },
  }), [defaultWidth, width]);
}

/**
 * Route: /artifacts — the Artifacts home page (#proj-workspace:#394).
 *
 * Uses the same `#189` row-column model as `TasksRoute`:
 * - Desktop (`>= 768px`, in `MainLayout`'s row): the list stays in the conversation
 *   column (`contentMin: 360`) and an opened Artifact (`?artifact=<id>`) portals
 *   into `RowColumnSlotContext` right beside it at the conversation Artifact column's
 *   saved width (`480px` default, `contentMin: 480`, `min: 160`, shared storage key),
 *   with `#189` Focus Mode `Expand` (`Escape` restores side-by-side before closing).
 * - Narrow / phone (`< 768px`): the viewer covers the page with its own Back while
 *   the list stays mounted underneath, preserving scroll position and filters.
 */
export function ArtifactsRoute() {
  const { formatMessage } = useIntl();
  const serverId = useServerStore((s) => s.current?.id ?? null);
  const serverSlug = useServerStore((s) => s.current?.slug);
  const onMobileBack = useMobileBack(serverSlug ? `/s/${serverSlug}` : "/");
  const address = useArtifactOpenAddress();
  const masterDetail = useMediaQuery(ACTIVITY_MASTER_DETAIL_QUERY);
  const rowSlot = useContext(RowColumnSlotContext);
  const source = useArtifactColumnWidthSource();
  const slotOpen = address.shown !== null;
  const inRow = slotOpen && masterDetail && rowSlot !== undefined;

  useLayoutEffect(() => {
    if (!inRow) return undefined;
    useRowPlanStore.setState({ artifactsPageOpen: true });
    return () => useRowPlanStore.setState({ artifactsPageOpen: false });
  }, [inRow]);

  const resizeLabel = formatMessage({ id: "artifacts.viewer.regionLabel" });
  const renderViewer = useCallback((viewer: ReactNode) => {
    if (!masterDetail) {
      return (
        <div className="absolute inset-0 z-cover flex flex-col bg-layer-canvas" data-testid="artifacts-dashboard-viewer">
          {viewer}
        </div>
      );
    }
    const column = (
      <div
        className={ARTIFACT_BESIDE_CLASS}
        style={{ width: source.width }}
        data-row-column={inRow ? ARTIFACTS_PAGE_ARTIFACT : undefined}
        data-testid="artifacts-dashboard-viewer"
      >
        <ColumnResizeHandle
          column="sideCards"
          edge="left"
          label={resizeLabel}
          source={source}
          mainColumn={rowMainColumn}
          ownBorder
          data-testid="artifacts-route-detail-resize"
        />
        {viewer}
      </div>
    );
    return inRow ? (rowSlot ? createPortal(column, rowSlot) : null) : column;
  }, [inRow, masterDetail, resizeLabel, rowSlot, source]);

  return (
    <div className="flex min-h-0 min-w-0 flex-1" data-testid="artifacts-route">
      <Suspense fallback={<ArtifactsFallback />}>
        <ArtifactsDashboard
          serverId={serverId}
          onMobileBack={onMobileBack}
          address={address}
          beside={masterDetail}
          renderViewer={renderViewer}
        />
      </Suspense>
    </div>
  );
}
