import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";
import { isIP } from "node:net";
import { lookupGeoIp } from "./geoIp";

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
// - `ga`: it arrived on GA_INGRESS_LOCAL_PORT (the Global Accelerator listener:
//   GA → internal ALB :443 → this port; server.ts listens on it beside PORT).
//   `req.ip` is the visitor; CloudFront headers are never read, even with the
//   secret.
// - `relay`: the request carries the relay hop's own secret header
//   (RELAY_VERIFY_HEADER_NAME, one of RELAY_VERIFY_HEADER_VALUES or
//   RELAY_VERIFY_HEADER_VALUE_<n>; the relayed API path, Hong Kong relay → GA
//   → NLB → the TLS-terminating hop → internal ALB, design note
//   9v3NvP1XRgEpdB7ro3ZUww). The hop accepts PROXY (v1 or v2) only from the relay,
//   strips any client-sent X-Forwarded-For and both secret headers, and sets
//   X-Forwarded-For to the PROXY source; the internal ALB then appends the
//   hop's address. So the visitor is the entry one before the last, and
//   `req.ip` (`trust proxy 1`) is the hop. Checked before the CloudFront
//   secret; CloudFront headers are never read. Unset: no request is `relay`.
// - `direct`: anything else. CloudFront headers are never read, and the
//   visitor is unknown (viewerIp null): in production nothing reaches the
//   origin directly except Cloudflare's origin pulls (legacy daemons on
//   api.slock.ai, health probes), whose `req.ip` is Cloudflare's edge, not a
//   person (#wg-rbac:#128 989116c5). The rate limiters key on `req.ip`.
//
// With no secret configured every request is `direct`, but this server can't
// tell a direct caller from one behind CloudFront, so the visitor is unknown
// (viewerIp null), no location is read, and the rate limiters key on `req.ip`.
//
// Geolocation: from CloudFront's viewer headers on `cloudfront`, geo_source
// `cloudfront`; from a GeoLite2
// lookup of viewerIp on `ga` and `relay` (lib/geoIp.ts), geo_source `geoip`,
// so a relayed visitor is located by the PROXY-derived address, never the
// hop's. No database, or no record: every field null, geo_source `none`.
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
export const RELAY_VERIFY_HEADER_NAME_ENV = "RELAY_VERIFY_HEADER_NAME";
export const RELAY_VERIFY_HEADER_VALUES_ENV = "RELAY_VERIFY_HEADER_VALUES";
/** One accepted relay value per variable, like ORIGIN_VERIFY_HEADER_VALUE_<n>. */
export const RELAY_VERIFY_HEADER_VALUE_ENV_PATTERN = /^RELAY_VERIFY_HEADER_VALUE_\d+$/;
/** The design note's header name. */
export const DEFAULT_RELAY_VERIFY_HEADER_NAME = "x-relay-verify";
/** The infra module's default for `origin_verify_header_name`. */
export const DEFAULT_ORIGIN_VERIFY_HEADER_NAME = "x-origin-verify";

export const INGRESSES = ["cloudfront", "direct", "ga", "relay"] as const;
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
  /**
   * The visitor's location: CloudFront's geolocation headers as sent (only on
   * `cloudfront`), or the GeoIP lookup of viewerIp on `ga`
   * and `relay`; all null when unknown.
   */
  country: string | null;
  countryRegion: string | null;
  countryName: string | null;
  countryRegionName: string | null;
  city: string | null;
  /** Where the location came from (telemetry `geo_source`), `none` when it is unknown. */
  geoSource: GeoSource;
};

export const GEO_SOURCES = ["cloudfront", "geoip", "none"] as const;
export type GeoSource = (typeof GEO_SOURCES)[number];

type IngressConfig = {
  headerName: string;
  /** SHA-256 of each accepted value: equal-length buffers for timingSafeEqual, whatever was sent. */
  secretDigests: Buffer[];
  relayHeaderName: string;
  /** SHA-256 of each accepted relay value; empty: no request is `relay`. */
  relaySecretDigests: Buffer[];
  gaPort: number | null;
};

let cachedConfig: { key: string; config: IngressConfig } | null = null;

function configOf(env: NodeJS.ProcessEnv): IngressConfig {
  const raw = [
    env[ORIGIN_VERIFY_HEADER_NAME_ENV],
    env[ORIGIN_VERIFY_HEADER_VALUES_ENV],
    env[GA_INGRESS_LOCAL_PORT_ENV],
    env[RELAY_VERIFY_HEADER_NAME_ENV],
    env[RELAY_VERIFY_HEADER_VALUES_ENV],
  ];
  const perVariable = (pattern: RegExp) =>
    Object.keys(env)
      .filter((name) => pattern.test(name))
      .sort()
      .map((name) => env[name]?.trim() ?? "")
      .filter(Boolean);
  const singleValues = perVariable(ORIGIN_VERIFY_HEADER_VALUE_ENV_PATTERN);
  const relaySingleValues = perVariable(RELAY_VERIFY_HEADER_VALUE_ENV_PATTERN);
  const key = JSON.stringify([...raw, singleValues, relaySingleValues]);
  if (cachedConfig?.key === key) return cachedConfig.config;
  const [name, values, port, relayName, relayValues] = raw;
  const list = (value: string | undefined) => (value ?? "").split(",").map((item) => item.trim()).filter(Boolean);
  const portNumber = Number(port?.trim());
  const config: IngressConfig = {
    headerName: name?.trim().toLowerCase() || DEFAULT_ORIGIN_VERIFY_HEADER_NAME,
    secretDigests: [...list(values), ...singleValues].map(digest),
    relayHeaderName: relayName?.trim().toLowerCase() || DEFAULT_RELAY_VERIFY_HEADER_NAME,
    relaySecretDigests: [...list(relayValues), ...relaySingleValues].map(digest),
    gaPort: port?.trim() && Number.isInteger(portNumber) && portNumber > 0 && portNumber < 65536 ? portNumber : null,
  };
  cachedConfig = { key, config };
  return config;
}

