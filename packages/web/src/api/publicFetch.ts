import { deriveRuntimeEndpoints } from "../runtimeEndpoints";
import { resolveWebAppVersion } from "../utils/webAppVersion";

const COMPILED_API_ORIGIN = (import.meta.env.VITE_API_URL as string | undefined)?.replace(/\/$/, "") ?? "";
const CLIENT_VERSION = resolveWebAppVersion({
  VITE_APP_VERSION: import.meta.env.VITE_APP_VERSION as string | undefined,
  VITE_DEPLOYMENT_ENV: import.meta.env.VITE_DEPLOYMENT_ENV as string | undefined,
  VITE_COMMIT_SHA: import.meta.env.VITE_COMMIT_SHA as string | undefined,
});

/**
 * Resolve an `/api/…` path against the runtime API base URL without pulling
 * axios, `api/client.ts`, auth/server stores, or socket.io into a public route.
 */
export function publicApiUrl(path: string): string {
  const { apiBase } = deriveRuntimeEndpoints(COMPILED_API_ORIGIN, "");
  return `${apiBase}${path.replace(/^\/api(?=\/)/, "")}`;
}

/**
 * Standard request headers for unauthenticated public API calls.
 * Never attaches Authorization, credentials, or X-Server-Id.
 */
export function publicApiHeaders(accept: string): Record<string, string> {
  const headers: Record<string, string> = { Accept: accept };
  if (CLIENT_VERSION) headers["X-Raft-Client-Version"] = CLIENT_VERSION;
  return headers;
}
