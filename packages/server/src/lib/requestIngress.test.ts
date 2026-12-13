// The ingress rule (lib/requestIngress.ts): CloudFront's viewer headers are
// read only for a request carrying our CloudFront's origin secret; anything
// else is `direct` (or `ga` on the Global Accelerator port) and `req.ip` is the
// visitor.
import assert from "node:assert/strict";
import { clientIpForRateLimit, trustedViewerIp } from "./clientIpForRateLimit";
import {
  countryMetricLabel,
  GA_INGRESS_LOCAL_PORT_ENV,
  ingressMetricLabels,
  ORIGIN_VERIFY_HEADER_NAME_ENV,
  ORIGIN_VERIFY_HEADER_VALUES_ENV,
  RELAY_VERIFY_HEADER_NAME_ENV,
  RELAY_VERIFY_HEADER_VALUES_ENV,
  requestIngress,
  type IngressRequest,
  upgradeIngressRequest,
} from "./requestIngress";
import { visitorOrigin } from "./visitorOrigin";

const EDGE = "130.176.0.10";
const SECRET = "0123456789abcdef0123456789abcdef";
const NEXT_SECRET = "fedcba9876543210fedcba9876543210";
const configured = (extra: Record<string, string> = {}) =>
  ({ [ORIGIN_VERIFY_HEADER_VALUES_ENV]: `${SECRET}, ${NEXT_SECRET}`, ...extra }) as NodeJS.ProcessEnv;
const env = configured();

const VIEWER = {
  "cloudfront-viewer-address": "203.0.113.7:46532",
  "x-forwarded-for": "1.2.3.4, 203.0.113.7, 130.176.0.10",
  "cloudfront-viewer-country": "BR",
  "cloudfront-viewer-country-region": "SP",
  "cloudfront-viewer-country-name": "Brazil",
  "cloudfront-viewer-country-region-name": "Sao Paulo",
  "cloudfront-viewer-city": "S%C3%A3o%20Paulo",
};

function req(headers: Record<string, string | string[]>, extra: Partial<IngressRequest> = {}): IngressRequest {
  return { ip: EDGE, headers, ...extra };
}
const viaCloudFront = (headers: Record<string, string | string[]>, secret: string | string[] = SECRET) =>
  req({ ...headers, "x-origin-verify": secret });

test("with the secret: cloudfront, and the viewer headers are read", () => {
  assert.deepEqual(requestIngress(viaCloudFront(VIEWER), env), {
    ingress: "cloudfront",
    viewerIp: "203.0.113.7",
    rateLimitIp: "203.0.113.7",
    country: "BR",
    countryRegion: "SP",
    countryName: "Brazil",
    countryRegionName: "Sao Paulo",
    city: "S%C3%A3o%20Paulo",
    geoSource: "cloudfront",
  });
});

test("the second value of the rotation list is accepted too", () => {
  assert.equal(requestIngress(viaCloudFront(VIEWER, NEXT_SECRET), env).ingress, "cloudfront");
  // Only one value configured: just that one.
  assert.equal(requestIngress(viaCloudFront(VIEWER, NEXT_SECRET), configured({ [ORIGIN_VERIFY_HEADER_VALUES_ENV]: SECRET })).ingress, "direct");
});

test("one value per variable (ORIGIN_VERIFY_HEADER_VALUE_<n>, as ECS injects SSM parameters): each taken whole, alongside the list", () => {
  const COMMA = "0123456789abcdef,0123456789abcdef";
  const perVariable = { ORIGIN_VERIFY_HEADER_VALUE_0: SECRET, ORIGIN_VERIFY_HEADER_VALUE_1: COMMA } as NodeJS.ProcessEnv;
  assert.equal(requestIngress(viaCloudFront(VIEWER, SECRET), perVariable).ingress, "cloudfront");
  assert.equal(requestIngress(viaCloudFront(VIEWER, COMMA), perVariable).ingress, "cloudfront");
  assert.equal(requestIngress(viaCloudFront(VIEWER, "0123456789abcdef"), perVariable).ingress, "direct");
  assert.equal(requestIngress(viaCloudFront(VIEWER, NEXT_SECRET), configured({ ORIGIN_VERIFY_HEADER_VALUE_0: SECRET })).ingress, "cloudfront");
  // A variable that only looks like one is not read.
  assert.equal(requestIngress(viaCloudFront(VIEWER, SECRET), { ORIGIN_VERIFY_HEADER_VALUE_X: SECRET } as NodeJS.ProcessEnv).ingress, "direct");
});

