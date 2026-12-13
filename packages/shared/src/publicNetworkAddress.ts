// The public-address rule for requests Raft makes to an App's own servers, one
// copy for the server (App webhooks, the agent inbox push, link previews and
// their domain proof, card actions, SSO and Web Push endpoints) and the agent
// CLI (an App's agent manifest). Node only (node:net): never import it from
// the web bundle or from agentCliSurface.

import { BlockList, isIP } from "node:net";

let nonPublicAddresses: BlockList | undefined;
let localDemoAddresses: BlockList | undefined;

/** Private, loopback, link-local, shared, documentation, multicast and other special-use ranges. */
function nonPublic(): BlockList {
  if (nonPublicAddresses) return nonPublicAddresses;
  const list = new BlockList();
  for (const [network, prefix] of [
    ["0.0.0.0", 8],
    ["10.0.0.0", 8],
    ["100.64.0.0", 10],
    ["127.0.0.0", 8],
    ["169.254.0.0", 16],
    ["172.16.0.0", 12],
    ["192.0.0.0", 24],
    ["192.0.2.0", 24],
    ["192.31.196.0", 24],
    ["192.52.193.0", 24],
    ["192.88.99.0", 24],
    ["192.168.0.0", 16],
    ["198.18.0.0", 15],
    ["198.51.100.0", 24],
    ["203.0.113.0", 24],
    ["224.0.0.0", 4],
    ["240.0.0.0", 4],
  ] as const) {
    list.addSubnet(network, prefix, "ipv4");
  }
  for (const [network, prefix] of [
    ["::", 128],
    ["::1", 128],
    ["::", 96],
    ["64:ff9b::", 96],
    ["64:ff9b:1::", 48],
    ["100::", 64],
    ["2001::", 23],
    ["2001:db8::", 32],
    ["2002::", 16],
    ["3fff::", 20],
    ["5f00::", 16],
    ["fc00::", 7],
    ["fe80::", 10],
    ["ff00::", 8],
  ] as const) {
    list.addSubnet(network, prefix, "ipv6");
  }
  return (nonPublicAddresses = list);
}

/** Loopback and private-use ranges only: where a developer runs an App on their own machine or network. */
function localDemo(): BlockList {
  if (localDemoAddresses) return localDemoAddresses;
  const list = new BlockList();
  list.addSubnet("127.0.0.0", 8, "ipv4");
  list.addSubnet("10.0.0.0", 8, "ipv4");
  list.addSubnet("172.16.0.0", 12, "ipv4");
  list.addSubnet("192.168.0.0", 16, "ipv4");
  list.addSubnet("::1", 128, "ipv6");
  list.addSubnet("fc00::", 7, "ipv6");
  return (localDemoAddresses = list);
}

function bareAddress(address: string): string {
  return address.toLowerCase().replace(/^\[|\]$/g, "").split("%")[0];
}

/**
 * True only for an IP address outside every private and special-use range. An
 * IPv4-mapped IPv6 address is judged by its IPv4 address; a mapped address
 * written in hex (`::ffff:7f00:1`) and anything that is not an IP address are
 * not public.
 */
export function isPublicNetworkAddress(address: string): boolean {
  const normalized = bareAddress(address);
  const version = isIP(normalized);
  if (version === 4) return !nonPublic().check(normalized, "ipv4");
  if (version === 6) {
    if (normalized.startsWith("::ffff:")) return isPublicNetworkAddress(normalized.slice("::ffff:".length));
    return !nonPublic().check(normalized, "ipv6");
  }
  return false;
}

/**
 * True for a loopback or private-use IP address (127/8, 10/8, 172.16/12,
 * 192.168/16, ::1, fc00::/7) written as itself. Link-local, shared, mapped and
 * other special-use addresses are not: they are never a local demo.
 */
export function isLocalDemoAddress(address: string): boolean {
  const normalized = bareAddress(address);
  const version = isIP(normalized);
  if (version === 4) return localDemo().check(normalized, "ipv4");
  if (version === 6) return !normalized.startsWith("::ffff:") && localDemo().check(normalized, "ipv6");
  return false;
}

export type PinnedNetworkAddress = { address: string; family: number };
type PinnedLookupCallback = (
  error: Error | null,
  address: string | PinnedNetworkAddress[],
  family?: number,
) => void;

/**
 * The address to pin a connection to, from addresses that ALL passed the
 * public-address check: the first IPv4 one, else the first. Many hosts have no
 * IPv6 route, so pinning an AAAA answer first fails with ENETUNREACH where the
 * A record would connect. Never widens the set: it only picks among `addresses`.
 */
export function pickPinnedNetworkAddress<T extends PinnedNetworkAddress>(addresses: readonly T[]): T {
  const first = addresses[0];
  if (!first) throw new Error("No address to pin");
  return addresses.find((entry) => entry.family === 4) ?? first;
}

/** A `lookup` for a socket that answers only `pinned`, so the connection goes to the address that was checked. */
export function createPinnedNetworkLookup(pinned: PinnedNetworkAddress) {
  return (
    _hostname: string,
    options: number | { all?: boolean },
    callback: PinnedLookupCallback,
  ) => {
    // Always call back asynchronously, as dns.lookup does: a synchronous
    // callback lets a connect error (ENETUNREACH) fire before the caller's
    // request has its `error` listener, which crashes the process.
    const all = typeof options === "object" && options.all;
    process.nextTick(() => {
      if (all) callback(null, [pinned]);
      else callback(null, pinned.address, pinned.family);
    });
  };
}
