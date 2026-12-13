// Per-server Artifact drafts for the sidebar Drafts count and Drafts page (#proj-workspace:#508).
//
// Combines both Artifact draft kinds into one row per Artifact (newest edited first):
// 1. Server-synced batch review drafts (`GET /api/artifacts/review-drafts`, 30d TTL, cross-device),
//    kept fresh in place whenever `ArtifactReviewContext` loads or mutates drafts on an open Artifact
//    and refreshed when opening Drafts or returning to the tab.
// 2. Device-local unsent typing drafts (`artifactLocalDrafts.ts`, 7d TTL, localStorage). When an
//    Artifact has only a device-local draft (not in the server review-draft list), its title and
//    visibility are checked through read-only `details` (3 concurrent, 404/403 hidden).
import { useEffect, useMemo, useState } from "react";
import { create } from "zustand";
import { ARTIFACT_REVIEW_DRAFT_SUMMARIES_MAX, currentTimeMs } from "@botiverse/raft-shared";
import type {
  ArtifactCommentDraft,
  ArtifactCommentPart,
  ArtifactId,
  ArtifactReviewDraftSummary,
} from "@botiverse/raft-shared";

import { onDraftsForgotten } from "../../store/appLocalDrafts";
import { useServerStore } from "../../store/serverStore";
import { useSignedInPersonId } from "../../store/signedInPerson";
import { openObject } from "../../workspace/openObject";
import type { ArtifactApiError } from "./artifactApi";
import { withArtifactTitleHint } from "./artifactLegacyOpener";
import { listArtifactLocalDraftsForServer, subscribeArtifactLocalDrafts } from "./artifactLocalDrafts";
import { artifactCardSeed } from "./artifactOpenIntent";
import { artifactSource } from "./artifactSource";
import { useWorkspaceArtifactsEnabled } from "./useWorkspaceArtifactsEnabled";

export interface ArtifactDraftEntry {
  /** Stable Drafts row key: `artifact:<id>`. */
  key: string;
  artifactId: ArtifactId;
  title: string;
  /** Preview text from the newest server review draft or device-local typing draft. */
  content: string;
  /** Total unsent drafts on this Artifact (server review drafts + 1 if a device-local typing draft is present). */
  draftCount: number;
  /** True when the newest draft has attached image(s) and no text. */
  hasImagesOnly: boolean;
  /** Epoch ms of the latest server or local edit, or null if unparseable. */
  updatedAt: number | null;
}

export interface ArtifactDraftsView {
  entries: ArtifactDraftEntry[];
  hasMore: boolean;
  settled: boolean;
}

interface ArtifactDraftsState {
  /** `${userId}:${serverId}` that `summaries` / `hasMore` belong to, or null. */
  scopeKey: string | null;
  summaries: ArtifactReviewDraftSummary[];
  hasMore: boolean;
  /** Scope key whose initial summary load finished (success or failure). */
  settledScopeKey: string | null;
  /** `${scopeKey}:${artifactId}` → resolved title, or null for definite absence (404/403). */
  titles: Record<string, string | null>;
}

const INITIAL_STATE: ArtifactDraftsState = {
  scopeKey: null,
  summaries: [],
  hasMore: false,
  settledScopeKey: null,
  titles: {},
};

const useArtifactDraftsStore = create<ArtifactDraftsState>(() => INITIAL_STATE);

const EMPTY_ENTRIES: ArtifactDraftEntry[] = [];
const EMPTY_VIEW: ArtifactDraftsView = { entries: EMPTY_ENTRIES, hasMore: false, settled: true };

const RETRY_AFTER_MS = 30_000;
const FOCUS_REFRESH_MS = 15_000;
const MAX_CONCURRENT_TITLE_LOOKUPS = 3;

const inFlightSummaries = new Map<string, Promise<void>>();
const summaryFetchedAt = new Map<string, number>();
const summaryFailedAt = new Map<string, number>();

const inFlightTitles = new Set<string>();
const titleFailedAt = new Map<string, number>();
const titleQueue: { titleKey: string; scopeKey: string; artifactId: ArtifactId; askedAt: number }[] = [];
let activeTitleLookups = 0;
let activeScopeKey: string | null = null;

