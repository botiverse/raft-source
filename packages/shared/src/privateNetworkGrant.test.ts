import assert from "node:assert/strict";
import { test } from "vitest";

import {
  isPrivateNetworkGrantAddress,
  normalizePrivateNetworkGrantOrigin,
  normalizePrivateNetworkRanges,
  parsePrivateNetworkRange,
  PRIVATE_NETWORK_GRANT_MAX_RANGES,
  privateNetworkGrantOriginOf,
} from "./privateNetworkGrant";

test("ranges inside private-use space pass, in canonical form", () => {
  for (const [raw, canonical] of [
    ["100.64.0.0/10", "100.64.0.0/10"],
    [" 10.0.0.0/8 ", "10.0.0.0/8"],
    ["10.1.2.0/24", "10.1.2.0/24"],
    ["172.16.0.0/12", "172.16.0.0/12"],
    ["172.31.0.0/16", "172.31.0.0/16"],
    ["192.168.1.7/32", "192.168.1.7/32"],
    ["100.101.102.103/32", "100.101.102.103/32"],
    ["fd7a:115c:a1e0::/48", "fd7a:115c:a1e0::/48"],
    ["FD7A:115C:A1E0:0:0:0:0:0/48", "fd7a:115c:a1e0::/48"],
    ["fc00::/7", "fc00::/7"],
    ["fd00::1/128", "fd00::1/128"],
    ["fd00:0:0:1:0:0:0:0/64", "fd00:0:0:1::/64"],
  ] as const) {
    assert.deepEqual(parsePrivateNetworkRange(raw), { ok: true, range: canonical }, raw);
  }
});

test("public, catch-all and special-use ranges are refused", () => {
  for (const raw of [
    "0.0.0.0/0", "::/0", "8.8.8.0/24", "1.1.1.1/32", "2606:4700::/32",
    // Wider than a private-use block, so partly public.
    "0.0.0.0/1", "10.0.0.0/7", "100.0.0.0/8", "172.0.0.0/8", "192.168.0.0/15", "fc00::/6", "::/1",
    // Loopback, link-local and metadata, multicast, unspecified, reserved.
    "127.0.0.0/8", "127.0.0.1/32", "169.254.0.0/16", "169.254.169.254/32", "224.0.0.0/4", "240.0.0.0/4", "255.255.255.255/32",
    "0.0.0.0/8", "0.0.0.0/32", "::/128", "::1/128", "fe80::/10", "fe80::1/128", "ff02::1/128",
    // IPv4-mapped and other IPv6 forms of private addresses.
    "::ffff:10.0.0.0/104", "::ffff:0:0/96", "::ffff:a00:0/104", "64:ff9b::a00:0/104",
    // Neighbours of the blocks.
    "100.128.0.0/10", "172.32.0.0/16", "192.169.0.0/16", "11.0.0.0/8",
  ]) {
    const result = parsePrivateNetworkRange(raw);
    assert.equal(result.ok, false, raw);
    if (!result.ok) assert.equal(result.refusal, "not_private_use", raw);
  }
});

test("malformed ranges are refused as not a range; host bits name the network", () => {
  for (const raw of [
    "", "10.0.0.0", "10.0.0.0/", "10.0.0.0/33", "10.0.0.0/8/8", "10.0.0/8", "010.0.0.0/8", "10.0.0.256/32",
    "fd00::/129", "fd00:::/8", "fd00::1::/64", "fd00::%eth0/64", "[fd00::]/64", "fd00::/-1", "fd00::/08", "example.com/24",
    "1:2:3:4:5:6:7:8:9/128",
  ]) {
    const result = parsePrivateNetworkRange(raw);
    assert.equal(result.ok, false, raw);
    if (!result.ok) assert.equal(result.refusal, "not_a_range", raw);
  }
  assert.deepEqual(parsePrivateNetworkRange("100.64.1.5/10"), { ok: false, refusal: "host_bits_set", network: "100.64.0.0/10" });
  assert.deepEqual(parsePrivateNetworkRange("fd7a:115c:a1e0::1/48"), { ok: false, refusal: "host_bits_set", network: "fd7a:115c:a1e0::/48" });
});

