// Where the CLI may fetch an App's agent manifest from: the public-address
// rule the server applies to App webhooks and link previews
// (`@botiverse/raft-shared/src/publicNetworkAddress`), with one exception for
// a local demo. The rule holds wherever the CLI runs, a Raft-hosted Computer
// included.
//
// - A host name must resolve only to public addresses, and the connection is
//   pinned to the checked address (no second lookup between check and connect).
// - The exception: a manifest URL whose host is literally `localhost`, or a
//   loopback / private-use IP address written in the URL (127.0.0.1, 10.x,
//   172.16-31.x, 192.168.x, ::1, fc00::/7), is fetched from that host and no
//   other (`localhost` must resolve to loopback only). That is a developer's
//   demo on their own machine or network; any other private or special-use
//   address, written or resolved, is refused.
// - Redirects are never followed (the caller sends `redirect: "manual"`).
// - Through a proxy (HTTPS_PROXY / ALL_PROXY, not bypassed by NO_PROXY) the
//   proxy resolves the name and makes the connection, so the CLI cannot pin
//   it, and a proxy-only network may not resolve names locally at all. There
//   the rule applies to the host written in the URL (an IP address must be
//   public or the demo case) and to redirects; the address the name resolves
//   to is the proxy's, which is that network's own egress control.

import { lookup as dnsLookup } from "node:dns/promises";
import { isIP, type LookupFunction } from "node:net";

import type { Dispatcher } from "undici";

import { foldAgentOneLineText } from "@botiverse/raft-shared/src/agentCliSurface";
import {
  createPinnedNetworkLookup,
  isLocalDemoAddress,
  isPublicNetworkAddress,
  pickPinnedNetworkAddress,
  type PinnedNetworkAddress,
} from "@botiverse/raft-shared/src/publicNetworkAddress";

import { buildFetchDispatcher, buildPinnedFetchDispatcher, CanonicalFetchTransportError } from "../../proxy";

/** The manifest URL's host or answer is outside the address rule, or the App answered with a redirect. */
export class AgentManifestPolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AgentManifestPolicyError";
  }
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
  /** Release a dispatcher made for this one request. */
  close(): void;
};

function bareHost(url: URL): string {
  return url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
}

function isLoopbackAddress(address: string): boolean {
  const version = isIP(address);
  return (version === 4 && address.startsWith("127.")) || (version === 6 && address === "::1");
}

function refusedHost(host: string, how: "is" | "resolves to"): AgentManifestPolicyError {
  return new AgentManifestPolicyError(
    `manifest host ${foldAgentOneLineText(host)} ${how} a private or special-use address; `
    + "the manifest must be on a public address, or on localhost or a loopback/private IP address written in its URL (a local demo)",
  );
}

/**
 * The dispatcher for one manifest fetch, after the address rule: a pinned
 * direct connection, or the configured proxy. Throws AgentManifestPolicyError
 * when the rule refuses the host, CanonicalFetchTransportError when the name
 * does not resolve or the proxy cannot be set up.
 */
export async function resolveManifestRoute(url: URL, env: NodeJS.ProcessEnv): Promise<ManifestRoute> {
  const host = bareHost(url);
  const literalVersion = isIP(host);
  const localDemo = host === "localhost" || (literalVersion !== 0 && isLocalDemoAddress(host));
  if (literalVersion !== 0 && !localDemo && !isPublicNetworkAddress(host)) throw refusedHost(host, "is");

  let proxy: Dispatcher | undefined;
  try {
    proxy = await buildFetchDispatcher(url.href, env);
  } catch (cause) {
    throw new CanonicalFetchTransportError({ url: url.href, cause, proxyUsed: true });
  }
  // The proxy's dispatcher is shared and cached: never closed here.
  if (proxy) return { dispatcher: proxy, proxyUsed: true, close: () => {} };

  let addresses: PinnedNetworkAddress[];
  if (literalVersion !== 0) {
    addresses = [{ address: host, family: literalVersion }];
  } else {
    try {
      addresses = await lookupAll(host);
    } catch (cause) {
      throw new CanonicalFetchTransportError({ url: url.href, cause, proxyUsed: false });
    }
    const allowed = host === "localhost"
      ? (address: string) => isLoopbackAddress(address)
      : (address: string) => isPublicNetworkAddress(address);
    if (addresses.length === 0 || addresses.some((entry) => !allowed(entry.address))) {
      throw host === "localhost"
        ? new AgentManifestPolicyError("manifest host localhost resolves to an address that is not loopback; use 127.0.0.1 or ::1 in the manifest URL")
        : refusedHost(host, "resolves to");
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
  };
}

/** A 3xx answer is not followed: the error names where it pointed, origin only. */
export function manifestRedirectError(status: number, location: string | null, base: URL): AgentManifestPolicyError {
  let target = "no Location";
  if (location) {
    try {
      const next = new URL(location, base);
      target = next.protocol === "https:" || next.protocol === "http:" ? next.origin : `a ${next.protocol} URL`;
    } catch {
      target = "an invalid Location";
    }
  }
  return new AgentManifestPolicyError(
    `manifest URL answered HTTP ${status}, a redirect to ${foldAgentOneLineText(target)}; `
    + "redirects are not followed: register the manifest's final URL",
  );
}
