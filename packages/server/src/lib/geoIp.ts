import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { access, mkdir, rename, rm } from "node:fs/promises";
import { isIP } from "node:net";
import { dirname } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { GetObjectCommand, S3Client } from "@aws-sdk/client-s3";
import maxmind, { type CityResponse } from "maxmind";
import { geoIpDatabaseBuildTimestampSeconds } from "../metrics";

// Server-side viewer geolocation for the ingresses CloudFront does not front
// (`ga`, `relay`; design "API off CloudFront" v3 section 4, #371 / #381). Only
// requestIngress calls lookupGeoIp, and only with the trusted visitor address
// it derived (GA: `req.ip`; relay: the PROXY-derived X-Forwarded-For entry
// before the hop), never the hop's or the relay's address.
//
// Attribution: IP Geolocation by DB-IP (https://db-ip.com), licensed under
// CC BY 4.0, merged at build time with APNIC delegated mainland China (`CN`)
// ranges. Loaded once in the background at process startup from
// GEOIP_CITY_DB_PATH (optionally fetched from GEOIP_CITY_S3_URI within a 60s
// timeout without blocking `server.listen`); monthly S3 refreshes take effect
// on the next deployment or task restart. While loading, or when unset,
// unreachable, missing `x-amz-meta-sha256` or absent, every lookup returns
// unknown (`country: null`), which the public page treats as "ask"
// (publicVisitorRegion.ts) and which the metrics count as `none`.

export const GEOIP_CITY_DB_PATH_ENV = "GEOIP_CITY_DB_PATH";
export const GEOIP_CITY_S3_URI_ENV = "GEOIP_CITY_S3_URI";
export const GEOIP_CITY_S3_REGION_ENV = "GEOIP_CITY_S3_REGION";
export const GEOIP_CITY_S3_TIMEOUT_MS_ENV = "GEOIP_CITY_S3_TIMEOUT_MS";
export const DEFAULT_GEOIP_S3_TIMEOUT_MS = 60_000;

const S3_URI_PATTERN = /^s3:\/\/([a-z0-9][a-z0-9.-]{1,61}[a-z0-9])\/([A-Za-z0-9._/-]+)$/;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;

export type GeoIpLocation = {
  /** ISO 3166-1 alpha-2, like CloudFront-Viewer-Country. */
  country: string | null;
  /** First-level ISO 3166-2 subdivision code without the country (e.g. "QC"), like CloudFront-Viewer-Country-Region. */
  countryRegion: string | null;
  countryName: string | null;
  countryRegionName: string | null;
  city: string | null;
};

type CityReader = { get(ip: string): CityResponse | null };

export type GeoIpS3Body =
  | AsyncIterable<Uint8Array>
  | { transformToByteArray(): Promise<Uint8Array> };

export interface GeoIpS3Client {
  send(
    command: GetObjectCommand,
    options?: { abortSignal?: AbortSignal },
  ): Promise<{ Body?: GeoIpS3Body; Metadata?: Record<string, string> }>;
}

export interface LoadGeoIpOptions {
  s3Client?: GeoIpS3Client;
  s3TimeoutMs?: number;
}

export type GeoIpStatus = "unconfigured" | "missing" | "failed" | "loaded";

let reader: CityReader | null = null;

function parseGeoIpS3Uri(uri: string): { bucket: string; key: string } | null {
  const match = S3_URI_PATTERN.exec(uri);
  if (!match) return null;
  const bucket = match[1]!;
  const key = match[2]!;
  if (key.startsWith("/") || key.endsWith("/") || key.includes("//") || key.includes("..")) {
    return null;
  }
  return { bucket, key };
}

function resolveS3TimeoutMs(env: NodeJS.ProcessEnv, options: LoadGeoIpOptions): number {
  if (options.s3TimeoutMs !== undefined) return options.s3TimeoutMs;
  const raw = env[GEOIP_CITY_S3_TIMEOUT_MS_ENV]?.trim();
  if (raw && /^\d+$/.test(raw)) {
    const parsed = Number(raw);
    if (parsed >= 100 && parsed <= 120_000) return parsed;
  }
  return DEFAULT_GEOIP_S3_TIMEOUT_MS;
}

