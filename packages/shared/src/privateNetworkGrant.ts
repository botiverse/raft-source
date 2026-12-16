// A Server's private-network grant for one of its own Apps (#proj-apps:#169):
// a server owner or admin lets the App's exact HTTPS origin resolve to private
// addresses inside the address ranges they wrote, for agents on this Server's
// self-hosted Computers owned by its owners and admins only. Without a grant the CLI's public-address rule
// (publicNetworkAddress.ts, packages/cli manifestRoute.ts) refuses such a host.
//
// One copy of the range and address rules for the server (which validates a
// grant when it is set) and the CLI (which checks again before it connects).
// Pure TypeScript, no node: imports, so the web may use it for form hints too.
//
// - A range is `address/prefix`, IPv4 or IPv6, with no host bits set, lying
//   entirely within private-use space: 10.0.0.0/8, 172.16.0.0/12,
//   192.168.0.0/16, 100.64.0.0/10 (shared address space, used by Tailscale and
//   carrier NAT) or fc00::/7. Everything else is refused: public ranges,
//   0.0.0.0/0 and ::/0, and anything overlapping loopback, link-local
//   (169.254.0.0/16 with the cloud metadata address, fe80::/10), multicast,
//   unspecified or reserved space, or written in an IPv4-mapped IPv6 form.
// - An address is accepted for a granted origin only when it is inside one of
//   the grant's ranges AND private-use AND not loopback, link-local, metadata,
//   multicast, unspecified, reserved or IPv4-mapped. Each condition is checked
//   on its own, so a bad range that got past validation still admits nothing
//   outside private-use space.

/** How many ranges one grant may hold. */
export const PRIVATE_NETWORK_GRANT_MAX_RANGES = 8;

/** The private-use blocks a granted range must lie within, as written in refusals and the settings copy. */
export const PRIVATE_NETWORK_GRANT_ALLOWED_BLOCKS = [
  "10.0.0.0/8",
  "172.16.0.0/12",
  "192.168.0.0/16",
  "100.64.0.0/10",
  "fc00::/7",
] as const;

/** Never reachable through a grant, whatever its ranges say. */
const NEVER_BLOCKS = [
  "0.0.0.0/8", // unspecified / "this network"
  "127.0.0.0/8", // loopback
  "169.254.0.0/16", // link-local, with the cloud metadata address 169.254.169.254
  "224.0.0.0/4", // multicast
  "240.0.0.0/4", // reserved, with the limited broadcast address
  "::/128", // unspecified
  "::1/128", // loopback
  "::ffff:0:0/96", // IPv4-mapped
  "fe80::/10", // link-local
  "ff00::/8", // multicast
] as const;

type ParsedPrefix = { bytes: Uint8Array; prefix: number; version: 4 | 6 };

export type PrivateNetworkRangeRefusal =
  /** Not `address/prefix` with a valid IP address and prefix length. */
  | "not_a_range"
  /** Bits set after the prefix (`100.64.1.5/10`): `network` is what it meant. */
  | "host_bits_set"
  /** Not entirely within private-use space, or overlapping loopback, link-local, multicast, unspecified or mapped space. */
  | "not_private_use";

export type PrivateNetworkRangeResult =
  | { ok: true; range: string }
  | { ok: false; refusal: PrivateNetworkRangeRefusal; network?: string };

function parseIpv4(text: string): Uint8Array | null {
  const parts = text.split(".");
  if (parts.length !== 4) return null;
  const bytes = new Uint8Array(4);
  for (let index = 0; index < 4; index += 1) {
    const part = parts[index]!;
    // Decimal only, no leading zeros (an octal-looking `010` is refused, as browsers and libc disagree on it).
    if (!/^(0|[1-9][0-9]{0,2})$/.test(part)) return null;
    const value = Number(part);
    if (value > 255) return null;
    bytes[index] = value;
  }
  return bytes;
}

/** Hex groups of one side of `::`; the last may be a dotted IPv4 tail (two groups) when `allowIpv4Tail`. */
function parseIpv6Groups(part: string, allowIpv4Tail: boolean): number[] | null {
  if (part === "") return [];
  const groups = part.split(":");
  const words: number[] = [];
  for (const [index, group] of groups.entries()) {
    if (allowIpv4Tail && index === groups.length - 1 && group.includes(".")) {
      const tail = parseIpv4(group);
      if (!tail) return null;
      words.push((tail[0]! << 8) | tail[1]!, (tail[2]! << 8) | tail[3]!);
      continue;
    }
    if (!/^[0-9a-f]{1,4}$/i.test(group)) return null;
    words.push(Number.parseInt(group, 16));
  }
  return words;
}

