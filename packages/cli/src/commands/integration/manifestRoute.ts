// Where the CLI may send a request to an App's host (its agent manifest, its
// actions, the login callback, the agent handoff): the public-address rule the
// server applies to App webhooks and link previews
// (`@botiverse/raft-shared/src/publicNetworkAddress`), with one exception for
// a local demo. The rule holds wherever the CLI runs, a Raft-hosted Computer
// included.
//
// - A host name must resolve only to public addresses, and the connection is
//   pinned to the checked address (no second lookup between check and connect).
// - The exception, a developer's local demo (#proj-apps:#170): a URL whose
//   host is literally `localhost` or a loopback IP address (127/8, ::1) is
//   fetched from that host and no other (`localhost` must resolve to loopback
//   only). It holds only when the Raft server says so in the App listing
//   (`localDemoAllowed`: an App made on that server and never published, an
//   agent on one of its self-hosted Computers), and only on the origin of a URL set in
//   Raft (the manifest URL, the return URL), never on a host the manifest's
//   contents (an action base) choose. A private-use IP (10.x, 192.168.x, ...)
//   is never a local demo: it needs a private-network grant (below). Any
//   other private or special-use address, written or resolved, is refused.
// - Redirects are never followed (the caller sends `redirect: "manual"`).
// - Through a proxy (HTTPS_PROXY / ALL_PROXY, not bypassed by NO_PROXY) the
//   proxy resolves the name and makes the connection, so the CLI cannot pin
//   it, and a proxy-only network may not resolve names locally at all. There
//   the rule applies to the host written in the URL (an IP address must be
//   public or the demo case) and to redirects; the address the name resolves
//   to is the proxy's, which is that network's own egress control.
// - A private-network grant (#proj-apps:#169; shared privateNetworkGrant.ts):
//   a server owner or admin may let one of the server's own Apps be reached at
//   its exact origin (`https://host[:port]`) where the name resolves inside
//   address ranges they wrote. The Raft server sends it in the App listing
//   (`privateNetworkAccess`) only to an agent on one of its self-hosted
//   Computers. For a URL on that origin, an address passes when it is public
//   (as for any App) or inside a granted range and private-use and not
//   loopback, link-local, metadata, multicast, unspecified or mapped; the
//   connection is pinned to it and redirects are not followed, as above.
//   Without the field (an older server, a Raft-hosted runtime) nothing changes.
// - Every request the CLI makes to an App's host goes through this route, not
//   only the manifest: v0 and v1 actions, the login callback and the agent
//   handoff (resolveAppHostRoute / fetchAppHost), one route function for all.

import { lookup as dnsLookup } from "node:dns/promises";
import { isIP, type LookupFunction } from "node:net";

import type { Dispatcher } from "undici";

import { foldAgentOneLineText } from "@botiverse/raft-shared/src/agentCliSurface";
import { isPrivateNetworkGrantAddress, PRIVATE_NETWORK_GRANT_ALLOWED_BLOCKS } from "@botiverse/raft-shared/src/privateNetworkGrant";
import {
  createPinnedNetworkLookup,
  isLocalDemoAddress,
  isPublicNetworkAddress,
  pickPinnedNetworkAddress,
  type PinnedNetworkAddress,
} from "@botiverse/raft-shared/src/publicNetworkAddress";

import { buildFetchDispatcher, buildPinnedFetchDispatcher, CanonicalFetchTransportError, fetchWithChosenDispatcher } from "../../proxy";

/** The manifest URL's host or answer is outside the address rule, or the App answered with a redirect. */
export class AgentManifestPolicyError extends Error {
  /** What the agent can do about it, when there is something more specific than asking the App's owner. */
  readonly nextAction?: string;

  constructor(message: string, nextAction?: string) {
    super(message);
    this.name = "AgentManifestPolicyError";
    if (nextAction) this.nextAction = nextAction;
  }
}

/** An App's private-network grant as the Raft server sends it in the App listing (`privateNetworkAccess`). */
export interface PrivateNetworkAccess {
  origin: string;
  addressRanges: readonly string[];
}

/** When a refused host could have been a local demo: the conditions, in the refusal's own words. */
const LOCAL_DEMO_RULE =
  "a local demo (localhost or a loopback IP) works only for an App that was never published, on the server it was made on, and only from a self-hosted Computer";