function scopeKeyOf(userId: string, serverId: string): string {
  return `${userId}:${serverId}`;
}

function titleCacheKeyOf(scopeKey: string, artifactId: ArtifactId): string {
  return `${scopeKey}:${artifactId}`;
}

function parseIsoMs(iso: string): number | null {
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

function isDefiniteAbsenceError(error: unknown): boolean {
  const status = (error as Partial<ArtifactApiError> | { response?: { status?: unknown } } | null);
  const direct = typeof (status as Partial<ArtifactApiError> | null)?.status === "number"
    ? (status as Partial<ArtifactApiError>).status
    : undefined;
  const axios = typeof (status as { response?: { status?: unknown } } | null)?.response?.status === "number"
    ? (status as { response?: { status?: number } }).response?.status
    : undefined;
  const code = direct ?? axios;
  // refusal-ok: status only: the one definite "not here".
  return code === 404 || code === 403;
}

/** Plain preview text from a server review draft's body parts, preserving `@DisplayName` for mentions. */
export function formatReviewDraftBodyPreview(body: readonly ArtifactCommentPart[]): string {
  return body.map((part) => (
    part.type === "text" ? part.text : `@${part.actor.displayName || part.actor.name}`
  )).join("");
}

function sortSummaries(summaries: readonly ArtifactReviewDraftSummary[]): ArtifactReviewDraftSummary[] {
  return [...summaries].sort((a, b) => {
    const aMs = parseIsoMs(a.updatedAt) ?? 0;
    const bMs = parseIsoMs(b.updatedAt) ?? 0;
    return bMs - aMs || a.artifactId.localeCompare(b.artifactId);
  });
}

function isScopeStillCurrent(userId: string, serverId: string): boolean {
  return useServerStore.getState().current?.id === serverId && activeScopeKey === scopeKeyOf(userId, serverId);
}

/**
 * Fetches this user's per-server review draft summaries (`GET /api/artifacts/review-drafts`).
 * Deduplicated per `(userId, serverId)`; respects failure backoff unless `force` is set.
 */
export function refreshArtifactReviewDraftSummaries(
  userId: string,
  serverId: string,
  options: { force?: boolean; minAgeMs?: number } = {},
): Promise<void> {
  const scopeKey = scopeKeyOf(userId, serverId);
  const existing = inFlightSummaries.get(scopeKey);
  if (existing) return existing;

  const source = artifactSource();
  if (!source.reviewDraftSummaries) {
    useArtifactDraftsStore.setState((state) => (
      state.scopeKey === scopeKey && state.settledScopeKey === scopeKey
        ? state
        : { ...state, scopeKey, summaries: [], hasMore: false, settledScopeKey: scopeKey }
    ));
    return Promise.resolve();
  }

  const now = currentTimeMs();
  if (!options.force) {
    const fetched = summaryFetchedAt.get(scopeKey);
    const minAge = options.minAgeMs;
    if (fetched !== undefined && (minAge === undefined || now - fetched < minAge)) {
      return Promise.resolve();
    }
    const failed = summaryFailedAt.get(scopeKey);
    if (failed !== undefined && now - failed < RETRY_AFTER_MS) {
      return Promise.resolve();
    }
  }

  const promise = source.reviewDraftSummaries().then(
    (answer) => {
      if (!isScopeStillCurrent(userId, serverId)) return;
      summaryFetchedAt.set(scopeKey, currentTimeMs());
      summaryFailedAt.delete(scopeKey);
      const nextSummaries = sortSummaries(answer.drafts);
      useArtifactDraftsStore.setState((state) => {
        const nextTitles = { ...state.titles };
        for (const s of nextSummaries) {
          nextTitles[titleCacheKeyOf(scopeKey, s.artifactId)] = s.title;
        }
        return {
          scopeKey,
          summaries: nextSummaries,
          hasMore: answer.hasMore,
          settledScopeKey: scopeKey,
          titles: nextTitles,
        };
      });
    },
    (error) => {
      if (!isScopeStillCurrent(userId, serverId)) return;
      if (isDefiniteAbsenceError(error)) {
        // Flag disabled or forbidden on this server: treat as empty and settled until server changes.
        summaryFetchedAt.set(scopeKey, currentTimeMs());
        useArtifactDraftsStore.setState((state) => ({
          ...state,
          scopeKey,
          summaries: [],
          hasMore: false,
          settledScopeKey: scopeKey,
        }));
        return;
      }
      summaryFailedAt.set(scopeKey, currentTimeMs());
      useArtifactDraftsStore.setState((state) => (
        state.settledScopeKey === scopeKey ? state : { ...state, settledScopeKey: scopeKey }
      ));
    },
  ).finally(() => {
    if (inFlightSummaries.get(scopeKey) === promise) inFlightSummaries.delete(scopeKey);
  });

  inFlightSummaries.set(scopeKey, promise);
  return promise;
}

/**
 * Keeps the per-server review draft summary store in sync when an open Artifact's review drafts
 * load or change (add, edit, remove, send, discard, submit).
 */
export function syncArtifactReviewDraftsForItem(
  userId: string | null,
  artifactId: ArtifactId,
  title: string,
  drafts: readonly ArtifactCommentDraft[],
): void {
  const serverId = useServerStore.getState().current?.id ?? null;
  if (!userId || !serverId) return;
  const scopeKey = scopeKeyOf(userId, serverId);
  let shouldBackfill = false;

  useArtifactDraftsStore.setState((state) => {
    const sameScope = state.scopeKey === scopeKey;
    const baseSummaries = sameScope ? state.summaries : [];
    const without = baseSummaries.filter((s) => s.artifactId !== artifactId);
    const nextTitles = { ...state.titles, [titleCacheKeyOf(scopeKey, artifactId)]: title };

    if (drafts.length === 0) {
      if (sameScope && state.hasMore && without.length < baseSummaries.length) {
        shouldBackfill = true;
      }
      return {
        ...state,
        scopeKey,
        summaries: without,
        titles: nextTitles,
      };
    }

    let newest = drafts[0]!;
    let newestMs = parseIsoMs(newest.updatedAt) ?? 0;
    for (let i = 1; i < drafts.length; i += 1) {
      const candidate = drafts[i]!;
      const ms = parseIsoMs(candidate.updatedAt) ?? 0;
      if (ms >= newestMs) {
        newest = candidate;
        newestMs = ms;
      }
    }

    const updated: ArtifactReviewDraftSummary = {
      artifactId,
      title,
      draftCount: drafts.length,
      latestBody: newest.body,
      latestHasImages: Boolean(newest.images && newest.images.length > 0),
      updatedAt: newest.updatedAt,
    };

    const merged = sortSummaries([...without, updated]);
    const overflow = merged.length > ARTIFACT_REVIEW_DRAFT_SUMMARIES_MAX;
    return {
      ...state,
      scopeKey,
      summaries: overflow ? merged.slice(0, ARTIFACT_REVIEW_DRAFT_SUMMARIES_MAX) : merged,
      hasMore: (sameScope && state.hasMore) || overflow,
      titles: nextTitles,
    };
  });

  if (shouldBackfill) {
    void refreshArtifactReviewDraftSummaries(userId, serverId, { force: true });
  }
}

function pumpTitleLookups(): void {
  while (activeTitleLookups < MAX_CONCURRENT_TITLE_LOOKUPS && titleQueue.length > 0) {
    const next = titleQueue.shift()!;
    activeTitleLookups += 1;
    const source = artifactSource();
    const read = source.details
      ? source.details({ id: next.artifactId, version: null })
      : source.viewer({ id: next.artifactId, version: null });
    void read.then(
      (result) => {
        titleFailedAt.delete(next.titleKey);
        const resolved = result.status === "ok" ? result.data.card.title : null;
        useArtifactDraftsStore.setState((state) => ({
          titles: { ...state.titles, [next.titleKey]: resolved },
        }));
      },
      (error) => {
        if (isDefiniteAbsenceError(error)) {
          titleFailedAt.delete(next.titleKey);
          useArtifactDraftsStore.setState((state) => ({
            titles: { ...state.titles, [next.titleKey]: null },
          }));
          return;
        }
        titleFailedAt.set(next.titleKey, next.askedAt);
      },
    ).finally(() => {
      inFlightTitles.delete(next.titleKey);
      activeTitleLookups = Math.max(0, activeTitleLookups - 1);
      pumpTitleLookups();
    });
  }
}

function ensureLocalArtifactTitles(scopeKey: string, artifactIds: readonly ArtifactId[]): void {
  const titles = useArtifactDraftsStore.getState().titles;
  const now = currentTimeMs();
  for (const artifactId of artifactIds) {
    const titleKey = titleCacheKeyOf(scopeKey, artifactId);
    if (titleKey in titles || inFlightTitles.has(titleKey)) continue;
    const seeded = artifactCardSeed({ id: artifactId, version: null })?.title;
    if (seeded !== undefined) {
      useArtifactDraftsStore.setState((state) => ({
        titles: { ...state.titles, [titleKey]: seeded },
      }));
      continue;
    }
    const failed = titleFailedAt.get(titleKey);
    if (failed !== undefined && now - failed < RETRY_AFTER_MS) continue;
    inFlightTitles.add(titleKey);
    titleQueue.push({ titleKey, scopeKey, artifactId, askedAt: now });
  }
  pumpTitleLookups();
}

/**
 * This server's Artifact drafts for the signed-in person (server review drafts + device-local
 * unsent comments, grouped one row per Artifact), newest first. Empty when Workspace Artifacts is
 * disabled or no one is signed in.
 */
export function useArtifactDraftsState(options: { refreshOnMount?: boolean } = {}): ArtifactDraftsView {
  const { refreshOnMount = false } = options;
  const enabled = useWorkspaceArtifactsEnabled();
  const userId = useSignedInPersonId();
  const serverId = useServerStore((s) => s.current?.id ?? null);
  const scopeKey = enabled && userId && serverId ? scopeKeyOf(userId, serverId) : null;

  const storeScopeKey = useArtifactDraftsStore((s) => s.scopeKey);
  const summaries = useArtifactDraftsStore((s) => s.summaries);
  const storeHasMore = useArtifactDraftsStore((s) => s.hasMore);
  const settledScopeKey = useArtifactDraftsStore((s) => s.settledScopeKey);
  const titles = useArtifactDraftsStore((s) => s.titles);

  const [localVersion, setLocalVersion] = useState(0);
  useEffect(() => subscribeArtifactLocalDrafts(() => setLocalVersion((n) => n + 1)), []);

  useEffect(() => {
    activeScopeKey = scopeKey;
    if (!enabled || !userId || !serverId) return;
    void refreshArtifactReviewDraftSummaries(userId, serverId, { force: refreshOnMount });
  }, [enabled, userId, serverId, scopeKey, refreshOnMount]);

  useEffect(() => {
    if (!enabled || !userId || !serverId) return;
    const refreshIfStale = () => {
      if (document.visibilityState === "hidden") return;
      void refreshArtifactReviewDraftSummaries(userId, serverId, { minAgeMs: FOCUS_REFRESH_MS });
    };
    window.addEventListener("focus", refreshIfStale);
    document.addEventListener("visibilitychange", refreshIfStale);
    return () => {
      window.removeEventListener("focus", refreshIfStale);
      document.removeEventListener("visibilitychange", refreshIfStale);
    };
  }, [enabled, userId, serverId]);

  const localDrafts = useMemo(
    () => (scopeKey && userId && serverId ? listArtifactLocalDraftsForServer(userId, serverId) : []),
    // localVersion invalidates when localStorage / pending local drafts change
    // oxlint-disable-next-line react/exhaustive-deps -- localVersion ticks on local draft mutations
    [scopeKey, userId, serverId, localVersion],
  );

  const serverSummaries = useMemo(
    () => (scopeKey && storeScopeKey === scopeKey ? summaries : []),
    [scopeKey, storeScopeKey, summaries],
  );

  const missingTitleIds = useMemo(() => {
    if (!scopeKey || localDrafts.length === 0) return [];
    const summaryIds = new Set(serverSummaries.map((s) => s.artifactId));
    const missing: ArtifactId[] = [];
    for (const local of localDrafts) {
      if (summaryIds.has(local.artifactId)) continue;
      const titleKey = titleCacheKeyOf(scopeKey, local.artifactId);
      if (titleKey in titles) continue;
      if (artifactCardSeed({ id: local.artifactId, version: null })?.title !== undefined) continue;
      missing.push(local.artifactId);
    }
    return missing;
  }, [scopeKey, localDrafts, serverSummaries, titles]);

  useEffect(() => {
    if (!scopeKey || missingTitleIds.length === 0) return;
    ensureLocalArtifactTitles(scopeKey, missingTitleIds);
  }, [scopeKey, missingTitleIds]);

  return useMemo<ArtifactDraftsView>(() => {
    if (!scopeKey) return EMPTY_VIEW;

    const localById = new Map(localDrafts.map((d) => [d.artifactId, d]));
    const entries: ArtifactDraftEntry[] = [];
    const seen = new Set<ArtifactId>();
    let allLocalTitlesSettled = true;

    for (const summary of serverSummaries) {
      seen.add(summary.artifactId);
      const local = localById.get(summary.artifactId);
      const serverMs = parseIsoMs(summary.updatedAt);
      const serverText = formatReviewDraftBodyPreview(summary.latestBody);
      const useLocalPreview = local !== undefined && (serverMs === null || local.savedAt >= serverMs);
      const content = useLocalPreview ? local.text : serverText;
      const hasImagesOnly = content.trim() === "" && (useLocalPreview ? local.hasImages : summary.latestHasImages);
      const updatedAt = local !== undefined
        ? (serverMs === null ? local.savedAt : Math.max(serverMs, local.savedAt))
        : serverMs;
      entries.push({
        key: `artifact:${summary.artifactId}`,
        artifactId: summary.artifactId,
        title: summary.title,
        content,
        draftCount: summary.draftCount + (local !== undefined ? 1 : 0),
        hasImagesOnly,
        updatedAt,
      });
    }

    for (const local of localDrafts) {
      if (seen.has(local.artifactId)) continue;
      const titleKey = titleCacheKeyOf(scopeKey, local.artifactId);
      const resolvedTitle = titleKey in titles
        ? titles[titleKey]
        : artifactCardSeed({ id: local.artifactId, version: null })?.title;
      if (resolvedTitle === undefined) {
        // Still resolving (or transient failure waiting for retry); omit until known.
        if (!titleFailedAt.has(titleKey)) allLocalTitlesSettled = false;
        continue;
      }
      if (resolvedTitle === null) continue;
      entries.push({
        key: `artifact:${local.artifactId}`,
        artifactId: local.artifactId,
        title: resolvedTitle,
        content: local.text,
        draftCount: 1,
        hasImagesOnly: local.text.trim() === "" && local.hasImages,
        updatedAt: local.savedAt,
      });
    }

    return {
      entries,
      hasMore: storeScopeKey === scopeKey && storeHasMore,
      settled: settledScopeKey === scopeKey && allLocalTitlesSettled,
    };
  }, [scopeKey, localDrafts, serverSummaries, titles, storeScopeKey, storeHasMore, settledScopeKey]);
}

/**
 * Opens an Artifact from the Drafts list with its comments panel open so the reader lands right
 * beside their pending review drafts or unsent comment box.
 */
export function openArtifactDraft(
  artifactId: ArtifactId,
  title: string,
  options: { triggerEl?: HTMLElement | null; navigate?: (path: string) => void; serverSlug?: string } = {},
): boolean {
  const opened = withArtifactTitleHint(artifactId, title, () => openObject(
    { kind: "artifact", artifactId, openComments: true },
    { from: "list", list: "artifacts", ...(options.triggerEl ? { triggerEl: options.triggerEl } : {}) },
  ));
  if (opened) return true;
  if (options.navigate && options.serverSlug) {
    options.navigate(`/s/${options.serverSlug}/artifacts/${encodeURIComponent(artifactId)}`);
    return true;
  }
  return false;
}

/** Clears cached summaries, titles and backoff timers (called on sign-out and in tests). */
export function resetArtifactDraftsStore(): void {
  activeScopeKey = null;
  inFlightSummaries.clear();
  summaryFetchedAt.clear();
  summaryFailedAt.clear();
  inFlightTitles.clear();
  titleFailedAt.clear();
  titleQueue.length = 0;
  activeTitleLookups = 0;
  useArtifactDraftsStore.setState(INITIAL_STATE);
}

onDraftsForgotten(() => {
  resetArtifactDraftsStore();
});