function parseIpv6(text: string): Uint8Array | null {
  if (!/^[0-9a-f:.]+$/i.test(text)) return null;
  const doubleColon = text.indexOf("::");
  let words: number[];
  if (doubleColon === -1) {
    const all = parseIpv6Groups(text, true);
    if (!all || all.length !== 8) return null;
    words = all;
  } else {
    if (text.indexOf("::", doubleColon + 1) !== -1) return null;
    const head = parseIpv6Groups(text.slice(0, doubleColon), false);
    const rest = parseIpv6Groups(text.slice(doubleColon + 2), true);
    if (!head || !rest || head.length + rest.length > 7) return null;
    words = [...head, ...new Array<number>(8 - head.length - rest.length).fill(0), ...rest];
  }
  const bytes = new Uint8Array(16);
  words.forEach((word, index) => {
    bytes[index * 2] = word >> 8;
    bytes[index * 2 + 1] = word & 0xff;
  });
  return bytes;
}

/** An IP address written as itself (no brackets, no zone): its bytes and version, else null. */
function parseAddress(text: string): { bytes: Uint8Array; version: 4 | 6 } | null {
  if (text.includes(":")) {
    const bytes = parseIpv6(text);
    return bytes ? { bytes, version: 6 } : null;
  }
  const bytes = parseIpv4(text);
  return bytes ? { bytes, version: 4 } : null;
}

function parsePrefix(text: string): ParsedPrefix | null {
  const slash = text.indexOf("/");
  if (slash === -1 || text.indexOf("/", slash + 1) !== -1) return null;
  const address = parseAddress(text.slice(0, slash));
  const prefixText = text.slice(slash + 1);
  if (!address || !/^(0|[1-9][0-9]{0,2})$/.test(prefixText)) return null;
  const prefix = Number(prefixText);
  if (prefix > address.bytes.length * 8) return null;
  return { ...address, prefix };
}

