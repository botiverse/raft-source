import { requestIngress, type IngressRequest } from "./requestIngress";

// Where a request came from, for a person to check against where they are
// (the device-login approval page). The address is the visitor's by the
// ingress rule (lib/requestIngress.ts): CloudFront's viewer header for a
// request through our CloudFront, `req.ip` for a direct one, nothing when the
// server can't tell (then every field is null and the page says so).
//
// Location is CloudFront's geolocation headers (city, region, country), read
// only for a request through our CloudFront, and forwarded only when the
// distribution's origin request policy includes them; on `ga` and `relay` it
// is the GeoIP lookup of the visitor's address (lib/geoIp.ts).
// Storing these is a security-only decision (Tenny, device login): they live
// on the record they describe and are cleared after 30 days.

export type VisitorOrigin = {
  ip: string | null;
  /** "Seattle, Washington, United States", from whichever parts CloudFront sent. */
  location: string | null;
};

const MAX_PART_LENGTH = 80;

function headerText(raw: string | null): string | null {
  if (!raw) return null;
  let text = raw;
  // CloudFront percent-encodes non-ASCII city and region names.
  if (/%[0-9A-Fa-f]{2}/.test(text)) {
    try {
      text = decodeURIComponent(text);
    } catch {
      return null;
    }
  }
  text = Array.from(text).filter((ch) => {
    const code = ch.codePointAt(0)!;
    return code >= 0x20 && code !== 0x7f;
  }).join("").trim();
  if (!text) return null;
  return text.length > MAX_PART_LENGTH ? text.slice(0, MAX_PART_LENGTH) : text;
}

export function visitorOrigin(req: IngressRequest, env: NodeJS.ProcessEnv = process.env): VisitorOrigin {
  const ingress = requestIngress(req, env);
  const ip = ingress.viewerIp;
  if (ip === null) return { ip: null, location: null };
  const parts = [
    headerText(ingress.city),
    headerText(ingress.countryRegionName),
    headerText(ingress.countryName) ?? headerText(ingress.country),
  ].filter((part): part is string => part !== null);
  return { ip, location: parts.length > 0 ? parts.join(", ") : null };
}
