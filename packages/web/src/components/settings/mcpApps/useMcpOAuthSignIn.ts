import type { ManagedMcpOAuthAppCompleteResponse, ManagedMcpOAuthAppCompletionInput, ManagedMcpOAuthAppStartResponse, ManagedMcpOAuthClientInput } from "@botiverse/raft-shared";
import { MANAGED_MCP_OAUTH_RESULT_CHANNEL } from "@botiverse/raft-shared";
import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import api from "../../../api/client";
import { mcpAppDetailSearch } from "../../../features/apps/useAppDetailAddress";
import { openInSystemBrowser } from "../../../features/objectWindows/systemBrowser";
import { useServerStore } from "../../../store/serverStore";
import { getDesktopBridge } from "../../../utils/desktopBridge";
import { isElectronDesktopShell, shareableWebOrigin, shareableWebUrl } from "../../../utils/desktopShell";
import { desktopMcpAuth, isMcpDesktopCompletionUnavailable, isMcpLaunchUrlRefused, isMcpLoopbackEnded, isMcpLoopbackTimeout, mcpLoopbackFailure, runDesktopMcpSignIn } from "./desktopMcpOAuth";
import type { DesktopMcpAuth } from "./desktopMcpOAuth";
import { McpOAuthUnsafeUrlError } from "./mcpAppApi";
import type { McpAccountKind, McpConnectionView, McpOAuthAttemptStatus, McpOAuthStartResponse } from "./mcpAppApi";
import type { McpOAuthBlocked } from "./mcpOAuthBlocked";

/** How often the attempt is polled when the result page's BroadcastChannel message does not arrive. */
export const MCP_OAUTH_POLL_INTERVAL_MS = 2_000;
/** An attempt expires on the server after 10 minutes; stop waiting then. */
export const MCP_OAUTH_WAIT_LIMIT_MS = 10 * 60_000;

export type McpOAuthStartBody =
  | {
    name: string;
    makeDefault: boolean;
    oauthClient?: ManagedMcpOAuthClientInput | null;
    /**
     * RFC 087 §7.1: `personal` signs in the person's own account (members, while the App lets them);
     * `shared` (the server's default when omitted) is the admins' account.
     */
    kind?: McpAccountKind;
    /**
     * Where the sign-in was started for (an Agent's Connect card): `agentId` is context only and
     * never grants. `agentIds` (RFC 087, Server flag on) are given the new account by the callback,
     * re-checked then.
     */
    intent?: { agentId?: string; agentIds?: string[]; actionCardMessageId?: string };
  }
  | {
    connectionId: string;
    oauthClient?: ManagedMcpOAuthClientInput | null;
    /** Must match the Connection's own kind: the server finds a personal Connection only with `personal`. */
    kind?: McpAccountKind;
  };

/**
 * The body that signs an existing Connection in again. A member's own (personal) Connection is
 * found only under `kind: "personal"`; a shared one keeps today's body (the server's default kind).
 */
export function reauthStartBody(
  connection: Pick<McpConnectionView, "id" | "ownerKind">,
  oauthClient?: ManagedMcpOAuthClientInput | null,
): McpOAuthStartBody {
  return {
    connectionId: connection.id,
    ...(oauthClient !== undefined ? { oauthClient } : {}),
    ...(connection.ownerKind === "personal" ? { kind: "personal" as const } : {}),
  };
}

/**
 * What a personal sign-in in the account model (#wg-apps-ux:#61) gave once it connected, as its attempt answers it
 * (`GET /mcp/oauth/attempts/:id` `result`; only its starter can read it): the Agents given the account and those not
 * given, with why. Null when it chose none (or a shared sign-in).
 */
export interface McpOAuthGiveResult {
  given?: string[];
  notGiven?: Array<{ agentId: string; reason: string }>;
}

/**
 * A sign-in started by the caller's own request (the account model's routes). In a browser it is called without
 * `appCompletion` and answers `authorizationUrl`; from Raft Desktop with it, and answers `launchUrl`, which the
 * desktop shell opens (PKCE, loopback: desktopMcpOAuth.ts).
 */
