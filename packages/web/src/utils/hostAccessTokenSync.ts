import { parseArtifactId } from "@botiverse/raft-shared";

export const HOST_ACCESS_TOKEN_UPDATED_EVENT = "raft:host-access-token-updated";
export const HOST_ACCESS_TOKEN_BINDING_STORAGE_KEY = "slock_host_auth_binding";

export type HostAccessTokenSurface =
  | "computers"
  | "billing"
  | "marketplace"
  | "administration"
  | "agent"
  | "artifact";

const ARTIFACT_VERSION_SEGMENT = /^[1-9]\d{0,8}$/;
const CANONICAL_ARTIFACT_VIEWER_PATH = /^\/artifacts\/([^/]+)(?:\/v\/([^/]+))?$/;
const SERVER_ARTIFACT_VIEWER_PATH = /^\/s\/[^/]+\/artifacts\/([^/]+)(?:\/v\/([^/]+))?$/;

export interface HostAccessTokenEventDetail {
  accountId: string;
  serverId: string;
  sessionGeneration: number;
  webViewGeneration: number;
  sequence: number;
}

export type HostAccessTokenBinding = Pick<
  HostAccessTokenEventDetail,
  "accountId" | "serverId" | "sessionGeneration" | "webViewGeneration"
>;

export interface HostAccessTokenContext {
  hostShell: boolean;
  surface: HostAccessTokenSurface | null;
  accountId: string | null;
  serverId: string | null;
  /** False when running inside an iframe (`window.top !== window`); omitted defaults to true. */
  topWindow?: boolean;
}

type PendingUpdate = {
  detail: HostAccessTokenEventDetail;
  accessToken: string;
  contextKey: string;
};

const NON_NEGATIVE_INTEGER_FIELDS = [
  "sessionGeneration",
  "webViewGeneration",
  "sequence",
] as const;
const EVENT_DETAIL_FIELDS = new Set([
  "accountId",
  "serverId",
  ...NON_NEGATIVE_INTEGER_FIELDS,
]);
const BINDING_FIELDS = new Set([
  "accountId",
  "serverId",
  "sessionGeneration",
  "webViewGeneration",
]);

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export function parseHostAccessTokenEventDetail(
  value: unknown,
): HostAccessTokenEventDetail | null {
  if (typeof value !== "object" || value === null) return null;
  const detail = value as Record<string, unknown>;
  if (Object.keys(detail).some((field) => !EVENT_DETAIL_FIELDS.has(field))) return null;
  if (!nonEmptyString(detail.accountId) || !nonEmptyString(detail.serverId)) return null;
  for (const field of NON_NEGATIVE_INTEGER_FIELDS) {
    if (!Number.isSafeInteger(detail[field]) || Number(detail[field]) < 0) return null;
  }
  return {
    accountId: detail.accountId,
    serverId: detail.serverId,
    sessionGeneration: Number(detail.sessionGeneration),
    webViewGeneration: Number(detail.webViewGeneration),
    sequence: Number(detail.sequence),
  };
}

export function parseHostAccessTokenBinding(value: unknown): HostAccessTokenBinding | null {
  if (typeof value !== "object" || value === null) return null;
  const binding = value as Record<string, unknown>;
  if (Object.keys(binding).some((field) => !BINDING_FIELDS.has(field))) return null;
  if (
    !nonEmptyString(binding.accountId)
    || !nonEmptyString(binding.serverId)
    || !Number.isSafeInteger(binding.sessionGeneration)
    || Number(binding.sessionGeneration) < 0
    || !Number.isSafeInteger(binding.webViewGeneration)
    || Number(binding.webViewGeneration) < 0
  ) {
    return null;
  }
  return {
    accountId: binding.accountId,
    serverId: binding.serverId,
    sessionGeneration: Number(binding.sessionGeneration),
    webViewGeneration: Number(binding.webViewGeneration),
  };
}

export function parseHostAccessTokenBindingStorage(raw: string | null): HostAccessTokenBinding | null {
  if (raw === null) return null;
  try {
    return parseHostAccessTokenBinding(JSON.parse(raw));
  } catch {
    return null;
  }
}

function contextKey(context: HostAccessTokenContext): string | null {
  if (
    !context.hostShell
    || context.topWindow === false
    || context.surface === null
    || context.accountId === null
    || context.serverId === null
  ) {
    return null;
  }
  return `${context.surface}\u0000${context.accountId}\u0000${context.serverId}`;
}

