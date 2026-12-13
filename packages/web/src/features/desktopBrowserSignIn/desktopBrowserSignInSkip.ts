import { appendOAuthAuthorizationParams } from "@botiverse/raft-shared";

import api from "../../api/client";
import type { LoginClientSummary } from "../login-with-raft/loginClientSummary";
import type { DesktopBrowserSignInRequest } from "./desktopBrowserSignInRequest";

/** One Server's lookup of the requested App, as the host got it before showing anything. */
export interface SignInLookup {
  serverId: string;
  client: Pick<LoginClientSummary, "name" | "returnUrl" | "returnUrls" | "availability" | "loginMode" | "scopeValidation" | "consent">;
}

/** Where a sign-in the person already consented to goes without the sheet: the account, or one Server. */
export type SignInSkipTarget =
  | { mode: "account"; name: string }
  | { mode: "server"; serverId: string; name: string };

/** The App asked Raft to confirm again (OIDC `prompt`): the sheet is shown whatever was consented before. */
function asksToConfirmAgain(params: URLSearchParams): boolean {
  const prompt = (params.get("prompt") ?? "").split(/\s+/);
  return prompt.includes("consent") || prompt.includes("login");
}

function isReady(lookup: SignInLookup): boolean {
  return lookup.client.availability === undefined || lookup.client.availability === "ready";
}

/** The Servers the request names (`server=`, by id or slug), or null where it names none. */
function hintedServerIds(params: URLSearchParams, servers: readonly { id: string; slug: string }[]): string[] | null {
  const hint = params.get("server") || "";
  return hint ? servers.filter((server) => server.id === hint || server.slug === hint).map((server) => server.id) : null;
}

/** Ready there, registered with the request's own return address, its scopes allowed, and consented to all of them. */
function consentCovers(lookup: SignInLookup, returnUrl: string): boolean {
  const { client } = lookup;
  return client.returnUrl === returnUrl
    && isReady(lookup)
    && client.scopeValidation?.allowed !== false
    && client.consent?.granted === true
    && client.consent.coversRequested === true;
}

/**
 * Whether the host may approve this request without showing the sheet, and
 * where (#proj-workspace:#357): the person already consented to this App, for
 * every scope it asks now, where the sheet would sign them in. Anything less
 * certain shows the sheet, which asks as before:
 * - the App asked to confirm again (`prompt=consent` or `prompt=login`);
 * - an account-mode App: its account consent covers the request, and the
 *   request names no Server (the server refuses a Server-scoped issuer there);
 * - a server-mode App: on the Server the request names (`server=`), else on
 *   the conversation's Server when the App is ready there (the Server the sheet
 *   would pick first); only when the App is not ready on the conversation's
 *   Server, the one Server where the consent covers it, if there is exactly one.
 * The server checks the consent again when the code is asked for
 * (`confirmSkipped`), so this decides only whether the person is asked.
 */
export function signInSkipTarget(
  request: Pick<DesktopBrowserSignInRequest, "setupSearch" | "returnUrl">,
  lookups: readonly SignInLookup[],
  servers: readonly { id: string; slug: string }[],
  preferredServerId: string | null,
): SignInSkipTarget | null {
  const params = new URLSearchParams(request.setupSearch);
  if (asksToConfirmAgain(params)) return null;
  const hint = params.get("server") || "";
  const registered = lookups.filter((lookup) => lookup.client.returnUrl === request.returnUrl);
  if (registered.length === 0) return null;

  if (registered.some((lookup) => lookup.client.loginMode === "account")) {
    if (hint) return null;
    const covered = registered.find((lookup) => lookup.client.loginMode === "account" && consentCovers(lookup, request.returnUrl));
    return covered ? { mode: "account", name: covered.client.name } : null;
  }

  const hinted = hintedServerIds(params, servers);
  const candidates = hinted ? registered.filter((lookup) => hinted.includes(lookup.serverId)) : registered;
  const preferred = candidates.find((lookup) => lookup.serverId === preferredServerId);
  if (preferred && isReady(preferred)) {
    return consentCovers(preferred, request.returnUrl) ? { mode: "server", serverId: preferred.serverId, name: preferred.client.name } : null;
  }
  const covered = candidates.filter((lookup) => consentCovers(lookup, request.returnUrl));
  return covered.length === 1 ? { mode: "server", serverId: covered[0]!.serverId, name: covered[0]!.client.name } : null;
}