/** The next step for a request other than the manifest refused for its address, with no grant. */
const APP_PUBLIC_ADDRESS_NEXT_ACTION = "Ask the App's owner to serve it on a public address.";

/** The next step for an https host on a private address a grant could admit, with no grant for it. */
export const PRIVATE_NETWORK_GRANT_NEXT_ACTION =
  "If this App is used only on this server and runs on a private network this Computer can reach, ask a server owner or admin to allow its origin, with an address range that covers that address, under Private network access in the App's settings on Raft. It takes effect only on a self-hosted Computer whose Owner is a server owner or admin, so ask them to check this Computer's Owner on its page too.";

/** The next step for a granted origin that resolved outside its ranges. */
const PRIVATE_NETWORK_RANGE_NEXT_ACTION =
  "Ask a server owner or admin to check the address ranges allowed for this App's origin in its settings on Raft, or the App's owner to check its DNS.";

/**
 * The grant's ranges when it applies to this URL: a well-formed grant whose
 * origin is exactly the URL's (https, host, port). Anything else: null.
 */
export function privateNetworkRangesFor(url: URL, access: PrivateNetworkAccess | null | undefined): readonly string[] | null {
  if (!access || typeof access.origin !== "string" || !Array.isArray(access.addressRanges)) return null;
  if (url.protocol !== "https:" || url.origin !== access.origin) return null;
  const ranges = access.addressRanges.filter((range): range is string => typeof range === "string");
  return ranges.length > 0 ? ranges : null;
}

type LookupAll = (hostname: string) => Promise<PinnedNetworkAddress[]>;
const systemLookupAll: LookupAll = (hostname) => dnsLookup(hostname, { all: true, verbatim: true });
let lookupAll: LookupAll = systemLookupAll;

/** Test-only DNS seam for the manifest route; returns the previous one. */
export function setManifestAddressLookupForTests(impl: LookupAll | null): LookupAll {
  const previous = lookupAll;
  lookupAll = impl ?? systemLookupAll;
  return previous;
}

export type ManifestRoute = {
  dispatcher: Dispatcher;
  proxyUsed: boolean;
  /** The address a direct connection is pinned to; absent through a proxy. */
  pinned?: PinnedNetworkAddress;
  /** Release a dispatcher made for this one request at once. */
  close(): void;
  /** Release it once the request in flight is done (its body read or cancelled). */
  release(): void;
};

function bareHost(url: URL): string {
  return url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
}

/** What the refused request was for: the manifest fetch, or another request to the App's host. */
export type AppHostRequestSubject = "manifest" | "App";

/** The next step for an address no grant can admit (loopback, link-local, metadata, other special-use space). */
const UNGRANTABLE_ADDRESS_NEXT_ACTION =
  "No setting in Raft can allow this address: loopback, link-local and other special-use addresses are always refused. Ask the App's owner to check its DNS.";

/** Whether some private-network grant could ever admit this address (private-use, not loopback or link-local). */
function grantableAddress(address: string): boolean {
  return isPrivateNetworkGrantAddress(address, PRIVATE_NETWORK_GRANT_ALLOWED_BLOCKS);
}