test("a wrong secret, one of another length, or none: direct, keyed on req.ip, the visitor unknown, no CloudFront header is read", () => {
  const direct = { ingress: "direct", viewerIp: null, rateLimitIp: EDGE, country: null, countryRegion: null, countryName: null, countryRegionName: null, city: null, geoSource: "none" };
  for (const secret of [
    "0123456789abcdef0123456789abcdee", // same length, last byte off
    SECRET.slice(0, -1),
    `${SECRET}0`,
    "",
    `${SECRET},${NEXT_SECRET}`,
    SECRET.toUpperCase(),
    [SECRET, SECRET],
  ]) {
    assert.deepEqual(requestIngress(viaCloudFront(VIEWER, secret), env), direct, JSON.stringify(secret));
  }
  assert.deepEqual(requestIngress(req(VIEWER), env), direct, "no secret header");
});

test("spoofed CloudFront-Viewer-Address and CloudFront-Viewer-Country without the secret are ignored", () => {
  const spoofed = req({ "cloudfront-viewer-address": "198.51.100.66:443", "cloudfront-viewer-country": "DE", "x-forwarded-for": "198.51.100.66, 130.176.0.10" });
  assert.equal(clientIpForRateLimit(spoofed, env), EDGE);
  assert.equal(trustedViewerIp(spoofed, env), null, "req.ip may be Cloudflare's edge (its origin pulls carry no secret)");
  assert.equal(requestIngress(spoofed, env).country, null);
  assert.deepEqual(visitorOrigin(spoofed, env), { ip: null, location: null });
});

test("the header name comes from ORIGIN_VERIFY_HEADER_NAME, matched case-insensitively", () => {
  const named = configured({ [ORIGIN_VERIFY_HEADER_NAME_ENV]: "X-Raft-Edge" });
  assert.equal(requestIngress(req({ ...VIEWER, "x-raft-edge": SECRET }), named).ingress, "cloudfront");
  assert.equal(requestIngress(viaCloudFront(VIEWER), named).ingress, "direct", "the default name no longer counts");
});

test("no secret configured: the visitor is unknown and no location is read", () => {
  const none = {} as NodeJS.ProcessEnv;
  for (const request of [viaCloudFront(VIEWER), req(VIEWER)]) {
    const ingress = requestIngress(request, none);
    assert.equal(ingress.ingress, "direct");
    assert.equal(ingress.viewerIp, null, "req.ip may be CloudFront's edge");
    assert.equal(ingress.rateLimitIp, EDGE);
    assert.equal(ingress.country, null, "an unverified CloudFront-Viewer-Country is not believed");
    assert.equal(ingress.countryRegion, null);
    assert.equal(ingress.geoSource, "none");
  }
  // Nor with a secret configured and a request without it.
  assert.equal(requestIngress(req(VIEWER), env).country, null);
  // The GA port never reads them, secret or not.
  assert.equal(requestIngress(req(VIEWER, { socket: { localPort: 8443 } }), { [GA_INGRESS_LOCAL_PORT_ENV]: "8443" } as NodeJS.ProcessEnv).country, null);
  assert.equal(requestIngress(viaCloudFront(VIEWER, ""), { [ORIGIN_VERIFY_HEADER_VALUES_ENV]: " , " } as NodeJS.ProcessEnv).ingress, "direct", "blank values are not a secret");
});