export type McpOAuthStartRequest = (appCompletion?: ManagedMcpOAuthAppCompletionInput) => Promise<{
  attemptId: string;
  connectionId?: string;
  authorizationUrl?: string;
  launchUrl?: string;
}>;

export type McpOAuthOutcome =
  | { kind: "connected"; connectionId: string | null; result?: McpOAuthGiveResult | null }
  /** The attempt failed, expired, or can no longer be read (gone, forbidden). */
  | { kind: "failed" | "expired" }
  /** The sign-in window was closed while the attempt was still pending. */
  | { kind: "closed" };

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * Only a web page may be loaded into the popup. It starts as a same-origin about:blank, so a
 * `javascript:` (or any other scheme) URL would run as Raft. The server only issues https URLs; this
 * is the client's own check. Plain http is allowed only for a loopback provider in local development.
 */
export function isSafeAuthorizationUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname));
  } catch {
    return false;
  }
}

/** A 4xx other than timeout/rate limit: asking again will not change the answer. */
function isTerminalStatusError(error: unknown): boolean {
  const status = (error as { response?: { status?: number } } | null)?.response?.status;
  return typeof status === "number" && status >= 400 && status < 500 && status !== 408 && status !== 429;
}

/**
 * The web app's page a sign-in started in Raft Desktop opens in the system browser: the App's details on the
 * Apps page, where its accounts are signed in, as a browser address (shareableWebOrigin: the web app's origin,
 * not app://raft). Every surface lands there: a Connect card or an Agent's drawer has no address of its own,
 * and this page's address is the main window's even for a card in a chat object window. Without a Server or
 * an App, this page.
 */
export function mcpOAuthBrowserUrl(appId: string, serverSlug: string | null): string {
  return appId ? mcpAppsBrowserUrl(serverSlug, mcpAppDetailSearch(appId)) : shareableWebUrl();
}

/**
 * Whether this Raft Desktop finishes an MCP sign-in itself (the shell's loopback, #proj-desktop:#63): a dialog that
 * asks things before the sign-in keeps its form then, and the hand-off to the web app (useMcpOAuthDesktopHandoff) is
 * only for a Desktop without it. False in a browser.
 */
export function mcpOAuthFinishesInDesktop(): boolean {
  return isElectronDesktopShell() && desktopMcpAuth(getDesktopBridge()?.auth ?? null) !== null;
}

/** The web app's Apps page (with `search`, e.g. an App's details) as a browser address; without a Server, this page. */
export function mcpAppsBrowserUrl(serverSlug: string | null, search = ""): string {
  return serverSlug ? `${shareableWebOrigin()}/s/${encodeURIComponent(serverSlug)}/apps${search}` : shareableWebUrl();
}

/**
 * Raft Desktop, where an MCP sign-in can't finish (McpOAuthBlocked `desktop`): a surface that asks for anything
 * before Sign in (a name, agents, a client) shows the hand-off in place of that form, so nothing typed is thrown
 * away. Its `webUrl` is the App's page in the web app (`appId` empty: the Apps page with `fallbackSearch`), `open`
 * hands it to the system browser, `blocked` is it for McpOAuthWaitingBanner. Null in a browser.
 */
export function useMcpOAuthDesktopHandoff(appId: string, fallbackSearch = ""): { webUrl: string; blocked: McpOAuthBlocked; open: () => void } | null {
  const serverSlug = useServerStore((state) => state.current?.slug ?? null);
  const desktop = isElectronDesktopShell();
  return useMemo(() => {
    if (!desktop) return null;
    const webUrl = appId ? mcpOAuthBrowserUrl(appId, serverSlug) : mcpAppsBrowserUrl(serverSlug, fallbackSearch);
    return { webUrl, blocked: { kind: "desktop", webUrl }, open: () => { openInSystemBrowser(webUrl); } };
  }, [appId, desktop, fallbackSearch, serverSlug]);
}

/**
 * A desktop sign-in's attempt `result` once it completed (the account model): what it gave whom. Undefined when the
 * read fails: the sign-in still connected, and the caller says only that.
 */
