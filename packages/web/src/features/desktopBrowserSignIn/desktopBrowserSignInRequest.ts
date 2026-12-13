import type { DesktopWebPreviewRaftSignInRequest } from "@botiverse/raft-shared";

import { lookUpClientOnServers } from "../login-with-raft/clientLookups";
import { isVisibleOAuthScope } from "../../lib/oauthScopePresentation";
import { returnOriginLabel } from "../login-with-raft/returnOrigin";
import type { SignInLookup } from "./desktopBrowserSignInSkip";

/**
 * How long the sheet's approving button takes no press, counted from when it
 * can first be pressed (after the setup's lookups, not from when the sheet
 * appears) and again from each time the window regains the focus: a sheet a
 * page raised at the moment of a click or a key press meant for the page, or
 * for another window, takes no approval from it.
 */
export const APPROVE_AFTER_MS = 1000;

/** A sign-in request from the built-in browser that the sheet may show. */
export interface DesktopBrowserSignInRequest {
  requestId: string;
  /** The setup address's query as Raft's server wrote it: what the consent reads. */
  setupSearch: string;
  /**
   * Where the answer will be sent, as the consent shows it (returnOrigin.ts): the host (ASCII, as the address bar
   * would show it) with its port if it names one, after `http://` when it isn't https.
   */
  returnOrigin: string;
  /** The App asked for, the return address the request names (as the server wrote it) and its scopes: what the App is looked up with. */
  clientId: string;
  returnUrl: string;
  scope: string;
}

/**
 * The shell's request as the sheet shows it, or null: one the sheet refuses
 * to show. The shell has already had Raft's server accept the request and
 * checked where its answer goes; this is the sheet's own rule, that it shows
 * no text a page chose. Every requested scope must be one Raft has its own
 * words for (an unknown one would be printed as the page wrote it), and the
 * return address must be an http(s) one whose host can be named.
 */
export function desktopBrowserSignInRequest(value: DesktopWebPreviewRaftSignInRequest | null | undefined): DesktopBrowserSignInRequest | null {
  if (!value || typeof value.requestId !== "string" || !value.requestId || typeof value.setupSearch !== "string") return null;
  const params = new URLSearchParams(value.setupSearch);
  const clientId = params.get("client_id")?.trim();
  if (!clientId) return null;
  const scopes = (params.get("scope") || "openid profile").split(/\s+/).filter(Boolean);
  if (!scopes.every(isVisibleOAuthScope)) return null;
  const returnTo = params.get("return_to") ?? "";
  let returnUrl: URL;
  try {
    returnUrl = new URL(returnTo);
  } catch {
    return null;
  }
  const returnOrigin = returnOriginLabel(returnUrl);
  if (!returnOrigin) return null;
  return { requestId: value.requestId, setupSearch: value.setupSearch, returnOrigin, clientId, returnUrl: returnTo, scope: scopes.join(" ") };
}

/**
 * Whether the request names one of the App's own return addresses
 * (registeredReturnAddress.ts, canonical forms as the server compares them).
 * A page anywhere can ask with any App's `client_id` and a return address of
 * its own; the shell only knows the page is on that address's site. Such a
 * request is never shown: the sheet would put the App's name and icon over a
 * sign-in that is not the App's.
 */
export { isRegisteredReturnAddress } from "../login-with-raft/registeredReturnAddress";

/**
 * The App as each of these Servers' lookup answers it for this person
 * (GET /oauth/clients/lookup, the setup's own): its registered return address,
 * and whether the person already consented there. A Server that refuses or
 * fails gives none.
 */
export async function lookUpSignInApp(
  request: Pick<DesktopBrowserSignInRequest, "clientId" | "scope">,
  serverIds: readonly string[],
): Promise<SignInLookup[]> {
  // One request for every Server (up to 50 a request), each Server's answer as its own lookup's.
  const outcomes = await lookUpClientOnServers({ clientId: request.clientId, scope: request.scope }, serverIds);
  return outcomes.flatMap((outcome): SignInLookup[] => {
    if (outcome.status !== "ok") return [];
    const client = outcome.data as SignInLookup["client"] | null;
    return client && typeof client === "object" ? [{ serverId: outcome.serverId, client }] : [];
  });
}

/**
 * The lookups the host decides on: first only the Server `first` names (firstSignInLookupServer); where its answer
 * alone decides (`decides`: signInDecidedBy), that answer alone. Otherwise every other Server's too, with that answer
 * kept (a Server that refused or failed gives none, as in lookUpSignInApp), in `serverIds`' order: what
 * lookUpSignInApp over all of them gives. No `first`, or one not among them: all at once, as lookUpSignInApp.
 */
export async function lookUpSignInAppFirst(
  request: Pick<DesktopBrowserSignInRequest, "clientId" | "scope">,
  serverIds: readonly string[],
  first: string | null,
  decides: (lookup: SignInLookup) => boolean,
): Promise<SignInLookup[]> {
  if (!first || !serverIds.includes(first)) return lookUpSignInApp(request, serverIds);
  const [own] = await lookUpSignInApp(request, [first]);
  if (own && decides(own)) return [own];
  const others = await lookUpSignInApp(request, serverIds.filter((serverId) => serverId !== first));
  const all = own ? [...others, own] : others;
  return serverIds.flatMap((serverId) => all.filter((lookup) => lookup.serverId === serverId));
}

/** The return addresses those lookups give (each App's every return URL): what the request must name to be shown. */
export function registeredReturnAddresses(lookups: readonly SignInLookup[]): unknown[] {
  return lookups.flatMap((lookup) => lookup.client.returnUrls ?? [lookup.client.returnUrl]).filter((address) => typeof address === "string");
}