test("the retired kill switch TRUST_CLOUDFRONT_VIEWER_HEADERS changes nothing: the secret alone decides", () => {
  for (const value of ["false", "true", ""]) {
    assert.equal(requestIngress(viaCloudFront(VIEWER), configured({ TRUST_CLOUDFRONT_VIEWER_HEADERS: value })).viewerIp, "203.0.113.7", value);
  }
});

test("the GA port: ga, req.ip is the visitor, and CloudFront headers are never read, even with the secret", () => {
  const ga = configured({ [GA_INGRESS_LOCAL_PORT_ENV]: "8443" });
  const onGa = { ...viaCloudFront(VIEWER), ip: "192.0.2.50", socket: { localPort: 8443 } };
  assert.deepEqual(requestIngress(onGa, ga), {
    ingress: "ga",
    viewerIp: "192.0.2.50",
    rateLimitIp: "192.0.2.50",
    country: null,
    countryRegion: null,
    countryName: null,
    countryRegionName: null,
    city: null,
    geoSource: "none",
  });
  assert.equal(requestIngress({ ...onGa, socket: { localPort: 3001 } }, ga).ingress, "cloudfront", "another port");
  assert.equal(requestIngress(onGa, env).ingress, "cloudfront", "unset: no ga");
  assert.equal(requestIngress(onGa, configured({ [GA_INGRESS_LOCAL_PORT_ENV]: "not-a-port" })).ingress, "cloudfront", "invalid: no ga");
});

test("cloudfront: CloudFront-Viewer-Address wins, for IPv4 and unbracketed IPv6", () => {
  assert.equal(clientIpForRateLimit(viaCloudFront({ "cloudfront-viewer-address": "203.0.113.7:46532" }), env), "203.0.113.7");
  assert.equal(clientIpForRateLimit(viaCloudFront({ "cloudfront-viewer-address": "2001:db8::1:46532" }), env), "2001:db8::1");
});

test("cloudfront: without the viewer header, the second X-Forwarded-For hop from the right is used, never a client-supplied one", () => {
  assert.equal(clientIpForRateLimit(viaCloudFront({ "x-forwarded-for": "203.0.113.7, 130.176.0.10" }), env), "203.0.113.7");
  assert.equal(
    clientIpForRateLimit(viaCloudFront({ "x-forwarded-for": "6.6.6.6, 7.7.7.7, 203.0.113.7, 130.176.0.10" }), env),
    "203.0.113.7",
    "hops the client prepended are ignored",
  );
});

test("cloudfront: malformed or missing viewer headers fall back to the edge for the limiters, and name no visitor", () => {
  const malformed: Array<Record<string, string>> = [{ "cloudfront-viewer-address": "not-an-ip:1" }, { "x-forwarded-for": "130.176.0.10" }, { "x-forwarded-for": "garbage, 130.176.0.10" }, {}];
  for (const headers of malformed) {
    assert.equal(clientIpForRateLimit(viaCloudFront(headers), env), EDGE, JSON.stringify(headers));
    assert.equal(trustedViewerIp(viaCloudFront(headers), env), null, JSON.stringify(headers));
  }
  assert.equal(clientIpForRateLimit({ ip: undefined, headers: { "x-origin-verify": SECRET } }, env), "unknown");
  assert.equal(clientIpForRateLimit({ ip: undefined, headers: undefined }, env), "unknown");
});

test("computed once per request", () => {
  const request = viaCloudFront(VIEWER);
  const first = requestIngress(request, env);
  assert.equal(requestIngress(request, env), first);
});