async function readAttemptResult(attemptId: string): Promise<McpOAuthGiveResult | null | undefined> {
  try {
    const { data } = await api.get<{ result?: McpOAuthGiveResult | null }>(`/mcp/oauth/attempts/${attemptId}`);
    return data.result;
  } catch {
    return undefined;
  }
}

function openBlankPopup(): Window | null {
  const popup = window.open("about:blank", "_blank");
  if (popup) popup.opener = null;
  return popup;
}

/** A desktop sign-in in flight (desktopMcpOAuth.ts): the shell's loopback attempt, to cancel it. */
interface DesktopMcpFlow {
  auth: DesktopMcpAuth;
  loopbackAttemptId: string | null;
  /** The browser came back and the completion is running: Cancel no longer stops it. */
  completing: boolean;
}

/**
 * Signs a Connection in with OAuth in a popup.
 *
 * In Raft Desktop with the shell's MCP loopback (`raftDesktop.auth.beginMcpLoopback`,
 * #proj-desktop:#63) the sign-in runs in the system browser and finishes here
 * (desktopMcpOAuth.ts): the start carries `appCompletion`, the shell opens the launch URL, and
 * once the browser comes back the completion connects the account; the outcome is reported as
 * for a popup. While it waits, `waiting` and `inBrowser` are true with nothing `blocked` (Cancel ends the
 * loopback; mcpOAuthWaitingMessage says to finish in the browser, or Cancel and sign in again). If the server does not finish desktop sign-ins (`managed_mcp_app_completion_unavailable`),
 * it falls back to the hand-off below.
 *
 * In Raft Desktop without that (an older shell) no popup is tried and nothing is started (McpOAuthBlocked `desktop`): `blocked` says
 * to sign in from the web app, and `openSignInPage` opens the App's page there in the system browser
 * (never window.open: Desktop opens Raft's own web addresses in the app). `prepare` still runs first,
 * so the App the add dialog makes is the page opened. The banner stays (waiting) until Cancel, so
 * Open in browser can be pressed again and the surface's own Cancel resets it.
 *
 * The popup is opened synchronously in the click (popup blockers allow only that), then pointed at
 * the authorization URL from `/connections/oauth/start`. If the browser blocked it, `blocked` is set
 * and `openSignInPage` opens it from a fresh click; blocked again, `blocked.again` says so and keeps
 * the address for another try. The result page posts on the managed-MCP
 * BroadcastChannel with its attemptId; if that message never arrives (another browser profile,
 * BroadcastChannel unavailable) the attempt is polled every 2 s for up to 10 minutes. Either way the
 * attempt's status from the server decides the outcome, not the message.
 *
 * Only the current attempt reports an outcome: a response for an attempt that was cancelled, timed
 * out or already decided is dropped. A 4xx on the attempt (deleted elsewhere, no longer allowed)
 * ends it as failed. Closing the popup ends the wait once the server says the attempt is still
 * pending. A result that arrives after the wait ended still reports `onLateResult`, so the caller
 * can re-read the Connections.
 */