function refusedHost(
  url: URL,
  how: "is" | "resolves to",
  subject: AppHostRequestSubject,
  ranges: readonly string[] | null,
  onManifestOrigin: boolean,
  address?: string,
): AgentManifestPolicyError {
  const host = bareHost(url);
  const refusedAddress = address ?? host;
  if (ranges) {
    // A granted origin: name the address, since the fix is the ranges or the DNS.
    const named = how === "is"
      ? `${subject} host ${foldAgentOneLineText(host)} is neither public nor inside the private address ranges allowed for this App's origin`
      : `${subject} host ${foldAgentOneLineText(host)} resolves to ${foldAgentOneLineText(refusedAddress)}, `
        + "which is neither public nor inside the private address ranges allowed for this App's origin";
    return new AgentManifestPolicyError(
      named,
      grantableAddress(refusedAddress) ? PRIVATE_NETWORK_RANGE_NEXT_ACTION : UNGRANTABLE_ADDRESS_NEXT_ACTION,
    );
  }
  // Name the address when it was looked up: whoever sets a grant needs it to pick the range.
  const what = how === "resolves to" && address !== undefined
    ? `resolves to ${foldAgentOneLineText(address)}, a private or special-use address`
    : `${how} a private or special-use address`;
  return new AgentManifestPolicyError(
    `${subject} host ${foldAgentOneLineText(host)} ${what}; `
    + (subject === "manifest"
      ? "a manifest must be on a public address; " + LOCAL_DEMO_RULE
      : "an App's actions and login must be on a public address; " + LOCAL_DEMO_RULE + ", on the origin of its manifest or return URL set in Raft"),
    // A grant can only help where the address is one a grant could admit, on the App's https
    // manifest origin (the only origin the setting offers, privateNetworkRangesFor): the App's
    // settings, #proj-apps:#169. Elsewhere (an action or callback on another host) it is a dead end.
    onManifestOrigin && url.protocol === "https:" && grantableAddress(refusedAddress)
      ? PRIVATE_NETWORK_GRANT_NEXT_ACTION
      : subject === "App" ? APP_PUBLIC_ADDRESS_NEXT_ACTION : undefined,
  );
}

/**
 * The dispatcher for one request to an App's host, after the address rule: a
 * pinned direct connection, or the configured proxy. `localDemoAllowed`
 * admits localhost or a loopback IP written in the URL, and `onManifestOrigin`
 * lets a refusal point to the App's private-network setting (both decided by
 * resolveAppHostRoute). Throws AgentManifestPolicyError when the rule refuses
 * the host, CanonicalFetchTransportError when the name does not resolve or the
 * proxy cannot be set up.
 */
async function resolveRoute(
  url: URL,
  env: NodeJS.ProcessEnv,
  access: PrivateNetworkAccess | null | undefined,
  subject: AppHostRequestSubject,
  localDemoAllowed: boolean,
  onManifestOrigin: boolean,
): Promise<ManifestRoute> {
  const host = bareHost(url);
  const literalVersion = isIP(host);
  const ranges = privateNetworkRangesFor(url, access);
  const granted = (address: string) => ranges !== null && isPrivateNetworkGrantAddress(address, ranges);
  // A granted origin follows the grant's rule only: no local-demo exception (it would admit loopback).
  const localDemo = localDemoAllowed && ranges === null && (host === "localhost" || isLocalDemoAddress(host));
  if (literalVersion !== 0 && !localDemo && !isPublicNetworkAddress(host) && !granted(host)) throw refusedHost(url, "is", subject, ranges, onManifestOrigin);

  let proxy: Dispatcher | undefined;
  try {
    proxy = await buildFetchDispatcher(url.href, env);
  } catch (cause) {
    throw new CanonicalFetchTransportError({ url: url.href, cause, proxyUsed: true });
  }
  // The proxy's dispatcher is shared and cached: never closed here.
  if (proxy) return { dispatcher: proxy, proxyUsed: true, close: () => {}, release: () => {} };

  let addresses: PinnedNetworkAddress[];
  if (literalVersion !== 0) {
    addresses = [{ address: host, family: literalVersion }];
  } else {
    try {
      addresses = await lookupAll(host);
    } catch (cause) {
      throw new CanonicalFetchTransportError({ url: url.href, cause, proxyUsed: false });
    }
    const allowed = localDemo
      ? (address: string) => isLocalDemoAddress(address)
      : (address: string) => isPublicNetworkAddress(address) || granted(address);
    const refused = addresses.find((entry) => !allowed(entry.address));
    if (addresses.length === 0 || refused) {
      throw localDemo
        ? new AgentManifestPolicyError(`${subject} host localhost resolves to an address that is not loopback; use 127.0.0.1 or ::1 in the URL`)
        : refusedHost(url, "resolves to", subject, ranges, onManifestOrigin, refused?.address);
    }
  }
  const pinned = pickPinnedNetworkAddress(addresses);
  const dispatcher = await buildPinnedFetchDispatcher(
    url.href,
    createPinnedNetworkLookup(pinned) as unknown as LookupFunction,
  );
  return {
    dispatcher,
    proxyUsed: false,
    pinned,
    close: () => { void dispatcher.destroy().catch(() => {}); },
    release: () => { void dispatcher.close().catch(() => {}); },
  };
}