async function fetchGeoIpDatabaseFromS3(
  s3Uri: string,
  targetPath: string,
  env: NodeJS.ProcessEnv,
  log: Pick<Console, "log" | "warn">,
  options: LoadGeoIpOptions,
): Promise<void> {
  const parsed = parseGeoIpS3Uri(s3Uri);
  if (!parsed) {
    log.warn(`[GeoIP] invalid ${GEOIP_CITY_S3_URI_ENV} (${s3Uri}); continuing with local path`);
    return;
  }

  // Never read S3_REGION or S3_ENDPOINT: those configure Cloudflare R2 object storage.
  const region =
    env[GEOIP_CITY_S3_REGION_ENV]?.trim() ||
    env.AWS_REGION?.trim() ||
    env.AWS_DEFAULT_REGION?.trim();
  if (!options.s3Client && !region) {
    log.warn(`[GeoIP] ${GEOIP_CITY_S3_URI_ENV} is set without ${GEOIP_CITY_S3_REGION_ENV} or AWS_REGION; continuing with local path`);
    return;
  }

  const timeoutMs = resolveS3TimeoutMs(env, options);
  const startedAt = Date.now();
  let receivedBytes = 0;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error(`GeoIP S3 fetch timed out after ${timeoutMs}ms`);
      controller.abort(err);
      reject(err);
    }, timeoutMs);
    timer.unref?.();
  });

  const tmpPath = `${targetPath}.tmp.${process.pid}.${startedAt}`;
  const runFetch = async (): Promise<void> => {
    let renamed = false;
    try {
      await mkdir(dirname(targetPath), { recursive: true });
      const client: GeoIpS3Client = options.s3Client ?? new S3Client({ region });
      const response = await client.send(
        new GetObjectCommand({ Bucket: parsed.bucket, Key: parsed.key }),
        { abortSignal: controller.signal },
      );
      if (!response.Body) {
        throw new Error("S3 returned an empty response body");
      }

      // Require x-amz-meta-sha256 on every S3-fetched GeoIP database so an
      // unverified or unannotated object is never opened.
      const expectedSha256 = response.Metadata?.sha256?.trim().toLowerCase();
      if (!expectedSha256 || !SHA256_HEX_PATTERN.test(expectedSha256)) {
        throw new Error("GeoIP S3 object is missing valid x-amz-meta-sha256 metadata");
      }

      const hash = createHash("sha256");
      const sourceStream =
        Symbol.asyncIterator in response.Body
          ? Readable.from(response.Body)
          : Readable.from([Buffer.from(await response.Body.transformToByteArray())]);
      const hashTap = new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          receivedBytes += chunk.byteLength;
          hash.update(chunk);
          callback(null, chunk);
        },
      });
      await pipeline(
        sourceStream,
        hashTap,
        createWriteStream(tmpPath, { mode: 0o600, highWaterMark: 1024 * 1024 }),
        { signal: controller.signal },
      );

      const actualSha256 = hash.digest("hex");
      if (actualSha256 !== expectedSha256) {
        throw new Error(`SHA-256 mismatch on GeoIP object (expected ${expectedSha256}, got ${actualSha256})`);
      }

      controller.signal.throwIfAborted();
      await rename(tmpPath, targetPath);
      renamed = true;
      log.log(`[GeoIP] fetched ${s3Uri} (${receivedBytes} bytes in ${Date.now() - startedAt}ms)`);
    } finally {
      if (!renamed) {
        await rm(tmpPath, { force: true }).catch(() => {});
      }
    }
  };

  const fetchPromise = runFetch();
  fetchPromise.catch(() => {});
  try {
    await Promise.race([fetchPromise, timeoutPromise]);
  } catch (err) {
    log.warn(
      `[GeoIP] could not fetch ${s3Uri} after ${Date.now() - startedAt}ms (${receivedBytes} bytes received, budget ${timeoutMs}ms); continuing with local path:`,
      err,
    );
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Opens the GeoIP City `.mmdb` database once at startup. Never throws: an unset
 * path, a timed-out/failed S3 fetch, an absent file or an unreadable one leave
 * the lookup off (every visitor unknown), and the server starts as before.
 */
export async function loadGeoIpDatabase(
  env: NodeJS.ProcessEnv = process.env,
  log: Pick<Console, "log" | "warn"> = console,
  options: LoadGeoIpOptions = {},
): Promise<GeoIpStatus> {
  const path = env[GEOIP_CITY_DB_PATH_ENV]?.trim();
  const s3Uri = env[GEOIP_CITY_S3_URI_ENV]?.trim();
  reader = null;
  // 0 until a database is loaded: a missing or stale file shows on the gauge.
  geoIpDatabaseBuildTimestampSeconds.set(0);
  if (!path) return "unconfigured";

  if (s3Uri) {
    await fetchGeoIpDatabaseFromS3(s3Uri, path, env, log, options);
  }

  try {
    await access(path);
  } catch {
    log.warn(`[GeoIP] ${GEOIP_CITY_DB_PATH_ENV} is set but the file is absent; ga/relay visitors have no country`);
    return "missing";
  }
  try {
    // Loaded once at startup (no file watch): monthly S3 refreshes take effect on the next deploy or task restart.
    const opened = await maxmind.open<CityResponse>(path, { cache: { max: 10_000 } });
    reader = opened;
    const builtAt = opened.metadata.buildEpoch;
    geoIpDatabaseBuildTimestampSeconds.set(Math.floor(builtAt.getTime() / 1000));
    log.log(
      `[GeoIP] GeoIP City database loaded (built ${builtAt.toISOString()}; IP Geolocation by DB-IP https://db-ip.com, CN ranges from APNIC)`,
    );
    return "loaded";
  } catch (err) {
    log.warn(`[GeoIP] could not open the database at ${GEOIP_CITY_DB_PATH_ENV}; ga/relay visitors have no country:`, err);
    return "failed";
  }
}

/** Tests only: a stand-in reader, or null for none. */
export function setGeoIpReaderForTest(next: CityReader | null): void {
  reader = next;
}

/** `::ffff:203.0.113.7` → `203.0.113.7`, so an IPv4 visitor seen on a dual-stack socket matches the IPv4 tree. */
function normalized(ip: string): string {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  return mapped ? mapped[1]! : ip;
}

/** The visitor's location, or null when unknown (no database, an invalid or private address, no record, a reader error). */
export function lookupGeoIp(ip: string | null | undefined): GeoIpLocation | null {
  if (!reader || !ip) return null;
  const address = normalized(ip.trim());
  if (!isIP(address)) return null;
  let record: CityResponse | null;
  try {
    record = reader.get(address);
  } catch {
    return null;
  }
  // The location's country only: the registered country is where the block
  // is registered, not where the visitor is, so it is not a fallback.
  const country = record?.country?.iso_code;
  if (!record || !country) return null;
  const subdivision = record.subdivisions?.[0];
  return {
    country,
    countryRegion: subdivision?.iso_code ?? null,
    countryName: record.country?.names?.en ?? null,
    countryRegionName: subdivision?.names?.en ?? null,
    city: record.city?.names?.en ?? null,
  };
}