test("visitorOrigin: location from CloudFront's headers, only through our CloudFront", () => {
  const headers = {
    "cloudfront-viewer-address": "203.0.113.7:4000",
    "cloudfront-viewer-city": "S%C3%A3o%20Paulo%0D%0AX-Injected: 1",
    "cloudfront-viewer-country": "BR",
  };
  assert.deepEqual(visitorOrigin(viaCloudFront(headers), {} as NodeJS.ProcessEnv), { ip: null, location: null }, "no secret configured");
  assert.deepEqual(visitorOrigin(viaCloudFront(headers), env), { ip: "203.0.113.7", location: "São PauloX-Injected: 1, BR" });
  assert.deepEqual(visitorOrigin(viaCloudFront({ "cloudfront-viewer-country": "BR" }), env), { ip: null, location: null });
  assert.deepEqual(visitorOrigin(viaCloudFront({ "cloudfront-viewer-address": "203.0.113.7:4000" }), env), { ip: "203.0.113.7", location: null });
});

// The relayed API path (Hong Kong relay → GA → NLB → hop → internal ALB): the
// hop overwrites X-Forwarded-For with the PROXY source, the internal ALB
// appends the hop, so req.ip is the hop and the visitor is one before the last.
const HOP = "10.0.42.7";
const RELAY_SECRET = "relay0123456789abcdef0123456789ab";
const RELAY_NEXT = "relayfedcba9876543210fedcba98765";
const relayEnv = configured({ [RELAY_VERIFY_HEADER_VALUES_ENV]: `${RELAY_SECRET}, ${RELAY_NEXT}` });
const viaRelay = (headers: Record<string, string | string[]>, secret: string | string[] = RELAY_SECRET) =>
  ({ ip: HOP, headers: { ...headers, "x-relay-verify": secret } }) as IngressRequest;

test("relay: with the relay secret, ingress relay and the visitor is the X-Forwarded-For entry before the hop", () => {
  assert.deepEqual(requestIngress(viaRelay({ "x-forwarded-for": "203.0.113.9, 10.0.42.7" }), relayEnv), {
    ingress: "relay",
    viewerIp: "203.0.113.9",
    rateLimitIp: "203.0.113.9",
    country: null,
    countryRegion: null,
    countryName: null,
    countryRegionName: null,
    city: null,
    geoSource: "none",
  });
  assert.equal(requestIngress(viaRelay({ "x-forwarded-for": "2001:db8::9, 10.0.42.7" }, RELAY_NEXT), relayEnv).viewerIp, "2001:db8::9", "rotation value, IPv6");
});

test("relay: a forged client X-Forwarded-For never wins, and CloudFront headers are never read", () => {
  // Should the hop ever pass a client value through, the client's entries sit
  // further left: only the one before the hop counts.
  const forged = viaRelay({ ...VIEWER, "x-forwarded-for": "6.6.6.6, 7.7.7.7, 203.0.113.9, 10.0.42.7", "x-origin-verify": SECRET });
  const ingress = requestIngress(forged, relayEnv);
  assert.equal(ingress.ingress, "relay", "the relay secret is checked first");
  assert.equal(ingress.viewerIp, "203.0.113.9");
  assert.equal(ingress.country, null);
  assert.equal(clientIpForRateLimit(forged, relayEnv), "203.0.113.9");
});

test("relay: malformed or missing X-Forwarded-For names no visitor and keys on the hop", () => {
  for (const headers of [{ "x-forwarded-for": "10.0.42.7" }, { "x-forwarded-for": "garbage, 10.0.42.7" }, {}] as Array<Record<string, string>>) {
    assert.equal(trustedViewerIp(viaRelay(headers), relayEnv), null, JSON.stringify(headers));
    assert.equal(clientIpForRateLimit(viaRelay(headers), relayEnv), HOP, JSON.stringify(headers));
  }
});