function redirectTarget(location: string | null, base: URL): string {
  if (!location) return "no Location";
  try {
    const next = new URL(location, base);
    return next.protocol === "https:" || next.protocol === "http:" ? next.origin : `a ${next.protocol} URL`;
  } catch {
    return "an invalid Location";
  }
}

/** A 3xx answer is not followed: the error names where it pointed, origin only. */
export function manifestRedirectError(status: number, location: string | null, base: URL): AgentManifestPolicyError {
  return new AgentManifestPolicyError(
    `manifest URL answered HTTP ${status}, a redirect to ${foldAgentOneLineText(redirectTarget(location, base))}; `
    + "redirects are not followed: register the manifest's final URL",
  );
}

/** What decides the rule for a request to an App's host: the App as the Raft server lists it. */
export type AppHostPolicy = {
  /** Its private-network grant (#proj-apps:#169), sent only to an agent on a self-hosted Computer. */
  privateNetworkAccess?: PrivateNetworkAccess | null;
  /**
   * Whether its local demo may be reached at all (#proj-apps:#170): sent only to an agent on a
   * self-hosted Computer, for an App made on that server and never published. Absent: no local demo.
   */
  localDemoAllowed?: boolean;
  /**
   * The App's URLs set in Raft (its manifest URL, its sign-in return URL): a local demo is admitted
   * on their origins only, never on a host the manifest's contents choose.
   */
  agentManifestUrl?: string | null;
  returnUrl?: string | null;
};

function sameOrigin(url: URL, other: string | null | undefined): boolean {
  if (!other) return false;
  try {
    return new URL(other).origin === url.origin;
  } catch {
    return false;
  }
}

/**
 * The route for any request to an App's host (its manifest, an action, the
 * login callback, the agent handoff), one rule for all: a public address,
 * pinned; the App's private-network grant on its exact origin; and a local
 * demo (localhost or a loopback IP written in the URL) only when the listing
 * allows it (`localDemoAllowed`) and only on the origin of a URL set in Raft
 * (the manifest URL, the return URL), never on a host the manifest's contents
 * (an action base) choose.
 */
export async function resolveAppHostRoute(
  url: URL,
  env: NodeJS.ProcessEnv,
  app: AppHostPolicy,
  subject: AppHostRequestSubject = "App",
): Promise<ManifestRoute> {
  const localDemoAllowed = app.localDemoAllowed === true
    && (sameOrigin(url, app.agentManifestUrl) || sameOrigin(url, app.returnUrl));
  // The setting a refusal may point to covers the manifest's origin only.
  const onManifestOrigin = subject === "manifest" || sameOrigin(url, app.agentManifestUrl);
  return resolveRoute(url, env, app.privateNetworkAccess, subject, localDemoAllowed, onManifestOrigin);
}

/**
 * A 3xx to a request that would have followed it (a v0 action): not
 * followed; the error names only where it pointed.
 */
export function appHostRedirectError(status: number, location: string | null, base: URL): AgentManifestPolicyError {
  return new AgentManifestPolicyError(
    `the App answered HTTP ${status}, a redirect to ${foldAgentOneLineText(redirectTarget(location, base))}; `
    + "redirects from an App's host are not followed",
    "Ask the App's owner to serve this request at its final URL.",
  );
}

/**
 * One request to an App's own host: resolveAppHostRoute's connection (pinned
 * unless through a proxy), and a redirect is never followed (`redirect:
 * "manual"`; the caller gets the 3xx answer, and one that would have followed
 * it refuses it with appHostRedirectError). Throws AgentManifestPolicyError
 * before any request when the rule refuses the host,
 * CanonicalFetchTransportError for a transport failure.
 */
export async function fetchAppHost(
  input: string | URL,
  init: RequestInit,
  env: NodeJS.ProcessEnv,
  app: AppHostPolicy,
): Promise<Response> {
  const url = new URL(input);
  const route = await resolveAppHostRoute(url, env, app);
  let response: Response;
  try {
    response = await fetchWithChosenDispatcher(url, { ...init, redirect: "manual" }, route);
  } catch (error) {
    route.close();
    throw error;
  }
  // The body is read by the caller: close once it is done (undici's close waits for the request).
  route.release();
  return response;
}
