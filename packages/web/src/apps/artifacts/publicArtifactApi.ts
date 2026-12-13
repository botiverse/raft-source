import {
  artifactFileType,
  artifactLinkId,
  artifactPublicPaths,
  showableRefusalSentence,
} from "@botiverse/raft-shared";
import type {
  ArtifactId,
  ArtifactPublicFrame,
  ArtifactPublicLinks,
  ArtifactPublicMeta,
  ArtifactPublicView,
} from "@botiverse/raft-shared";

import { publicApiHeaders, publicApiUrl } from "../../api/publicFetch";
import type { ArtifactApiError } from "./artifactApi";

/**
 * Signed-out public Artifact API routes (`/api/public/artifacts/*`), backed by
 * plain `fetch` so anonymous canonical Artifact pages never pull axios,
 * `api/client.ts`, auth/server stores, or socket.io into their boot bundle.
 *
 * These routes read no Authorization, cookie, or X-Server-Id and set none.
 */

export const BOOT_PUBLIC_ARTIFACT_GLOBAL = "__raftBootPublicArtifact";

export interface BootPublicArtifactFetch {
  /** The raw `:id` segment from `/artifacts/<id>` (short link id or `pt_<uuid>`). */
  rawId: string;
  /** The full request URL that was started in the inline boot script. */
  url: string;
  /** The in-flight fetch Response promise. */
  promise: Promise<Response>;
}

function publicApiError(status: number, data: unknown): ArtifactApiError {
  const record = data && typeof data === "object" && !Array.isArray(data)
    ? (data as { code?: unknown; details?: unknown; error?: unknown })
    : undefined;
  const code = record && typeof record.code === "string"
    ? record.code
    : status === 429
      ? "RATE_LIMITED"
      : "HTTP_ERROR";
  const answer: ArtifactApiError = { status, code };
  const sentence = status >= 400 && status < 500 ? showableRefusalSentence(record?.error) : null;
  if (sentence) answer.sentence = sentence;
  if (record && typeof record.details === "object" && record.details !== null) {
    answer.details = record.details as ArtifactApiError["details"];
  }
  return answer;
}

async function parseErrorResponse(response: Response): Promise<ArtifactApiError> {
  let data: unknown;
  try {
    data = await response.json();
  } catch {
    data = undefined;
  }
  return publicApiError(response.status, data);
}

function takeBootPublicArtifactFetch(id: ArtifactId): Promise<Response> | null {
  if (typeof window === "undefined") return null;
  const bag = window as unknown as Record<string, BootPublicArtifactFetch | undefined>;
  const pending = bag[BOOT_PUBLIC_ARTIFACT_GLOBAL];
  if (!pending) return null;
  const shortId = artifactLinkId(id);
  if (pending.rawId !== id && pending.rawId !== shortId) return null;
  delete bag[BOOT_PUBLIC_ARTIFACT_GLOBAL];
  return pending.promise;
}

async function fetchJson<T>(method: "GET" | "POST", path: string, prefetched?: Promise<Response> | null): Promise<T> {
  let response: Response;
  if (prefetched) {
    try {
      response = await prefetched;
    } catch {
      response = await fetch(publicApiUrl(path), {
        method,
        credentials: "omit",
        headers: publicApiHeaders("application/json, text/plain, */*"),
      });
    }
  } else {
    response = await fetch(publicApiUrl(path), {
      method,
      credentials: "omit",
      headers: publicApiHeaders("application/json, text/plain, */*"),
    });
  }
  if (!response.ok) throw await parseErrorResponse(response);
  return (await response.json()) as T;
}

/**
 * The signed-out public view (public Artifacts v1): what the page shows, or
 * the one 404 for every failure. Consumes any matching boot-script prefetch once.
 */
export function publicArtifactView(id: ArtifactId): Promise<ArtifactPublicView> {
  const prefetched = takeBootPublicArtifactFetch(id);
  return fetchJson<ArtifactPublicView>("GET", artifactPublicPaths.view(id), prefetched);
}

/**
 * Where the public page loads the current version on the content origin: a
 * one-time ticket, asked on every mount (no body: the route reads none).
 */
export function publicArtifactFrame(id: ArtifactId): Promise<ArtifactPublicFrame> {
  return fetchJson<ArtifactPublicFrame>("POST", artifactPublicPaths.frame(id));
}

/**
 * The current version's links to other Artifacts, as a signed-out visitor may see their targets.
 */
export function publicArtifactLinks(id: ArtifactId): Promise<ArtifactPublicLinks> {
  return fetchJson<ArtifactPublicLinks>("GET", artifactPublicPaths.links(id));
}

/**
 * The current version's entry file and its files' sizes.
 */
export function publicArtifactMeta(id: ArtifactId): Promise<ArtifactPublicMeta> {
  return fetchJson<ArtifactPublicMeta>("GET", artifactPublicPaths.meta(id));
}

/**
 * How a signed-out visitor reads a file of a public Artifact's current version, for what Raft
 * draws itself: the public file route, as is.
 */
export const publicArtifactFileReader = {
  async readText(file: { id: ArtifactId; path: string }): Promise<string> {
    const response = await fetch(publicApiUrl(artifactPublicPaths.file(file.id, file.path)), {
      method: "GET",
      credentials: "omit",
      headers: publicApiHeaders("text/plain, */*"),
    });
    if (!response.ok) throw await parseErrorResponse(response);
    return response.text();
  },
  async readBytes(file: { id: ArtifactId; path: string }): Promise<Blob> {
    const response = await fetch(publicApiUrl(artifactPublicPaths.file(file.id, file.path)), {
      method: "GET",
      credentials: "omit",
      headers: publicApiHeaders("*/*"),
    });
    if (!response.ok) throw await parseErrorResponse(response);
    const bytes = await response.blob();
    return new Blob([bytes], { type: artifactFileType(file.path).contentType });
  },
};