function bitsEqual(left: Uint8Array, right: Uint8Array, bits: number): boolean {
  const whole = Math.floor(bits / 8);
  for (let index = 0; index < whole; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  const remaining = bits % 8;
  if (remaining === 0) return true;
  const mask = (0xff << (8 - remaining)) & 0xff;
  return ((left[whole]! ^ right[whole]!) & mask) === 0;
}

function maskTo(bytes: Uint8Array, prefix: number): Uint8Array {
  const out = new Uint8Array(bytes);
  for (let bit = prefix; bit < out.length * 8; bit += 1) {
    out[bit >> 3]! &= ~(0x80 >> (bit & 7));
  }
  return out;
}

/** `inner` lies entirely within `outer`. */
function contains(outer: ParsedPrefix, inner: ParsedPrefix): boolean {
  return outer.version === inner.version && inner.prefix >= outer.prefix && bitsEqual(outer.bytes, inner.bytes, outer.prefix);
}

/** The two share at least one address: one contains the other. */
function overlaps(left: ParsedPrefix, right: ParsedPrefix): boolean {
  if (left.version !== right.version) return false;
  return bitsEqual(left.bytes, right.bytes, Math.min(left.prefix, right.prefix));
}

let allowedBlocks: ParsedPrefix[] | undefined;
let neverBlocks: ParsedPrefix[] | undefined;
function allowed(): ParsedPrefix[] {
  return (allowedBlocks ??= PRIVATE_NETWORK_GRANT_ALLOWED_BLOCKS.map((block) => parsePrefix(block)!));
}
function never(): ParsedPrefix[] {
  return (neverBlocks ??= NEVER_BLOCKS.map((block) => parsePrefix(block)!));
}

function formatIpv4(bytes: Uint8Array): string {
  return Array.from(bytes).join(".");
}

/** RFC 5952 text: lowercase, the longest run of two or more zero groups as `::` (the first such run on a tie). */
function formatIpv6(bytes: Uint8Array): string {
  const words: number[] = [];
  for (let index = 0; index < 16; index += 2) words.push((bytes[index]! << 8) | bytes[index + 1]!);
  let bestStart = -1;
  let bestLength = 0;
  for (let index = 0; index < 8;) {
    if (words[index] !== 0) {
      index += 1;
      continue;
    }
    let end = index;
    while (end < 8 && words[end] === 0) end += 1;
    if (end - index > bestLength && end - index >= 2) {
      bestStart = index;
      bestLength = end - index;
    }
    index = end;
  }
  const hex = words.map((word) => word.toString(16));
  if (bestStart === -1) return hex.join(":");
  return `${hex.slice(0, bestStart).join(":")}::${hex.slice(bestStart + bestLength).join(":")}`;
}

function formatPrefix(parsed: ParsedPrefix): string {
  return `${parsed.version === 4 ? formatIpv4(parsed.bytes) : formatIpv6(parsed.bytes)}/${parsed.prefix}`;
}

function isPrivateUsePrefix(parsed: ParsedPrefix): boolean {
  return allowed().some((block) => contains(block, parsed)) && !never().some((block) => overlaps(block, parsed));
}

/**
 * One range as an owner or admin wrote it: its canonical text (`100.64.0.0/10`,
 * `fd7a:115c:a1e0::/48`), or why it is refused. Surrounding spaces are ignored.
 */
export function parsePrivateNetworkRange(raw: string): PrivateNetworkRangeResult {
  const parsed = parsePrefix(raw.trim().toLowerCase());
  if (!parsed) return { ok: false, refusal: "not_a_range" };
  const network = maskTo(parsed.bytes, parsed.prefix);
  if (!bitsEqual(network, parsed.bytes, parsed.bytes.length * 8)) {
    const masked = { ...parsed, bytes: network };
    return { ok: false, refusal: "host_bits_set", network: formatPrefix(masked) };
  }
  if (!isPrivateUsePrefix(parsed)) return { ok: false, refusal: "not_private_use" };
  return { ok: true, range: formatPrefix(parsed) };
}

export type PrivateNetworkRangesResult =
  | { ok: true; ranges: string[] }
  | { ok: false; reason: "empty" | "too_many" | "not_a_list" }
  | { ok: false; reason: "invalid_range"; index: number; value: string; refusal: PrivateNetworkRangeRefusal; network?: string };

/**
 * A grant's ranges as sent: a non-empty list of at most
 * PRIVATE_NETWORK_GRANT_MAX_RANGES strings, each a valid range. Canonical,
 * duplicates removed, in the order first written.
 */
export function normalizePrivateNetworkRanges(raw: unknown): PrivateNetworkRangesResult {
  if (!Array.isArray(raw) || raw.some((entry) => typeof entry !== "string")) return { ok: false, reason: "not_a_list" };
  if (raw.length === 0) return { ok: false, reason: "empty" };
  if (raw.length > PRIVATE_NETWORK_GRANT_MAX_RANGES) return { ok: false, reason: "too_many" };
  const ranges: string[] = [];
  for (const [index, value] of (raw as string[]).entries()) {
    const result = parsePrivateNetworkRange(value);
    if (!result.ok) return { ok: false, reason: "invalid_range", index, value, refusal: result.refusal, ...(result.network ? { network: result.network } : {}) };
    if (!ranges.includes(result.range)) ranges.push(result.range);
  }
  return { ok: true, ranges };
}

/**
 * The origin a grant is for: `https://host[:port]` exactly, with no user
 * information, path (other than `/`), query or fragment. Lowercased host,
 * default port left out (the URL standard's origin), else null.
 */
export function normalizePrivateNetworkGrantOrigin(raw: string): string | null {
  const trimmed = raw.trim();
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) return null;
  if (url.pathname !== "/" && url.pathname !== "") return null;
  // A trailing dot names the same host another way; the manifest's origin is compared as a string.
  if (!url.hostname || url.hostname.endsWith(".")) return null;
  return url.origin;
}

/** The origin of an App's manifest URL when it is an https URL, else null. */
export function privateNetworkGrantOriginOf(manifestUrl: string | null | undefined): string | null {
  if (!manifestUrl) return null;
  try {
    const url = new URL(manifestUrl);
    return url.protocol === "https:" ? url.origin : null;
  } catch {
    return null;
  }
}

/**
 * Whether a resolved address may be used for a granted origin: inside one of
 * `ranges`, private-use, and not loopback / link-local / metadata / multicast
 * / unspecified / reserved / IPv4-mapped. Brackets around an IPv6 address are
 * ignored; a zone (`%eth0`) or anything that is not an IP address is refused.
 */
export function isPrivateNetworkGrantAddress(address: string, ranges: readonly string[]): boolean {
  const bare = address.trim().toLowerCase().replace(/^\[|\]$/g, "");
  const parsed = parseAddress(bare);
  if (!parsed) return false;
  const host: ParsedPrefix = { ...parsed, prefix: parsed.bytes.length * 8 };
  if (never().some((block) => overlaps(block, host))) return false;
  if (!allowed().some((block) => contains(block, host))) return false;
  return ranges.some((range) => {
    const result = parsePrivateNetworkRange(range);
    if (!result.ok) return false;
    const granted = parsePrefix(result.range)!;
    return contains(granted, host);
  });
}