function isValidArtifactViewerSegments(rawId: string, rawVersion: string | undefined): boolean {
  let id: string;
  try {
    id = decodeURIComponent(rawId);
  } catch {
    return false;
  }
  if (parseArtifactId(id) === null) return false;
  if (rawVersion !== undefined && !ARTIFACT_VERSION_SEGMENT.test(rawVersion)) return false;
  return true;
}

/**
 * True only for the server-less canonical Artifact viewer route (`/artifacts/:id`
 * and `/artifacts/:id/v/:n` with a valid Artifact id and version). Excludes the
 * list route (`/artifacts`) and mobile's warm-slot placeholder (`/artifacts/raft-app-warm`).
 */
export function isCanonicalArtifactViewerPathname(pathname: string): boolean {
  const normalized = pathname.replace(/\/+$/, "") || "/";
  const match = CANONICAL_ARTIFACT_VIEWER_PATH.exec(normalized);
  return match !== null && isValidArtifactViewerSegments(match[1]!, match[2]);
}

/**
 * Resolves the live serverId used for host access-token binding validation.
 *
 * Server-scoped pages (`/s/:slug/...`) require `useServerStore.current.id` to
 * match the host binding so navigating to another server fails closed. The
 * canonical `/artifacts/:id` viewer carries no server in its URL (mobile opens
 * it for same-server, joint-channel, cross-server, and public Artifacts where
 * `current` may be null or another server), so it uses the latched document-start
 * binding's `serverId` while still enforcing exact account/generation/sequence
 * fences.
 */
export function resolveHostAccessTokenServerId(
  pathname: string,
  currentServerId: string | null,
  expectedBinding: HostAccessTokenBinding | null,
): string | null {
  if (isCanonicalArtifactViewerPathname(pathname)) {
    return expectedBinding?.serverId ?? null;
  }
  return currentServerId;
}

export function hostAccessTokenSurfaceForPathname(
  pathname: string,
): HostAccessTokenSurface | null {
  const normalized = pathname.replace(/\/+$/, "") || "/";
  if (/^(?:\/s\/[^/]+)?\/computers$/.test(normalized)) return "computers";
  // The Apps page (#proj-apps task #22) holds what Settings › Applications did.
  if (/^(?:\/s\/[^/]+)?\/apps$/.test(normalized)) return "marketplace";
  // The agent page (/agent/:agentId) hosts the native Apps entry; its
  // activity-only page (/agent/:agentId/activity) is the app's Activity tab.
  if (/^(?:\/s\/[^/]+)?\/agent\/[^/]+(?:\/activity)?$/.test(normalized)) return "agent";
  // App-origin Artifact viewer routes only (#triage:#756); list pages,
  // warm-slot placeholders, content origins, and embed routes stay excluded.
  if (isCanonicalArtifactViewerPathname(normalized)) return "artifact";
  const serverArtifactMatch = SERVER_ARTIFACT_VIEWER_PATH.exec(normalized);
  if (serverArtifactMatch !== null && isValidArtifactViewerSegments(serverArtifactMatch[1]!, serverArtifactMatch[2])) {
    return "artifact";
  }
  const match = /^(?:\/s\/[^/]+)?\/settings\/(billing|applications|integrations|administration)$/.exec(normalized);
  if (!match) return null;
  if (match[1] === "billing") return "billing";
  if (match[1] === "applications" || match[1] === "integrations") return "marketplace";
  return "administration";
}

function accessTokenClaims(accessToken: string | null): { sub?: unknown; type?: unknown; exp?: unknown } | null {
  if (!accessToken) return null;
  const payload = accessToken.split(".")[1];
  if (!payload) return null;
  try {
    const normalized = payload.replace(/-/g, "+").replace(/_/g, "/");
    const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, "=");
    return JSON.parse(globalThis.atob(padded)) as { sub?: unknown; type?: unknown; exp?: unknown };
  } catch {
    return null;
  }
}

export function accessTokenSubject(accessToken: string | null): string | null {
  const claims = accessTokenClaims(accessToken);
  return claims?.type === "access" && nonEmptyString(claims.sub) ? claims.sub : null;
}

/**
 * Whether an access token's own `exp` says it has expired (or will within
 * `skewMs`). Unsigned read, used only to pick refresh-first over a request
 * that would 401; a token without a readable `exp` counts as not expired.
 */
export function isAccessTokenExpired(accessToken: string | null, nowMs: number, skewMs = 30_000): boolean {
  const exp = accessTokenClaims(accessToken)?.exp;
  return typeof exp === "number" && Number.isFinite(exp) && exp * 1000 - skewMs <= nowMs;
}

