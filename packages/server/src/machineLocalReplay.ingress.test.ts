// A machine-local replay is decided again on the owner replica
// (lib/requestIngress.ts): the replayed headers must give it the same ingress
// and visitor as the first hop. The owner receives the replay on its private
// endpoint, not through the ALB, so with `trust proxy 1` its `req.ip` is the
// rightmost X-Forwarded-For hop of the replayed headers.
import assert from "node:assert/strict";
import type { IncomingHttpHeaders } from "node:http";
import type { Request } from "express";

import { buildReplayHeaders } from "./machineLocalReplay";
import {
  GA_INGRESS_LOCAL_PORT_ENV,
  ORIGIN_VERIFY_HEADER_NAME_ENV,
  ORIGIN_VERIFY_HEADER_VALUES_ENV,
  requestIngress,
  type IngressRequest,
} from "./lib/requestIngress";

const SECRET = "0123456789abcdef0123456789abcdef";
const SERVER_PORT = 3001;
const GA_PORT = 3002;
const env = {
  [ORIGIN_VERIFY_HEADER_NAME_ENV]: "X-Origin-Verify",
  [ORIGIN_VERIFY_HEADER_VALUES_ENV]: SECRET,
  [GA_INGRESS_LOCAL_PORT_ENV]: String(GA_PORT),
} as NodeJS.ProcessEnv;

const VISITOR = "203.0.113.7";
const EDGE = "130.176.0.10";

/** Express with `trust proxy 1`: the rightmost X-Forwarded-For hop, else the socket peer. */
function trustProxyOneIp(headers: IncomingHttpHeaders, socketPeer: string): string {
  const forwarded = headers["x-forwarded-for"];
  const hops = (Array.isArray(forwarded) ? forwarded.join(",") : forwarded ?? "")
    .split(",").map((hop) => hop.trim()).filter(Boolean);
  return hops.at(-1) ?? socketPeer;
}

function firstHop(headers: IncomingHttpHeaders, localPort: number): IngressRequest & Request {
  return {
    method: "GET",
    originalUrl: "/api/agents/agent-1/skills",
    url: "/api/agents/agent-1/skills",
    headers,
    ip: trustProxyOneIp(headers, "10.0.0.5"),
    socket: { localPort },
  } as unknown as IngressRequest & Request;
}

/** The owner replica's view of the replay: the replayed headers, from the first replica's private address. */
function ownerSide(req: Request): IngressRequest {
  const headers = Object.fromEntries(buildReplayHeaders(req, "machine-1", undefined).entries()) as IncomingHttpHeaders;
  return { headers, ip: trustProxyOneIp(headers, "10.0.0.9"), socket: { localPort: SERVER_PORT } };
}

test("a cloudfront request keeps its ingress, visitor and geolocation on the owner replica", () => {
  const req = firstHop({
    "x-origin-verify": SECRET,
    "x-forwarded-for": `1.2.3.4, ${VISITOR}, ${EDGE}`,
    "cloudfront-viewer-address": `${VISITOR}:46532`,
    "cloudfront-viewer-country": "BR",
    "cloudfront-viewer-country-region": "SP",
    "cloudfront-viewer-country-name": "Brazil",
    "cloudfront-viewer-country-region-name": "Sao Paulo",
    "cloudfront-viewer-city": "S%C3%A3o%20Paulo",
  }, SERVER_PORT);
  const owner = ownerSide(req);
  assert.equal(owner.headers?.["x-origin-verify"], SECRET);
  assert.equal(owner.ip, EDGE);

  const first = requestIngress(req, env);
  assert.equal(first.ingress, "cloudfront");
  assert.equal(first.viewerIp, VISITOR);
  assert.deepEqual(requestIngress(owner, env), first);
});

test("a cloudfront request with no CloudFront-Viewer-Address keeps the X-Forwarded-For visitor on the owner replica", () => {
  const req = firstHop({ "x-origin-verify": SECRET, "x-forwarded-for": `${VISITOR}, ${EDGE}` }, SERVER_PORT);
  const first = requestIngress(req, env);
  assert.equal(first.viewerIp, VISITOR);
  assert.deepEqual(requestIngress(ownerSide(req), env), first);
});

test("a direct request keeps its ingress and rate-limit address on the owner replica; its visitor is unknown on both", () => {
  // The client sent a forged hop; the ALB appended the visitor.
  const req = firstHop({ "x-forwarded-for": `198.51.100.99, ${VISITOR}` }, SERVER_PORT);
  const owner = ownerSide(req);
  assert.equal(owner.ip, VISITOR);

  const first = requestIngress(req, env);
  assert.deepEqual({ ingress: first.ingress, viewerIp: first.viewerIp, rateLimitIp: first.rateLimitIp }, {
    ingress: "direct",
    viewerIp: null,
    rateLimitIp: VISITOR,
  });
  assert.deepEqual(requestIngress(owner, env), first);
});

test("a GA request is direct on the owner replica: the same rate-limit address, its visitor unknown there", () => {
  const req = firstHop({ "x-forwarded-for": VISITOR }, GA_PORT);
  const first = requestIngress(req, env);
  assert.equal(first.ingress, "ga");

  const onOwner = requestIngress(ownerSide(req), env);
  assert.equal(onOwner.ingress, "direct");
  assert.equal(first.viewerIp, VISITOR);
  // The replay arrives on the server port without the secret: direct, so no
  // visitor is believed (#wg-rbac:#128 989116c5). The limiter key is kept.
  assert.equal(onOwner.viewerIp, null);
  assert.equal(onOwner.rateLimitIp, VISITOR);
  assert.equal(onOwner.rateLimitIp, first.rateLimitIp);
});