test("a grant's list: non-empty, bounded, canonical, de-duplicated; the first bad one is named", () => {
  assert.deepEqual(normalizePrivateNetworkRanges(["100.64.0.0/10", "fd7a:115c:a1e0::/48", "100.64.0.0/10"]), {
    ok: true, ranges: ["100.64.0.0/10", "fd7a:115c:a1e0::/48"],
  });
  assert.deepEqual(normalizePrivateNetworkRanges([]), { ok: false, reason: "empty" });
  assert.deepEqual(normalizePrivateNetworkRanges("100.64.0.0/10"), { ok: false, reason: "not_a_list" });
  assert.deepEqual(normalizePrivateNetworkRanges([1]), { ok: false, reason: "not_a_list" });
  assert.deepEqual(
    normalizePrivateNetworkRanges(new Array(PRIVATE_NETWORK_GRANT_MAX_RANGES + 1).fill("10.0.0.0/8")),
    { ok: false, reason: "too_many" },
  );
  assert.deepEqual(normalizePrivateNetworkRanges(["10.0.0.0/8", "0.0.0.0/0"]), {
    ok: false, reason: "invalid_range", index: 1, value: "0.0.0.0/0", refusal: "not_private_use",
  });
});

test("an address passes only inside a granted range and private-use space", () => {
  const ranges = ["100.64.0.0/10", "fd7a:115c:a1e0::/48"];
  for (const address of ["100.64.0.1", "100.101.102.103", "100.127.255.254", "fd7a:115c:a1e0::1", "[fd7a:115c:a1e0:ab12::3]"]) {
    assert.equal(isPrivateNetworkGrantAddress(address, ranges), true, address);
  }
  for (const address of [
    // Private-use, but outside the granted ranges.
    "10.0.0.1", "192.168.1.1", "100.128.0.1", "fd00::1",
    // Never: public, loopback, link-local, metadata, multicast, unspecified, mapped, zoned, names.
    "8.8.8.8", "127.0.0.1", "169.254.169.254", "224.0.0.1", "0.0.0.0", "::", "::1", "fe80::1", "ff02::1",
    "::ffff:100.64.0.1", "::ffff:6440:1", "fd7a:115c:a1e0::1%eth0", "localhost", "",
  ]) {
    assert.equal(isPrivateNetworkGrantAddress(address, ranges), false, address);
  }
});

test("a range that is not private-use admits nothing, even if it reached the check", () => {
  assert.equal(isPrivateNetworkGrantAddress("8.8.8.8", ["0.0.0.0/0"]), false);
  assert.equal(isPrivateNetworkGrantAddress("169.254.169.254", ["169.254.0.0/16"]), false);
  assert.equal(isPrivateNetworkGrantAddress("127.0.0.1", ["127.0.0.0/8"]), false);
  assert.equal(isPrivateNetworkGrantAddress("::1", ["::/0"]), false);
  assert.equal(isPrivateNetworkGrantAddress("10.0.0.1", ["not a range"]), false);
  assert.equal(isPrivateNetworkGrantAddress("10.0.0.1", []), false);
});

test("a grant's origin is exactly https://host[:port]", () => {
  assert.equal(normalizePrivateNetworkGrantOrigin("https://taskboard.example.ts.net"), "https://taskboard.example.ts.net");
  assert.equal(normalizePrivateNetworkGrantOrigin("https://Taskboard.Example.ts.net/"), "https://taskboard.example.ts.net");
  assert.equal(normalizePrivateNetworkGrantOrigin("https://pi.example.net:8443"), "https://pi.example.net:8443");
  assert.equal(normalizePrivateNetworkGrantOrigin("https://pi.example.net:443"), "https://pi.example.net");
  for (const raw of [
    "http://pi.example.net", "https://pi.example.net/manifest.json", "https://user@pi.example.net", "https://pi.example.net?x=1",
    "https://pi.example.net#x", "pi.example.net", "", "ftp://pi.example.net", "https://pi.example.net.",
  ]) {
    assert.equal(normalizePrivateNetworkGrantOrigin(raw), null, raw);
  }
  assert.equal(privateNetworkGrantOriginOf("https://pi.example.net:8443/.well-known/raft-agent-manifest.json"), "https://pi.example.net:8443");
  assert.equal(privateNetworkGrantOriginOf("http://pi.example.net/m.json"), null);
  assert.equal(privateNetworkGrantOriginOf(null), null);
});