/**
 * One document-level owner for native-host access-token rotations.
 *
 * The host injects the expected session/WebView binding at document start; this
 * listener latches it and never lets an event establish or retarget that trust.
 * The event carries only fence metadata. After exact binding validation, the
 * token itself is reread from current-origin storage. Rapid events coalesce into
 * one scheduled commit, and every commit revalidates the live account/server
 * context so logout, server switch, navigation, and page disposal fail closed.
 */
export function createHostAccessTokenSync(params: {
  eventTarget: EventTarget;
  expectedBinding: HostAccessTokenBinding | null;
  readContext: () => HostAccessTokenContext;
  readAccessToken: () => string | null;
  commitAccessOnlyToken: (accessToken: string) => void;
  schedule?: (task: () => void) => void;
}) {
  const schedule = params.schedule ?? queueMicrotask;
  const expectedBinding = params.expectedBinding === null ? null : { ...params.expectedBinding };
  let lastSequence = -1;
  let pending: PendingUpdate | null = null;
  let scheduled = false;
  let closed = false;

  const flush = () => {
    scheduled = false;
    const update = pending;
    pending = null;
    if (closed || update === null) return;

    const liveContext = params.readContext();
    if (contextKey(liveContext) !== update.contextKey) return;
    if (
      liveContext.accountId !== update.detail.accountId
      || liveContext.serverId !== update.detail.serverId
    ) {
      return;
    }
    params.commitAccessOnlyToken(update.accessToken);
  };

  const handleTokenUpdate = (event: Event) => {
    if (closed) return;
    const detail = parseHostAccessTokenEventDetail((event as CustomEvent<unknown>).detail);
    if (detail === null) return;
    if (
      expectedBinding === null
      || detail.accountId !== expectedBinding.accountId
      || detail.serverId !== expectedBinding.serverId
      || detail.sessionGeneration !== expectedBinding.sessionGeneration
      || detail.webViewGeneration !== expectedBinding.webViewGeneration
      || detail.sequence <= lastSequence
    ) {
      return;
    }

    const liveContext = params.readContext();
    const key = contextKey(liveContext);
    if (
      key === null
      || liveContext.accountId !== detail.accountId
      || liveContext.serverId !== detail.serverId
    ) {
      return;
    }
    const accessToken = params.readAccessToken();
    if (!nonEmptyString(accessToken)) return;

    lastSequence = detail.sequence;
    pending = { detail, accessToken, contextKey: key };
    if (scheduled) return;
    scheduled = true;
    schedule(flush);
  };

  const close = () => {
    if (closed) return;
    closed = true;
    pending = null;
    params.eventTarget.removeEventListener(HOST_ACCESS_TOKEN_UPDATED_EVENT, handleTokenUpdate);
    params.eventTarget.removeEventListener("pagehide", close);
  };

  params.eventTarget.addEventListener(HOST_ACCESS_TOKEN_UPDATED_EVENT, handleTokenUpdate);
  params.eventTarget.addEventListener("pagehide", close, { once: true });

  return { close };
}

function isTopBrowserWindow(win: Window): boolean {
  try {
    return win.top === undefined || win.top === win;
  } catch {
    return false;
  }
}

export function installWindowHostAccessTokenSync(params: {
  readHostShell: () => boolean;
  readAccountId: () => string | null;
  readCurrentServerId: () => string | null;
  readAccessToken: () => string | null;
  commitAccessOnlyToken: (accessToken: string) => void;
}) {
  if (typeof window === "undefined") return null;
  let rawBinding: string | null = null;
  try {
    rawBinding = localStorage.getItem(HOST_ACCESS_TOKEN_BINDING_STORAGE_KEY);
  } catch {
    rawBinding = null;
  }
  const expectedBinding = parseHostAccessTokenBindingStorage(rawBinding);
  return createHostAccessTokenSync({
    eventTarget: window,
    expectedBinding,
    readContext: () => {
      const pathname = window.location.pathname;
      return {
        hostShell: params.readHostShell(),
        surface: hostAccessTokenSurfaceForPathname(pathname),
        accountId: params.readAccountId(),
        serverId: resolveHostAccessTokenServerId(pathname, params.readCurrentServerId(), expectedBinding),
        topWindow: isTopBrowserWindow(window),
      };
    },
    readAccessToken: params.readAccessToken,
    commitAccessOnlyToken: params.commitAccessOnlyToken,
  });
}
