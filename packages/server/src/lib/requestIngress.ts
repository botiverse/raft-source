import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";
import { isIP } from "node:net";

// Which way a request reached this server, and so which of its headers may be
// believed (Tenny, architecture owner). The one place that decides it; every
// reader of the visitor's address or CloudFront's geolocation goes through
// requestIngress().
//
// - `cloudfront`: the request carries our CloudFront's secret origin header
//   (ORIGIN_VERIFY_HEADER_NAME, one of ORIGIN_VERIFY_HEADER_VALUES: a list, so
//   the secret can rotate; infra/aws-server/modules/server-service). Only then
//   are CloudFront's viewer headers read: CloudFront-Viewer-Address (else the
//   second X-Forwarded-For hop from the right), country, region and city.
//   `req.ip` (`trust proxy 1`) is CloudFront's edge here, never the visitor.
// - `ga`: it arrived on GA_INGRESS_LOCAL_PORT (the Global Accelerator listener).
//   `req.ip` is the visitor; CloudFront headers are never read, even with the
//   secret.
// - `direct`: anything else. CloudFront headers are never read, and the
//   visitor is unknown (viewerIp null): in production nothing reaches the
//   origin directly except Cloudflare's origin pulls (legacy daemons on
//   api.slock.ai, health probes), whose `req.ip` is Cloudflare's edge, not a
//   person (#wg-rbac:#128 989116c5). The rate limiters key on `req.ip`.
//
// With no secret configured every request is `direct`, but this server can't
// tell a direct caller from one behind CloudFront, so the visitor is unknown
// (viewerIp null) and the rate limiters key on `req.ip`. TRANSITION: until
// production has the secret, country and region are still read in this case,
// as before (see computeIngress).
//
// TRUST_CLOUDFRONT_VIEWER_HEADERS=false is a kill switch: requests are still
// labelled `cloudfront`, but the viewer headers are not read. Any other value
// (or none) lets the secret decide. Remove the switch one release after this
// ships.
//
// The secret is compared in constant time and never leaves this module: not in
// a log, a span, a metric or an error.

export const ORIGIN_VERIFY_HEADER_NAME_ENV = "ORIGIN_VERIFY_HEADER_NAME";
export const ORIGIN_VERIFY_HEADER_VALUES_ENV = "ORIGIN_VERIFY_HEADER_VALUES";
/**
 * One accepted value per variable (ORIGIN_VERIFY_HEADER_VALUE_0, _1, ...), as
 * ECS injects one SSM parameter per variable during a rotation; each is taken
 * whole, so a value may contain a comma. Read alongside the comma list.
 */
export const ORIGIN_VERIFY_HEADER_VALUE_ENV_PATTERN = /^ORIGIN_VERIFY_HEADER_VALUE_\d+$/;
export const GA_INGRESS_LOCAL_PORT_ENV = "GA_INGRESS_LOCAL_PORT";
export const TRUST_CLOUDFRONT_VIEWER_HEADERS_ENV = "TRUST_CLOUDFRONT_VIEWER_HEADERS";
/** The infra module's default for `origin_verify_header_name`. */
export const DEFAULT_ORIGIN_VERIFY_HEADER_NAME = "x-origin-verify";

export const INGRESSES = ["cloudfront", "direct", "ga"] as const;
export type Ingress = (typeof INGRESSES)[number];

/** An Express request, or the WebSocket upgrade's `{ ip, headers, socket }`. */
export type IngressRequest = {
  ip?: string | undefined;
  headers?: IncomingHttpHeaders | undefined;
  socket?: { localPort?: number | undefined } | null | undefined;
};

export type RequestIngress = {
  ingress: Ingress;
  /** The visitor's address, or null when this server can't tell. Never CloudFront's edge. */
  viewerIp: string | null;
  /** What the IP rate limiters key on: viewerIp, else `req.ip`, else "unknown". */
  rateLimitIp: string;
  /** CloudFront's geolocation headers, as sent; all null unless the viewer headers are trusted. */
  country: string | null;
  countryRegion: string | null;
  countryName: string | null;
  countryRegionName: string | null;
  city: string | null;
};

type IngressConfig = {
  headerName: string;
  /** SHA-256 of each accepted value: equal-length buffers for timingSafeEqual, whatever was sent. */
  secretDigests: Buffer[];
  gaPort: number | null;
  viewerHeadersOff: boolean;
};

let cachedConfig: { key: string; config: IngressConfig } | null = null;

function configOf(env: NodeJS.ProcessEnv): IngressConfig {
  const raw = [
    env[ORIGIN_VERIFY_HEADER_NAME_ENV],
    env[ORIGIN_VERIFY_HEADER_VALUES_ENV],
    env[GA_INGRESS_LOCAL_PORT_ENV],
    env[TRUST_CLOUDFRONT_VIEWER_HEADERS_ENV],
  ];
  const singleValues = Object.keys(env)
    .filter((name) => ORIGIN_VERIFY_HEADER_VALUE_ENV_PATTERN.test(name))
    .sort()
    .map((name) => env[name]?.trim() ?? "")
    .filter(Boolean);
  const key = JSON.stringify([...raw, singleValues]);
  if (cachedConfig?.key === key) return cachedConfig.config;
  const [name, values, port, trust] = raw;
  const portNumber = Number(port?.trim());
  const config: IngressConfig = {
    headerName: name?.trim().toLowerCase() || DEFAULT_ORIGIN_VERIFY_HEADER_NAME,
    secretDigests: [...(values ?? "").split(",").map((value) => value.trim()).filter(Boolean), ...singleValues].map(digest),
    gaPort: port?.trim() && Number.isInteger(portNumber) && portNumber > 0 && portNumber < 65536 ? portNumber : null,
    viewerHeadersOff: trust?.trim() === "false",
  };
  cachedConfig = { key, config };
  return config;
}

function digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

/** Whether `sent` is one of the accepted values. Every value is compared, in constant time. */
function carriesSecret(sent: string | string[] | undefined, digests: readonly Buffer[]): boolean {
  if (typeof sent !== "string" || digests.length === 0) return false;
  const sentDigest = digest(sent);
  let matched = false;
  for (const accepted of digests) matched = timingSafeEqual(sentDigest, accepted) || matched;
  return matched;
}

/** `CloudFront-Viewer-Address` is `<ip>:<port>`; IPv6 is unbracketed, so the port follows the last colon. */
function viewerAddressIp(header: string | string[] | undefined): string | null {
  const value = (Array.isArray(header) ? header[0] : header)?.trim();
  if (!value) return null;
  const separator = value.lastIndexOf(":");
  if (separator <= 0) return null;
  const ip = value.slice(0, separator);
  return isIP(ip) ? ip : null;
}

/**
 * X-Forwarded-For as the ALB delivers it: `<client-supplied...>, <viewer>, <edge>`.
 * CloudFront keeps whatever the client sent and appends the viewer; the ALB
 * appends the CloudFront edge. The viewer is therefore second from the right;
 * anything further left is client-controlled.
 */
function forwardedForViewerIp(header: string | string[] | undefined): string | null {
  const value = Array.isArray(header) ? header.join(",") : header;
  if (!value) return null;
  const hops = value.split(",").map((hop) => hop.trim()).filter(Boolean);
  if (hops.length < 2) return null;
  const ip = hops[hops.length - 2]!;
  return isIP(ip) ? ip : null;
}

function headerValue(header: string | string[] | undefined): string | null {
  const value = Array.isArray(header) ? header[0] : header;
  return value ? value : null;
}

const NO_GEO = { country: null, countryRegion: null, countryName: null, countryRegionName: null, city: null } as const;

function computeIngress(req: IngressRequest, env: NodeJS.ProcessEnv): RequestIngress {
  const config = configOf(env);
  const headers = req.headers ?? {};
  const proxyIp = req.ip ?? "unknown";
  const secretConfigured = config.secretDigests.length > 0;

  if (config.gaPort !== null && req.socket?.localPort === config.gaPort) {
    return { ingress: "ga", viewerIp: req.ip ?? null, rateLimitIp: proxyIp, ...NO_GEO };
  }
  if (!carriesSecret(headers[config.headerName], config.secretDigests)) {
    // Without a configured secret a CloudFront request looks direct, and its
    // `req.ip` is the edge: the visitor is unknown.
    if (secretConfigured) return { ingress: "direct", viewerIp: null, rateLimitIp: proxyIp, ...NO_GEO };
    // TRANSITION (Tenny, #wg-rbac:#128 f07e2797): production has no origin
    // secret yet. Until it does, country and region are read as before this
    // rule existed (unverified, for statistics and the public page's cookie
    // question only), so shipping this never blanks them; the visitor's
    // address is still not believed. Delete this branch once production
    // injects the secret (Arkbriar's origin-verify task).
    return { ingress: "direct", viewerIp: null, rateLimitIp: proxyIp, ...geoHeaders(headers) };
  }
  if (config.viewerHeadersOff) {
    return { ingress: "cloudfront", viewerIp: null, rateLimitIp: proxyIp, ...NO_GEO };
  }
  const viewerIp = viewerAddressIp(headers["cloudfront-viewer-address"]) ?? forwardedForViewerIp(headers["x-forwarded-for"]);
  return {
    ingress: "cloudfront",
    viewerIp,
    rateLimitIp: viewerIp ?? proxyIp,
    ...geoHeaders(headers),
  };
}

function geoHeaders(headers: IncomingHttpHeaders): Pick<RequestIngress, "country" | "countryRegion" | "countryName" | "countryRegionName" | "city"> {
  return {
    country: headerValue(headers["cloudfront-viewer-country"]),
    countryRegion: headerValue(headers["cloudfront-viewer-country-region"]),
    countryName: headerValue(headers["cloudfront-viewer-country-name"]),
    countryRegionName: headerValue(headers["cloudfront-viewer-country-region-name"]),
    city: headerValue(headers["cloudfront-viewer-city"]),
  };
}

const perRequest = new WeakMap<object, { env: NodeJS.ProcessEnv; ingress: RequestIngress }>();

/** The request's ingress and what it may be believed about, computed once per request. */
export function requestIngress(req: IngressRequest, env: NodeJS.ProcessEnv = process.env): RequestIngress {
  const cached = perRequest.get(req);
  if (cached && cached.env === env) return cached.ingress;
  const ingress = computeIngress(req, env);
  perRequest.set(req, { env, ingress });
  return ingress;
}