export function useMcpOAuthSignIn({
  appId,
  onOutcome,
  onStartError,
  onLateResult,
}: {
  appId: string;
  onOutcome: (outcome: McpOAuthOutcome) => void;
  onStartError: (error: unknown) => void;
  onLateResult?: () => void;
}) {
  const serverSlug = useServerStore((state) => state.current?.slug ?? null);
  const [attemptId, setAttemptId] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [blocked, setBlocked] = useState<McpOAuthBlocked | null>(null);
  // The attempt responses are checked against, set synchronously (state lags a render behind).
  const attemptRef = useRef<string | null>(null);
  const popupRef = useRef<Window | null>(null);
  const pollInFlightRef = useRef(false);
  // Bumped by cancel, so a start request that returns afterwards is dropped.
  const startGenerationRef = useRef(0);
  // The desktop sign-in waiting for the browser or completing (null otherwise).
  const desktopFlowRef = useRef<DesktopMcpFlow | null>(null);
  const [desktopWaiting, setDesktopWaiting] = useState(false);

  const finish = useCallback((id: string) => {
    if (attemptRef.current !== id) return false;
    attemptRef.current = null;
    popupRef.current = null;
    setAttemptId(null);
    setBlocked(null);
    return true;
  }, []);

  /**
   * The desktop sign-in (desktopMcpOAuth.ts), reported like a popup's: connected, failed (declined
   * or failed in the browser), expired (the browser never came back), closed (the shell ended it
   * for a newer sign-in); a refused start or completion goes to onStartError with the server's
   * answer. The server not finishing desktop sign-ins falls back to Open in Browser. Cancel
   * (a newer generation) drops whatever it settles with; one that connected anyway reports
   * onLateResult, so the Connections are re-read.
   */
  // Not cancelled on unmount, on purpose: closing the surface while the browser is open must not
  // throw the sign-in away (the account still connects; another sign-in supersedes the shell's slot).
  const signInInDesktop = useCallback(async (
    mcpAuth: DesktopMcpAuth,
    generation: number,
    startRequest: (appCompletion: ManagedMcpOAuthAppCompletionInput) => Promise<ManagedMcpOAuthAppStartResponse>,
    webUrl: string,
    readResult: boolean,
  ) => {
    const current = () => generation === startGenerationRef.current;
    const flow: DesktopMcpFlow = { auth: mcpAuth, loopbackAttemptId: null, completing: false };
    desktopFlowRef.current = flow;
    try {
      let completed: ManagedMcpOAuthAppCompleteResponse;
      try {
        completed = await runDesktopMcpSignIn({
          auth: mcpAuth,
          start: startRequest,
          complete: async (mcpAttemptId, completion) => (await api.post<ManagedMcpOAuthAppCompleteResponse>(`/mcp/oauth/attempts/${mcpAttemptId}/complete`, completion)).data,
          onLoopback: (loopbackAttemptId) => {
            flow.loopbackAttemptId = loopbackAttemptId;
            // Cancelled while the loopback was arming: end it before the server is asked to start.
            if (!current()) throw new Error("oauth_cancelled");
          },
          onStarted: () => {
            if (!current()) throw new Error("oauth_cancelled");
            setStarting(false);
            setDesktopWaiting(true);
          },
          onCompleting: () => { flow.completing = true; },
        });
      } catch (error) {
        if (!current()) return;
        if (isMcpDesktopCompletionUnavailable(error)) {
          setBlocked({ kind: "desktop", webUrl });
          return;
        }
        // The shell would not open the server's launch URL (not this build's API origin): the
        // sign-in can still finish in the web app. The started attempt is replaced by the next one.
        if (isMcpLaunchUrlRefused(error)) {
          console.error("[mcp-oauth] the desktop refused the launch URL; falling back to Open in Browser");
          setDesktopWaiting(false);
          setBlocked({ kind: "desktop", webUrl });
          return;
        }
        if (mcpLoopbackFailure(error)) onOutcome({ kind: "failed" });
        else if (isMcpLoopbackTimeout(error)) onOutcome({ kind: "expired" });
        else if (isMcpLoopbackEnded(error)) onOutcome({ kind: "closed" });
        else onStartError(error);
        return;
      }
      if (!current()) {
        onLateResult?.();
        return;
      }
      // The account model: what the sign-in gave is its attempt's `result`, read now as in a browser.
      const result = readResult ? await readAttemptResult(completed.attemptId) : undefined;
      if (current()) onOutcome({ kind: "connected", connectionId: completed.connectionId, ...(result !== undefined ? { result } : {}) });
      else onLateResult?.();
    } finally {
      if (desktopFlowRef.current === flow) {
        desktopFlowRef.current = null;
        setDesktopWaiting(false);
      }
    }
  }, [onLateResult, onOutcome, onStartError]);

  /**
   * `prepare`: a step that runs first, between the click and the start request, and names the App
   * to sign in to (the add dialog makes the App there). The popup is still opened in the click,
   * before it; a failure in it closes the popup and is reported as a start error.
   */
  const begin = useCallback(async (body: McpOAuthStartBody | null, request: McpOAuthStartRequest | null, prepare?: () => Promise<string>) => {
    const desktop = isElectronDesktopShell();
    const mcpAuth = desktop ? desktopMcpAuth(getDesktopBridge()?.auth ?? null) : null;
    const popup = desktop ? null : openBlankPopup();
    const generation = ++startGenerationRef.current;
    setStarting(true);
    try {
      const targetAppId = prepare ? await prepare() : appId;
      if (generation !== startGenerationRef.current) {
        popup?.close();
        return;
      }
      if (desktop) {
        const webUrl = mcpOAuthBrowserUrl(targetAppId, serverSlug);
        if (mcpAuth) {
          // The same desktop sign-in for the older start (its body plus `appCompletion`) and the account model's
          // routes (the caller's request with `appCompletion`): both answer `launchUrl`.
          const startRequest = request
            ? async (appCompletion: ManagedMcpOAuthAppCompletionInput) => {
              const started = await request(appCompletion);
              return { attemptId: started.attemptId, connectionId: started.connectionId ?? "", launchUrl: started.launchUrl } as ManagedMcpOAuthAppStartResponse;
            }
            : async (appCompletion: ManagedMcpOAuthAppCompletionInput) => (await api.post<ManagedMcpOAuthAppStartResponse>(`/mcp/apps/${targetAppId}/connections/oauth/start`, { ...body, appCompletion })).data;
          await signInInDesktop(mcpAuth, generation, startRequest, webUrl, request !== null);
          return;
        }
        setBlocked({ kind: "desktop", webUrl });
        return;
      }
      // withCredentials: the response sets the HttpOnly cookie that binds this sign-in to this
      // browser; the provider's redirect back to the API callback must carry it.
      const data = request
        ? await request()
        : (await api.post<McpOAuthStartResponse>(`/mcp/apps/${targetAppId}/connections/oauth/start`, body, { withCredentials: true })).data;
      if (generation !== startGenerationRef.current) {
        popup?.close();
        return;
      }
      const authorizationUrl = data.authorizationUrl ?? "";
      if (!isSafeAuthorizationUrl(authorizationUrl)) throw new McpOAuthUnsafeUrlError();
      attemptRef.current = data.attemptId;
      popupRef.current = popup;
      if (popup) popup.location.href = authorizationUrl;
      // Blocked: a second window.open here is no longer in the click and would be blocked too.
      setBlocked(popup ? null : { kind: "popup", url: authorizationUrl, again: false });
      setAttemptId(data.attemptId);
    } catch (error) {
      popup?.close();
      if (generation === startGenerationRef.current) onStartError(error);
    } finally {
      if (generation === startGenerationRef.current) setStarting(false);
    }
  }, [appId, onStartError, serverSlug, signInInDesktop]);

  const start = useCallback((body: McpOAuthStartBody, prepare?: () => Promise<string>) => begin(body, null, prepare), [begin]);
  /** Starts with the caller's own request (the account model's create or sign-in), waiting the same way. */
  const startWith = useCallback((request: McpOAuthStartRequest) => begin(null, request), [begin]);

  /**
   * From the person's own click: in Raft Desktop the web app's page in the system browser (the sign-in
   * finishes there; the Connections here show it once re-read); in a browser the sign-in page it
   * blocked, saying so if it is blocked again.
   */
  const openSignInPage = useCallback(() => {
    if (!blocked) return;
    if (blocked.kind === "desktop") {
      openInSystemBrowser(blocked.webUrl);
      return;
    }
    const popup = openBlankPopup();
    if (!popup) {
      setBlocked({ ...blocked, again: true });
      return;
    }
    popup.location.href = blocked.url;
    popupRef.current = popup;
    setBlocked(null);
  }, [blocked]);

  const cancel = useCallback(() => {
    startGenerationRef.current += 1;
    setStarting(false);
    // A desktop sign-in still waiting for the browser: end the shell's loopback. One completing
    // goes on (the account may connect; onLateResult says so).
    const flow = desktopFlowRef.current;
    desktopFlowRef.current = null;
    setDesktopWaiting(false);
    if (flow?.loopbackAttemptId && !flow.completing) flow.auth.cancel(flow.loopbackAttemptId);
    const popup = popupRef.current;
    attemptRef.current = null;
    popupRef.current = null;
    setAttemptId(null);
    setBlocked(null);
    try {
      popup?.close();
    } catch {
      // Already gone.
    }
  }, []);

  const checkAttempt = useEffectEvent(async (id: string, source: "poll" | "message" | "closed") => {
    if (source === "poll" && pollInFlightRef.current) return;
    if (source === "poll") pollInFlightRef.current = true;
    try {
      const { data } = await api.get<{ attemptId: string; status: McpOAuthAttemptStatus; connectionId: string | null; result?: McpOAuthGiveResult | null }>(`/mcp/oauth/attempts/${id}`);
      // `finish` reports only for the current attempt: a cancelled, timed-out or decided one is dropped.
      if (data.status === "pending") {
        if (source === "closed" && finish(id)) onOutcome({ kind: "closed" });
        return;
      }
      if (!finish(id)) return;
      onOutcome(data.status === "connected"
        ? { kind: "connected", connectionId: data.connectionId ?? null, ...(data.result !== undefined ? { result: data.result } : {}) }
        : { kind: data.status });
    } catch (error) {
      if (isTerminalStatusError(error)) {
        if (finish(id)) onOutcome({ kind: "failed" });
      } else if (source === "closed") {
        if (finish(id)) onOutcome({ kind: "closed" });
      }
      // Otherwise a transient failure: the next poll asks again.
    } finally {
      if (source === "poll") pollInFlightRef.current = false;
    }
  });

  const tick = useEffectEvent((id: string) => {
    const popup = popupRef.current;
    let closed = false;
    try {
      closed = popup?.closed === true;
    } catch {
      closed = false;
    }
    if (closed) {
      popupRef.current = null;
      void checkAttempt(id, "closed");
      return;
    }
    void checkAttempt(id, "poll");
  });

  const giveUp = useEffectEvent((id: string) => {
    if (finish(id)) onOutcome({ kind: "expired" });
  });

  const handleChannelMessage = useEffectEvent((messageAttemptId: unknown) => {
    const current = attemptRef.current;
    if (current === null) {
      onLateResult?.();
      return;
    }
    // A result page from an older server carries no attemptId; ask about ours either way.
    if (messageAttemptId !== undefined && messageAttemptId !== current) return;
    void checkAttempt(current, "message");
  });

  // Listen while mounted, not only while waiting: a sign-in finished after Cancel (or after a
  // sign-in window looked closed) still refreshes the Connections.
  useEffect(() => {
    if (typeof BroadcastChannel === "undefined") return undefined;
    const channel = new BroadcastChannel(MANAGED_MCP_OAUTH_RESULT_CHANNEL);
    const handleMessage = (event: MessageEvent) => {
      const data = event.data as { type?: unknown; attemptId?: unknown } | null;
      if (data?.type !== MANAGED_MCP_OAUTH_RESULT_CHANNEL) return;
      handleChannelMessage(data.attemptId);
    };
    channel.addEventListener("message", handleMessage);
    return () => {
      channel.removeEventListener("message", handleMessage);
      channel.close();
    };
  }, []);

  useEffect(() => {
    if (attemptId === null) return undefined;
    const poll = window.setInterval(() => tick(attemptId), MCP_OAUTH_POLL_INTERVAL_MS);
    const limit = window.setTimeout(() => giveUp(attemptId), MCP_OAUTH_WAIT_LIMIT_MS);
    return () => {
      window.clearInterval(poll);
      window.clearTimeout(limit);
    };
  }, [attemptId]);

  return { start, startWith, cancel, openSignInPage, blocked, waiting: attemptId !== null || desktopWaiting || blocked?.kind === "desktop", inBrowser: desktopWaiting, starting };
}
