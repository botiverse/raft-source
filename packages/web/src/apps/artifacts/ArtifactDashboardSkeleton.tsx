import type { ReactNode } from "react";
import {
  ListRow,
  MessageEmbed,
  MessageEmbedContent,
  MessageEmbedFooter,
  MessageEmbedHeader,
  Skeleton,
} from "@botiverse/raft-ui";

import { LIST_GRID_CLASS, SKELETON_LIST_ROWS, SKELETON_ROWS, TILE_GRID_CLASS } from "./artifactDashboardParts";
import type { DashboardLayout } from "./artifactDashboardParts";
import { useSkeletonShown } from "./artifactSkeletonShown";

/**
 * The Artifacts home while its first page loads, matching either the compact
 * grid tiles or the thumbnail list rows (#362).
 */

function Line({ type, width, className = "" }: { type: string; width: string; className?: string }) {
  return (
    <span className={`flex h-[1lh] min-w-0 items-center ${type} ${className}`}>
      <Skeleton variant="line" className={width} />
    </span>
  );
}

const TILES = { wide: 10, phone: 6 } as const;

function TileSkeleton({ phone }: { phone: boolean }) {
  return (
    <MessageEmbed className="relative flex h-full min-w-0 flex-col" data-testid="artifacts-skeleton-tile" aria-hidden>
      <MessageEmbedContent>
        <div className="aspect-[16/10] w-full border-b border-line-hairline bg-fill-muted" />
      </MessageEmbedContent>
      <MessageEmbedHeader className="min-w-0 pb-1">
        <span className="grid min-w-0" data-testid="artifacts-skeleton-tile-title">
          <Line type="text-subhead" width={phone ? "w-full" : "w-3/4"} />
          {phone ? <Line type="text-subhead" width="w-1/2" /> : null}
        </span>
      </MessageEmbedHeader>
      <MessageEmbedFooter className="mt-auto flex min-w-0 items-center gap-1.5 pt-0.5">
        <Skeleton variant="circle" className="size-4 shrink-0" />
        <Line type="text-footnote" width="w-28" />
      </MessageEmbedFooter>
    </MessageEmbed>
  );
}

function ListRowSkeleton() {
  return (
    <ListRow cell variant="entry" interactive={false} render={<div />} className="py-2" aria-hidden data-testid="artifacts-skeleton-list-row">
      <Skeleton variant="block" className="aspect-[16/10] w-[76px] shrink-0 rounded-chip" />
      <div className="grid min-w-0 flex-1 gap-0.5">
        <Line type="text-subhead" width="w-3/5" />
        <div className="flex items-center gap-1.5">
          <Skeleton variant="circle" className="size-4 shrink-0" />
          <Line type="text-footnote" width="w-40" />
        </div>
      </div>
    </ListRow>
  );
}

export function ArtifactDashboardSkeleton({ layout, phone, grouped = true }: { layout: DashboardLayout; phone: boolean; grouped?: boolean }): ReactNode {
  const shown = useSkeletonShown();
  const heading = shown && grouped ? (
    <div className="px-(--column-margin) pt-3 pb-0" aria-hidden data-testid="artifacts-skeleton-date-heading">
      <Line type="text-footnote" width="w-20" />
    </div>
  ) : null;
  if (layout === "grid") {
    return (
      <div className="flex flex-col py-1" data-testid="artifacts-all-skeleton" data-layout="grid">
        {heading}
        <div className={TILE_GRID_CLASS}>
          {shown ? Array.from({ length: phone ? TILES.phone : TILES.wide }, (_, index) => <TileSkeleton key={index} phone={phone} />) : null}
        </div>
      </div>
    );
  }
  return (
    <div className="flex flex-col py-1" data-testid="artifacts-all-skeleton" data-layout="list">
      {heading}
      <div className={LIST_GRID_CLASS}>
        {shown ? Array.from({ length: phone ? SKELETON_ROWS : SKELETON_LIST_ROWS }, (_, index) => <ListRowSkeleton key={index} />) : null}
      </div>
    </div>
  );
}