/**
 * The Server whose lookup is asked for first (lookUpSignInAppFirst), as the one signInSkipTarget would decide on: the
 * one the request names (`server=`), else the conversation's (`preferredServerId`). Null (only every Server's lookups
 * decide): it names more than one, or the conversation's Server is none of the person's.
 */
export function firstSignInLookupServer(
  request: Pick<DesktopBrowserSignInRequest, "setupSearch">,
  servers: readonly { id: string; slug: string }[],
  preferredServerId: string | null,
): string | null {
  const hinted = hintedServerIds(new URLSearchParams(request.setupSearch), servers);
  if (hinted && hinted.length === 1) return hinted[0]!;
  if (hinted && hinted.length > 1) return null;
  return preferredServerId && servers.some((server) => server.id === preferredServerId) ? preferredServerId : null;
}

/**
 * Whether this one Server's lookup gives the decision every Server's would: signInSkipTarget and
 * isRegisteredReturnAddress over `[lookup]` answer as over all of them, so the others need not be asked. An App's
 * name, return address and login mode are the App's own, the same in every Server's answer that has one (the server
 * reads them from the App, not the Server); its availability and a Server-mode consent are the Server's. So:
 * - it must be registered with the request's return address (a real lookup says so, and the request is then never
 *   refused);
 * - the App asks to confirm again: the sheet, wherever it is ready;
 * - account mode: a request naming a Server shows the sheet; else this lookup's covering consent approves it with the
 *   account (one that does not cover it may be only not ready here: the others decide);
 * - Server mode, naming a Server: this is the one Server it names (only its lookup is a candidate), or it names none
 *   of the person's (no candidate: the sheet);
 * - Server mode, naming none: this is the conversation's Server and the App is ready there (it is then the only one
 *   that decides; elsewhere it takes the one Server whose consent covers it, which needs every lookup).
 */
export function signInDecidedBy(
  request: Pick<DesktopBrowserSignInRequest, "setupSearch" | "returnUrl">,
  lookup: SignInLookup,
  servers: readonly { id: string; slug: string }[],
  preferredServerId: string | null,
): boolean {
  if (lookup.client.returnUrl !== request.returnUrl) return false;
  const params = new URLSearchParams(request.setupSearch);
  if (asksToConfirmAgain(params)) return true;
  const hinted = hintedServerIds(params, servers);
  if (lookup.client.loginMode === "account") return hinted !== null || consentCovers(lookup, request.returnUrl);
  if (hinted) return hinted.length === 0 || (hinted.length === 1 && hinted[0] === lookup.serverId);
  return lookup.serverId === preferredServerId && isReady(lookup);
}

/**
 * Approves the request with `confirmSkipped: true`, the body the setup page
 * sends otherwise. The address to hand the shell (the App's return address
 * with the code and its `state`), or null for any refusal or failure: 409
 * `consent_required` (the consent no longer covers it), "Verify it's you"
 * needed, the App no longer open there, or anything else. The host then shows
 * the sheet, which asks and words each case as it always has.
 */
export async function approveWithoutConfirm(
  request: Pick<DesktopBrowserSignInRequest, "setupSearch" | "clientId" | "returnUrl" | "scope">,
  target: SignInSkipTarget,
): Promise<string | null> {
  const params = new URLSearchParams(request.setupSearch);
  const oidc = params.get("flow") === "oidc";
  const body = {
    clientId: request.clientId,
    ...(target.mode === "server" ? { serverId: target.serverId } : {}),
    returnUrl: request.returnUrl,
    scopes: request.scope.split(" "),
    ...(oidc ? {
      oidc: true,
      nonce: params.get("nonce") || undefined,
      codeChallenge: params.get("code_challenge") || undefined,
      codeChallengeMethod: params.get("code_challenge_method") || undefined,
      ...(target.mode === "server" ? { server: params.get("server") || undefined } : {}),
    } : {}),
    source: "desktop_browser",
    confirmSkipped: true,
  };
  try {
    const { data } = await api.post(target.mode === "account" ? "/oauth/authorize/account" : "/oauth/authorize/human", body);
    const answer = data as { returnUrl?: unknown; code?: unknown } | null;
    if (typeof answer?.returnUrl !== "string" || typeof answer.code !== "string") return null;
    return appendOAuthAuthorizationParams(answer.returnUrl, answer.code, params.get("state") || "");
  } catch {
    return null;
  }
}
