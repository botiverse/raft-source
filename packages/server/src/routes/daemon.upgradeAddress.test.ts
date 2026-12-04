// The `/daemon/connect` budget's address (upgradeRequestAddress): the WebSocket
// upgrade has no Express `req`, so it builds one from the headers and socket and
// applies the same ingress rule as every HTTP route (lib/requestIngress.ts).
import assert from "node:assert/strict";
import type http from "node:http";
import { vi } from "vitest";
import { GA_INGRESS_LOCAL_PORT_ENV, ORIGIN_VERIFY_HEADER_VALUES_ENV, TRUST_CLOUDFRONT_VIEWER_HEADERS_ENV } from "../lib/requestIngress";
import { upgradeRequestAddress } from "./daemon";

const SECRET = "0123456789abcdef0123456789abcdef";
const EDGE = "130.176.0.10";

function upgrade(headers: http.IncomingHttpHeaders, socket: { remoteAddress?: string; localPort?: number } = { remoteAddress: "10.0.0.5", localPort: 3001 }) {
  return { headers, socket } as unknown as Pick<http.IncomingMessage, "headers" | "socket">;
}

afterEach(() => {
  vi.unstubAllEnvs();
});

test("with our CloudFront's secret, the viewer address keys the budget", () => {
  vi.stubEnv(ORIGIN_VERIFY_HEADER_VALUES_ENV, SECRET);
  assert.equal(upgradeRequestAddress(upgrade({
    "x-origin-verify": SECRET,
    "cloudfront-viewer-address": "203.0.113.7:51234",
    "x-forwarded-for": `203.0.113.7, ${EDGE}`,
  })), "203.0.113.7");
  // No viewer header: the X-Forwarded-For hop CloudFront appended.
  assert.equal(upgradeRequestAddress(upgrade({ "x-origin-verify": SECRET, "x-forwarded-for": `6.6.6.6, 203.0.113.7, ${EDGE}` })), "203.0.113.7");
});

test("without the secret, a spoofed viewer address is ignored: the right-most hop (req.ip) keys it", () => {
  vi.stubEnv(ORIGIN_VERIFY_HEADER_VALUES_ENV, SECRET);
  const spoofed = { "cloudfront-viewer-address": "203.0.113.7:51234", "x-forwarded-for": "203.0.113.7, 198.51.100.9" };
  assert.equal(upgradeRequestAddress(upgrade({ ...spoofed, "x-origin-verify": "wrong" })), "198.51.100.9");
  assert.equal(upgradeRequestAddress(upgrade(spoofed)), "198.51.100.9");
  assert.equal(upgradeRequestAddress(upgrade({ "cloudfront-viewer-address": "203.0.113.7:51234" })), "10.0.0.5", "no forwarding header: the socket peer");
});

test("the kill switch and the GA port read no viewer header, even with the secret", () => {
  vi.stubEnv(ORIGIN_VERIFY_HEADER_VALUES_ENV, SECRET);
  const viaCloudFront = { "x-origin-verify": SECRET, "cloudfront-viewer-address": "203.0.113.7:51234", "x-forwarded-for": `203.0.113.7, ${EDGE}` };
  vi.stubEnv(GA_INGRESS_LOCAL_PORT_ENV, "8443");
  assert.equal(upgradeRequestAddress(upgrade(viaCloudFront, { remoteAddress: "10.0.0.5", localPort: 8443 })), EDGE, "ga: req.ip");
  vi.stubEnv(TRUST_CLOUDFRONT_VIEWER_HEADERS_ENV, "false");
  assert.equal(upgradeRequestAddress(upgrade(viaCloudFront)), EDGE, "switched off: the edge");
});
