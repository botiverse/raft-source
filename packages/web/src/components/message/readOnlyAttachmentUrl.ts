/**
 * Resolve the direct signed URL via `?format=url` first so fetching bytes from
 * a cross-origin media host (`raft-media`) sends the real App `Origin` rather
 * than `Origin: null` from a double cross-origin 302 redirect (Phase 2b).
 * Falls back to the original redirect/stream `fetch(url)` on local-disk,
 * self-hosted S3/MinIO, custom storage hosts, or older servers.
 */
function appendFormatUrlQuery(rawUrl: string): string {
  const sep = rawUrl.includes("?") ? "&" : "?";
  return `${rawUrl}${sep}format=url`;
}

export function isAllowedDirectAttachmentUrl(candidate: string, apiUrl: string): boolean {
  try {
    const parsed = new URL(candidate);
    if (parsed.username || parsed.password) return false;
    const apiOrigin = new URL(apiUrl, typeof window !== "undefined" ? window.location.origin : "https://raft.invalid").origin;
    if (parsed.origin === apiOrigin) return true;
    if (parsed.protocol !== "https:" || parsed.port !== "") return false;
    const host = parsed.hostname.toLowerCase();
    return host === "media.raftusercontent.com" || host === "media-staging.raftusercontent.com";
  } catch {
    return false;
  }
}

export async function fetchReadOnlyTextResponse(url: string): Promise<Response | null> {
  const resolveResponse = await fetch(appendFormatUrlQuery(url), {
    credentials: "omit",
    headers: { Accept: "application/json" },
  });
  if (!resolveResponse.ok) return null;
  const contentType = resolveResponse.headers.get("content-type")?.toLowerCase() ?? "";
  if (!contentType.includes("application/json")) {
    // Older server without `?format=url` support: already streamed the file bytes.
    return resolveResponse;
  }
  const cloned = resolveResponse.clone();
  const payload = await resolveResponse.json().catch(() => null) as { kind?: unknown; url?: unknown } | null;
  if (payload?.kind !== "public_attachment_url") {
    // User-uploaded .json file returned directly by an older server: treat as text bytes, never follow `url`.
    return cloned;
  }
  if (typeof payload.url === "string" && payload.url.length > 0 && isAllowedDirectAttachmentUrl(payload.url, url)) {
    const direct = await fetch(payload.url, { credentials: "omit" });
    return direct.ok ? direct : null;
  }
  // Local-disk storage (`url: null`) or non-allowlisted storage host (e.g.
  // self-hosted AWS S3 / MinIO, custom media domain, or presigned R2 URL):
  // fall back to the original redirect/stream fetch(url) path so previews stay
  // working while never letting a JSON payload steer fetch to an arbitrary host.
  const fallback = await fetch(url, { credentials: "omit" });
  return fallback.ok ? fallback : null;
}