test("relay: off until a relay value is configured; a wrong value is not relay", () => {
  const withXff = { "x-forwarded-for": "203.0.113.9, 10.0.42.7" };
  assert.equal(requestIngress(viaRelay(withXff), env).ingress, "direct", "unset");
  assert.equal(requestIngress(viaRelay(withXff), env).viewerIp, null);
  assert.equal(requestIngress(viaRelay(withXff, ""), configured({ [RELAY_VERIFY_HEADER_VALUES_ENV]: " , " })).ingress, "direct", "blank values are not a secret");
  for (const secret of [RELAY_SECRET.slice(0, -1), SECRET, [RELAY_SECRET, RELAY_SECRET]]) {
    assert.equal(requestIngress(viaRelay(withXff, secret), relayEnv).ingress, "direct", JSON.stringify(secret));
  }
  // The CloudFront secret in the relay header is not the relay secret, and the relay secret does not make a request cloudfront.
  assert.equal(requestIngress(viaCloudFront(VIEWER, RELAY_SECRET), relayEnv).ingress, "direct");
  // One value per variable, as ECS injects SSM parameters.
  assert.equal(requestIngress(viaRelay(withXff), { RELAY_VERIFY_HEADER_VALUE_0: RELAY_SECRET } as NodeJS.ProcessEnv).ingress, "relay");
});

test("relay: the header name comes from RELAY_VERIFY_HEADER_NAME, matched case-insensitively", () => {
  const named = { [RELAY_VERIFY_HEADER_VALUES_ENV]: RELAY_SECRET, [RELAY_VERIFY_HEADER_NAME_ENV]: "X-Raft-Relay" } as NodeJS.ProcessEnv;
  assert.equal(requestIngress({ ip: HOP, headers: { "x-raft-relay": RELAY_SECRET, "x-forwarded-for": "203.0.113.9, 10.0.42.7" } }, named).ingress, "relay");
  assert.equal(requestIngress(viaRelay({}), named).ingress, "direct", "the default name no longer counts");
});

test("relay: the GA port still wins (relayed traffic reaches the tasks through the internal ALB, not the GA port)", () => {
  const both = configured({ [RELAY_VERIFY_HEADER_VALUES_ENV]: RELAY_SECRET, [GA_INGRESS_LOCAL_PORT_ENV]: "8443" });
  assert.equal(requestIngress({ ...viaRelay({}), socket: { localPort: 8443 } }, both).ingress, "ga");
});

test("metric labels: a two-letter country, else none (bounds the {ingress, country} series)", () => {
  assert.equal(countryMetricLabel("HK"), "HK");
  for (const country of [null, "", "hk", "HKG", "H", "Hong Kong", "C1"]) assert.equal(countryMetricLabel(country), "none", String(country));
  assert.deepEqual(ingressMetricLabels(viaCloudFront(VIEWER), env), { ingress: "cloudfront", country: "BR" });
  assert.deepEqual(ingressMetricLabels(req({ "cloudfront-viewer-country": "BR" }), env), { ingress: "direct", country: "none" }, "a secret-failing direct request reads no geo");
  assert.deepEqual(ingressMetricLabels(viaCloudFront({ ...VIEWER, "cloudfront-viewer-country": "brazil" }), env), { ingress: "cloudfront", country: "none" });
});

test("upgradeIngressRequest: a raw handshake/upgrade request as Express's trust proxy 1 would see it", () => {
  const socket = { remoteAddress: "10.0.0.5", localPort: 3001 };
  assert.equal(upgradeIngressRequest({ headers: { "x-forwarded-for": "1.2.3.4, 198.51.100.9" }, socket }).ip, "198.51.100.9", "the right-most hop");
  assert.equal(upgradeIngressRequest({ headers: {}, socket }).ip, "10.0.0.5", "no forwarding header: the socket peer");
  assert.equal(upgradeIngressRequest({ headers: {} }).ip, "unknown");
  const viaGa = upgradeIngressRequest({ headers: { "x-forwarded-for": "203.0.113.9" }, socket: { remoteAddress: "10.0.0.5", localPort: 8443 } });
  assert.equal(requestIngress(viaGa, configured({ [GA_INGRESS_LOCAL_PORT_ENV]: "8443" })).ingress, "ga", "the local port reaches requestIngress");
  assert.deepEqual(
    ingressMetricLabels(upgradeIngressRequest({ headers: { ...VIEWER, "x-origin-verify": SECRET }, socket }), env),
    { ingress: "cloudfront", country: "BR" },
  );
});
