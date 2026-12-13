import { useCallback, useEffect, useRef } from "react";
import { isArtifactFramedKind } from "@botiverse/raft-shared";
import type { ArtifactCard } from "@botiverse/raft-shared";

import type { ArtifactLinkTarget } from "./artifactLinks";
import { prefetchArtifactContentDns, rememberArtifactCard } from "./artifactOpenIntent";
import { peekPreloadedArtifactDetails, preloadArtifactDetails, viewerKey } from "./artifactSource";
import { preloadArtifactViewerCode } from "./artifactViewerChunk";

/**
 * Viewport-driven read-only Artifact preloading (`#proj-workspace:#472`, `#proj-mobile:#442`):
 *
 * - Trigger: a message card is considered seen once it touches the vertical middle of the
 *   viewport (`rootMargin: "-49% 0px -49% 0px"`).
 * - Concurrency: at most `ARTIFACT_PRELOAD_MAX_CONCURRENT` (2) preloads run at once; additional
 *   seen cards wait in a FIFO queue.
 * - Cancellation: queued (not yet started) preloads are cancelled if the card leaves the viewport
 *   (`rootMargin: "0px"`) or unmounts. Already-started preloads finish cleanly.
 * - Data saver: skipped completely when `navigator.connection?.saveData === true`.
 * - Side effects: strictly read-only (`GET /api/artifacts/:id/details` + chunk preload + content
 *   origin DNS prefetch). Never signs a frame ticket, never executes sandboxed HTML, and never
 *   advances `read_position` or clears unread `@` mentions.
 */

export const ARTIFACT_PRELOAD_MAX_CONCURRENT = 2;

export function isArtifactPreloadBlockedByDataSaver(): boolean {
  if (typeof navigator === "undefined") return false;
  const conn = (navigator as Navigator & { connection?: { saveData?: boolean } }).connection;
  return conn?.saveData === true;
}

interface QueuedPreload {
  readonly element: Element;
  readonly key: string;
  readonly target: ArtifactLinkTarget;
  readonly framed: boolean;
}

const pendingQueue: QueuedPreload[] = [];
const inFlightKeys = new Set<string>();
const elementRegistration = new Map<Element, { target: ArtifactLinkTarget; framed: boolean; key: string }>();

let middleObserver: IntersectionObserver | null = null;
let viewportObserver: IntersectionObserver | null = null;

function pumpQueue(): void {
  while (inFlightKeys.size < ARTIFACT_PRELOAD_MAX_CONCURRENT && pendingQueue.length > 0) {
    const next = pendingQueue.shift()!;
    if (inFlightKeys.has(next.key)) continue;
    if (isArtifactPreloadBlockedByDataSaver()) continue;
    // Always warm viewer/frame chunks and content-origin DNS for seen cards.
    preloadArtifactViewerCode(next.framed);
    if (next.framed) prefetchArtifactContentDns(next.target.id);
    if (peekPreloadedArtifactDetails(next.target)) continue;
    inFlightKeys.add(next.key);
    void preloadArtifactDetails(next.target)
      .then((data) => {
        if (data) rememberArtifactCard(data.card);
      })
      .finally(() => {
        inFlightKeys.delete(next.key);
        pumpQueue();
      });
  }
}

function enqueueForElement(element: Element): void {
  if (isArtifactPreloadBlockedByDataSaver()) return;
  const reg = elementRegistration.get(element);
  if (!reg) return;
  if (inFlightKeys.has(reg.key) || pendingQueue.some((item) => item.key === reg.key)) return;
  if (peekPreloadedArtifactDetails(reg.target)) {
    // Details already warm: still ensure chunks/DNS are warmed once seen.
    preloadArtifactViewerCode(reg.framed);
    if (reg.framed) prefetchArtifactContentDns(reg.target.id);
    return;
  }
  pendingQueue.push({ element, key: reg.key, target: reg.target, framed: reg.framed });
  pumpQueue();
}

function cancelQueuedForElement(element: Element): void {
  for (let i = pendingQueue.length - 1; i >= 0; i -= 1) {
    if (pendingQueue[i]!.element === element) pendingQueue.splice(i, 1);
  }
}

function ensureObservers(): boolean {
  if (typeof IntersectionObserver === "undefined") return false;
  if (!middleObserver) {
    middleObserver = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) enqueueForElement(entry.target);
        }
      },
      { rootMargin: "-49% 0px -49% 0px", threshold: 0 },
    );
  }
  if (!viewportObserver) {
    viewportObserver = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) cancelQueuedForElement(entry.target);
        }
      },
      { rootMargin: "0px", threshold: 0 },
    );
  }
  return true;
}

function unregisterElement(element: Element): void {
  elementRegistration.delete(element);
  cancelQueuedForElement(element);
  middleObserver?.unobserve(element);
  viewportObserver?.unobserve(element);
}

/**
 * Callback ref for a message's Artifact card container: registers the card with the shared
 * screen-middle preload scheduler (`#proj-mobile:#442`). No-op when `card` is null or in
 * environments without `IntersectionObserver`.
 */
export function useArtifactCardPreload(card: ArtifactCard | null): (element: HTMLDivElement | null) => void {
  const id = card?.id ?? null;
  const version = card && card.pinned ? card.version : null;
  const framed = card ? isArtifactFramedKind(card.kind) : true;
  const nodeRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const el = nodeRef.current;
    if (!el || id === null) return;
    if (!ensureObservers()) return;
    const target: ArtifactLinkTarget = { id, version };
    elementRegistration.set(el, { target, framed, key: viewerKey(target) });
    middleObserver!.observe(el);
    viewportObserver!.observe(el);
    return () => unregisterElement(el);
  }, [id, version, framed]);

  return useCallback((node: HTMLDivElement | null) => {
    if (nodeRef.current && nodeRef.current !== node) unregisterElement(nodeRef.current);
    nodeRef.current = node;
    if (node && id !== null && ensureObservers()) {
      const target: ArtifactLinkTarget = { id, version };
      elementRegistration.set(node, { target, framed, key: viewerKey(target) });
      middleObserver!.observe(node);
      viewportObserver!.observe(node);
    }
  }, [id, version, framed]);
}

/** Tests only: disconnect observers and clear queued/in-flight preload state. */
export function resetArtifactPreloadForTests(): void {
  pendingQueue.length = 0;
  inFlightKeys.clear();
  elementRegistration.clear();
  middleObserver?.disconnect();
  middleObserver = null;
  viewportObserver?.disconnect();
  viewportObserver = null;
}
