import { createContext, useSyncExternalStore } from "react";
import type { ArtifactCard, ArtifactId } from "@botiverse/raft-shared";

import type { ArtifactDashboardItem } from "./artifactDashboardItems";

/**
 * The reader's own Follow and Unfollow answers (#386), wherever made: the home
 * page's context menu (`useArtifactHomeGroups`), a message card's context menu
 * (`ArtifactHomeMenu`), or the viewer's `⋯` menu (`ArtifactViewerMenu`).
 */
export interface ArtifactOwnFollow {
  id: ArtifactId;
  following: boolean;
  seq: number;
}

type Listener = (act: ArtifactOwnFollow) => void;

const listeners = new Set<Listener>();
const storeListeners = new Set<() => void>();
const latestById = new Map<string, { following: boolean; seq: number }>();
let lastSeq = 0;

export function reportOwnFollow(id: ArtifactId, following: boolean): void {
  lastSeq += 1;
  latestById.set(id, { following, seq: lastSeq });
  const act: ArtifactOwnFollow = { id, following, seq: lastSeq };
  for (const listener of [...listeners]) listener(act);
  for (const listener of [...storeListeners]) listener();
}

export function onOwnFollow(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function subscribeOwnFollowStore(listener: () => void): () => void {
  storeListeners.add(listener);
  return () => {
    storeListeners.delete(listener);
  };
}

export function currentOwnFollowSeq(): number {
  return lastSeq;
}

export function useOwnFollow(id: string | null, afterSeq = 0): boolean | undefined {
  return useSyncExternalStore(
    subscribeOwnFollowStore,
    () => {
      if (id === null) return undefined;
      const entry = latestById.get(id);
      return entry && entry.seq > afterSeq ? entry.following : undefined;
    },
    () => undefined,
  );
}

export function clearOwnFollowsForTests(): void {
  latestById.clear();
  for (const listener of [...storeListeners]) listener();
}

/** The rows with the reader's own follow answers applied until the list is read again. */
export function withOwnFollows(items: ArtifactDashboardItem[], follows: ReadonlyMap<string, boolean>): ArtifactDashboardItem[] {
  if (follows.size === 0) return items;
  return items.map((item) => {
    const following = follows.get(item.card.id);
    return following === undefined ? item : { ...item, card: { ...item.card, following } };
  });
}

export interface ArtifactHomeFollow {
  setFollowing: (card: ArtifactCard, following: boolean) => Promise<void>;
  pending: ReadonlySet<string>;
  /** Artifacts unfollowed in place on the current page (kept until the page reloads). */
  unfollowedIds: ReadonlySet<string>;
}

export const ArtifactHomeFollowContext = createContext<ArtifactHomeFollow | null>(null);