/** GA_INGRESS_LOCAL_PORT as requestIngress reads it: a valid port, or null (no `ga`, no second listener). */
export function gaIngressLocalPort(env: NodeJS.ProcessEnv = process.env): number | null {
  return configOf(env).gaPort;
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
 * anything further left is client-controlled. On `relay` the hop overwrites
 * the header with `<viewer>` and the internal ALB appends the hop: the same
 * position, and the same one trusted hop counted from the right.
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

const NO_GEO = { country: null, countryRegion: null, countryName: null, countryRegionName: null, city: null, geoSource: "none" } as const;

/** GeoIP on the trusted visitor address (`ga`, `relay` only); unknown fails safe to NO_GEO. */
function geoIpOf(viewerIp: string | null): GeoFields {
  const location = lookupGeoIp(viewerIp);
  return location ? { ...location, geoSource: "geoip" } : NO_GEO;
}

function computeIngress(req: IngressRequest, env: NodeJS.ProcessEnv): RequestIngress {
  const config = configOf(env);
  const headers = req.headers ?? {};
  const proxyIp = req.ip ?? "unknown";

  if (config.gaPort !== null && req.socket?.localPort === config.gaPort) {
    const viewerIp = req.ip ?? null;
    return { ingress: "ga", viewerIp, rateLimitIp: proxyIp, ...geoIpOf(viewerIp) };
  }
  if (carriesSecret(headers[config.relayHeaderName], config.relaySecretDigests)) {
    const viewerIp = forwardedForViewerIp(headers["x-forwarded-for"]);
    // Never the hop's address (`req.ip`): no visitor, no lookup.
    return { ingress: "relay", viewerIp, rateLimitIp: viewerIp ?? proxyIp, ...geoIpOf(viewerIp) };
  }
  if (!carriesSecret(headers[config.headerName], config.secretDigests)) {
    // Not our CloudFront (or no secret configured, so this server can't tell):
    // its `req.ip` may be an edge, the visitor is unknown, no location is read.
    return { ingress: "direct", viewerIp: null, rateLimitIp: proxyIp, ...NO_GEO };
  }
  const viewerIp = viewerAddressIp(headers["cloudfront-viewer-address"]) ?? forwardedForViewerIp(headers["x-forwarded-for"]);
  return {
    ingress: "cloudfront",
    viewerIp,
    rateLimitIp: viewerIp ?? proxyIp,
    ...geoHeaders(headers),
  };
}

type GeoFields = Pick<RequestIngress, "country" | "countryRegion" | "countryName" | "countryRegionName" | "city" | "geoSource">;

function geoHeaders(headers: IncomingHttpHeaders): GeoFields {
  const country = headerValue(headers["cloudfront-viewer-country"]);
  return {
    geoSource: country ? "cloudfront" : "none",
    country,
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

/**
 * The metric label for a viewer country: a two-letter code, else `none` (no
 * geo read, or a header that is not a code). Bounds the label set; every
 * `{ingress, country}` metric uses it.
 */
export function countryMetricLabel(country: string | null): string {
  return country && /^[A-Z]{2}$/.test(country) ? country : "none";
}

export type IngressMetricLabels = { ingress: Ingress; country: string };

/** The `{ingress, country}` metric labels for a request (requestIngress, countryMetricLabel). */
export function ingressMetricLabels(req: IngressRequest, env: NodeJS.ProcessEnv = process.env): IngressMetricLabels {
  const { ingress, country } = requestIngress(req, env);
  return { ingress, country: countryMetricLabel(country) };
}

/**
 * A raw upgrade/handshake request (no Express) as requestIngress reads it:
 * `ip` is what Express's `trust proxy 1` would give, the right-most
 * X-Forwarded-For hop, else the socket peer.
 */
export function upgradeIngressRequest(request: { headers: IncomingHttpHeaders; socket?: { remoteAddress?: string | undefined; localPort?: number | undefined } | null }): IngressRequest {
  const forwarded = request.headers["x-forwarded-for"];
  const hops = (Array.isArray(forwarded) ? forwarded.join(",") : forwarded ?? "").split(",").map((hop) => hop.trim()).filter(Boolean);
  const ip = hops.at(-1) ?? request.socket?.remoteAddress ?? "unknown";
  return { ip, headers: request.headers, socket: request.socket };
}
