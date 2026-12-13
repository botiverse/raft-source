import assert from "node:assert/strict";
import { test } from "vitest";

import {
  createPinnedNetworkLookup,
  isLocalDemoAddress,
  isPublicNetworkAddress,
  pickPinnedNetworkAddress,
} from "./publicNetworkAddress";

test("public addresses pass the rule; private, special-use and mapped ones do not", () => {
  for (const address of ["93.184.215.14", "8.8.8.8", "1.1.1.1", "2606:4700:4700::1111", "::ffff:8.8.8.8", "[2606:4700:4700::1111]"]) {
    assert.equal(isPublicNetworkAddress(address), true, address);
  }
  for (const address of [
    "0.0.0.0", "10.0.0.1", "100.64.0.1", "127.0.0.1", "169.254.169.254", "172.16.0.1", "172.31.255.255",
    "192.0.0.1", "192.0.2.1", "192.168.1.1", "198.18.0.1", "198.51.100.1", "203.0.113.1", "224.0.0.1", "255.255.255.255",
    "::", "::1", "::127.0.0.1", "64:ff9b::a9fe:a9fe", "2001:db8::1", "2002::1", "fc00::1", "fd00:ec2::254", "fe80::1%eth0", "ff02::1",
    "::ffff:127.0.0.1", "::ffff:169.254.169.254", "::ffff:7f00:1", "[::1]",
    "localhost", "example.com", "",
  ]) {
    assert.equal(isPublicNetworkAddress(address), false, address);
  }
});

test("a local demo address is loopback or private-use, written as itself", () => {
  for (const address of ["127.0.0.1", "127.1.2.3", "10.0.0.1", "172.16.0.1", "172.31.0.1", "192.168.0.10", "::1", "[::1]", "fc00::1", "fd12:3456::1"]) {
    assert.equal(isLocalDemoAddress(address), true, address);
  }
  for (const address of [
    "169.254.169.254", "100.64.0.1", "0.0.0.0", "172.32.0.1", "224.0.0.1", "fe80::1", "::ffff:127.0.0.1", "::ffff:7f00:1",
    "93.184.215.14", "localhost", "",
  ]) {
    assert.equal(isLocalDemoAddress(address), false, address);
  }
});

test("pinning picks among the checked addresses, IPv4 first, and answers only the pinned one", async () => {
  const v6 = { address: "2606:4700:4700::1111", family: 6 };
  const v4 = { address: "93.184.215.14", family: 4 };
  assert.equal(pickPinnedNetworkAddress([v6, v4]), v4);
  assert.equal(pickPinnedNetworkAddress([v6]), v6);
  assert.throws(() => pickPinnedNetworkAddress([]));

  const lookup = createPinnedNetworkLookup(v4);
  const answers = await Promise.all([
    new Promise((resolve) => lookup("other.example", { all: true }, (...args) => resolve(args))),
    new Promise((resolve) => lookup("other.example", 0, (...args) => resolve(args))),
  ]);
  assert.deepEqual(answers, [[null, [v4]], [null, v4.address, v4.family]]);
});
