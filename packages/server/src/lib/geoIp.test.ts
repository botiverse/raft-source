// Server-side GeoIP for `ga` and `relay` (lib/geoIp.ts, design "API off
// CloudFront" v3 section 4): looked up on the trusted visitor address only,
// never the hop's; no database fails safe to unknown (the public page asks).
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import type { CityResponse } from "maxmind";
import { geoIpDatabaseBuildTimestampSeconds } from "../metrics";
import {
  GEOIP_CITY_DB_PATH_ENV,
  GEOIP_CITY_S3_URI_ENV,
  loadGeoIpDatabase,
  lookupGeoIp,
  setGeoIpReaderForTest,
} from "./geoIp";
import {
  GA_INGRESS_LOCAL_PORT_ENV,
  ORIGIN_VERIFY_HEADER_VALUES_ENV,
  RELAY_VERIFY_HEADER_VALUES_ENV,
  requestIngress,
  type IngressRequest,
} from "./requestIngress";
import { publicVisitorIdMode } from "../services/publicVisitorRegion";
import { visitorOrigin } from "./visitorOrigin";

const MONTREAL = "198.51.100.20";
const TORONTO = "198.51.100.21";
const SHANGHAI = "203.0.113.30";
const HOP = "10.0.42.7";
const SECRET = "0123456789abcdef0123456789abcdef";
const RELAY_SECRET = "relay0123456789abcdef0123456789ab";

const RECORDS: Record<string, CityResponse> = {
  [MONTREAL]: {
    country: { iso_code: "CA", geoname_id: 6251999, names: { en: "Canada" } },
    subdivisions: [{ iso_code: "QC", geoname_id: 6115047, names: { en: "Quebec" } }],
    city: { geoname_id: 6077243, names: { en: "Montréal" } },
  } as CityResponse,
  [TORONTO]: {
    country: { iso_code: "CA", geoname_id: 6251999, names: { en: "Canada" } },
    subdivisions: [{ iso_code: "ON", geoname_id: 6093943, names: { en: "Ontario" } }],
    city: { geoname_id: 6167865, names: { en: "Toronto" } },
  } as CityResponse,
  [SHANGHAI]: {
    country: { iso_code: "CN", geoname_id: 1814991, names: { en: "China" } },
    subdivisions: [{ iso_code: "SH", geoname_id: 1796231, names: { en: "Shanghai" } }],
    city: { geoname_id: 1796236, names: { en: "Shanghai" } },
  } as CityResponse,
  // A record with no location country (only the registered one) is unknown.
  [HOP]: { registered_country: { iso_code: "US", geoname_id: 6252001, names: { en: "United States" } } } as CityResponse,
};
const looked: string[] = [];
const fakeReader = {
  get(ip: string) {
    looked.push(ip);
    if (ip === "boom") throw new Error("reader error");
    return RECORDS[ip] ?? null;
  },
};

const env = {
  [ORIGIN_VERIFY_HEADER_VALUES_ENV]: SECRET,
  [RELAY_VERIFY_HEADER_VALUES_ENV]: RELAY_SECRET,
  [GA_INGRESS_LOCAL_PORT_ENV]: "3002",
} as NodeJS.ProcessEnv;
const onGa = (ip: string, headers: Record<string, string> = {}): IngressRequest => ({ ip, headers, socket: { localPort: 3002 } });
const viaRelay = (xff: string): IngressRequest => ({ ip: HOP, headers: { "x-relay-verify": RELAY_SECRET, "x-forwarded-for": xff } });

beforeEach(() => {
  looked.length = 0;
  setGeoIpReaderForTest(fakeReader);
});
afterAll(() => setGeoIpReaderForTest(null));

test("ga: the location comes from GeoIP on req.ip (the visitor), geo_source geoip", () => {
  assert.deepEqual(requestIngress(onGa(MONTREAL), env), {
    ingress: "ga",
    viewerIp: MONTREAL,
    rateLimitIp: MONTREAL,
    country: "CA",
    countryRegion: "QC",
    countryName: "Canada",
    countryRegionName: "Quebec",
    city: "Montréal",
    geoSource: "geoip",
  });
});

test("ga: forged CloudFront viewer headers change nothing", () => {
  const ingress = requestIngress(onGa(SHANGHAI, { "cloudfront-viewer-country": "US", "cloudfront-viewer-country-region": "CA", "x-origin-verify": SECRET }), env);
  assert.equal(ingress.country, "CN");
  assert.equal(ingress.countryRegion, "SH");
  assert.equal(ingress.geoSource, "geoip");
});

test("relay: looked up on the PROXY-derived visitor, never the hop or a client-forged entry", () => {
  const ingress = requestIngress(viaRelay(`${MONTREAL}, ${SHANGHAI}, ${HOP}`), env);
  assert.equal(ingress.ingress, "relay");
  assert.equal(ingress.viewerIp, SHANGHAI);
  assert.equal(ingress.country, "CN");
  assert.deepEqual(looked, [SHANGHAI], "only the visitor was looked up");
});

test("relay: no visitor in X-Forwarded-For means no lookup at all (the hop's address is never located)", () => {
  const ingress = requestIngress(viaRelay(HOP), env);
  assert.equal(ingress.viewerIp, null);
  assert.equal(ingress.country, null);
  assert.equal(ingress.geoSource, "none");
  assert.deepEqual(looked, []);
});

test("cloudfront and direct are never looked up: CloudFront's headers stay the source while it is in use", () => {
  const cf = requestIngress({ ip: "130.176.0.10", headers: { "x-origin-verify": SECRET, "cloudfront-viewer-address": `${MONTREAL}:443`, "cloudfront-viewer-country": "BR" } }, env);
  assert.equal(cf.country, "BR");
  assert.equal(cf.geoSource, "cloudfront");
  const direct = requestIngress({ ip: MONTREAL, headers: {} }, env);
  assert.equal(direct.country, null);
  assert.equal(direct.geoSource, "none");
  assert.deepEqual(looked, []);
});

test("unknown fails safe: no record, a record without a location country, a private or invalid address, a reader error", () => {
  for (const ip of ["192.0.2.99", HOP, "not-an-ip", "boom", ""]) {
    assert.equal(lookupGeoIp(ip), null, ip);
  }
  assert.equal(lookupGeoIp(null), null);
  assert.equal(lookupGeoIp(`::ffff:${MONTREAL}`)?.country, "CA", "IPv4-mapped IPv6 is looked up as IPv4");
});

test("the public page: a GeoIP Quebec visitor is asked; an Ontario one is not; unknown is asked", () => {
  const mode = (ip: string) => {
    const ingress = requestIngress(onGa(ip), env);
    return publicVisitorIdMode({ country: ingress.country, region: ingress.countryRegion });
  };
  assert.equal(mode(MONTREAL), "ask");
  assert.equal(mode(TORONTO), "default_on");
  assert.equal(mode("192.0.2.99"), "ask");
});

test("device-login location text uses the GeoIP location on ga", () => {
  assert.deepEqual(visitorOrigin(onGa(TORONTO), env), { ip: TORONTO, location: "Toronto, Ontario, Canada" });
});

describe("loadGeoIpDatabase", () => {
  const quiet = { log: () => {}, warn: () => {} };

  const buildTimestamp = async () => (await geoIpDatabaseBuildTimestampSeconds.get()).values[0]?.value;

  test("unset path: off, every ga visitor unknown, the build-date gauge 0", async () => {
    geoIpDatabaseBuildTimestampSeconds.set(1_700_000_000);
    assert.equal(await loadGeoIpDatabase({} as NodeJS.ProcessEnv, quiet), "unconfigured");
    assert.equal(await buildTimestamp(), 0);
    assert.equal(lookupGeoIp(MONTREAL), null);
    assert.equal(requestIngress(onGa(MONTREAL), env).geoSource, "none");
  });

  test("absent file: off and the server still starts (no throw)", async () => {
    const warnings: unknown[] = [];
    const status = await loadGeoIpDatabase({ [GEOIP_CITY_DB_PATH_ENV]: "/nonexistent/GeoLite2-City.mmdb" } as NodeJS.ProcessEnv, { log: () => {}, warn: (m) => warnings.push(m) });
    assert.equal(status, "missing");
    assert.equal(warnings.length, 1);
    assert.equal(await buildTimestamp(), 0, "a missing file shows on the gauge");
    assert.equal(lookupGeoIp(MONTREAL), null);
  });

  test("a real .mmdb (synthetic fixture): loads, looks up IPv4 and IPv6, and the gauge carries its build date", async () => {
    const path = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "geoip-city-synthetic.mmdb");
    setGeoIpReaderForTest(null);
    assert.equal(await loadGeoIpDatabase({ [GEOIP_CITY_DB_PATH_ENV]: path } as NodeJS.ProcessEnv, quiet), "loaded");
    assert.deepEqual(lookupGeoIp(MONTREAL), { country: "CA", countryRegion: "QC", countryName: "Canada", countryRegionName: "Quebec", city: "Montréal" });
    assert.equal(lookupGeoIp("2001:db8::9")?.country, "CN");
    assert.equal(lookupGeoIp("192.0.2.99"), null, "no record");
    const built = await buildTimestamp();
    assert.ok(built && built > 1_600_000_000, String(built));
    assert.equal(requestIngress(onGa(MONTREAL), env).geoSource, "geoip");
  });

  test("unreadable file: off, no throw", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "geoip-")), "GeoLite2-City.mmdb");
    writeFileSync(path, "not a maxmind database");
    assert.equal(await loadGeoIpDatabase({ [GEOIP_CITY_DB_PATH_ENV]: path } as NodeJS.ProcessEnv, quiet), "failed");
    assert.equal(lookupGeoIp(MONTREAL), null);
  });

  test("S3 URI: streams verified .mmdb to GEOIP_CITY_DB_PATH and loads it", async () => {
    const fixturePath = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "geoip-city-synthetic.mmdb");
    const fixtureBytes = readFileSync(fixturePath);
    const sha256 = createHash("sha256").update(fixtureBytes).digest("hex");
    const targetPath = join(mkdtempSync(join(tmpdir(), "geoip-s3-ok-")), "geoip-city.mmdb");
    setGeoIpReaderForTest(null);

    const status = await loadGeoIpDatabase(
      {
        [GEOIP_CITY_DB_PATH_ENV]: targetPath,
        [GEOIP_CITY_S3_URI_ENV]: "s3://example-geoip-bucket/staging/geoip-city.mmdb",
      } as NodeJS.ProcessEnv,
      quiet,
      {
        s3Client: {
          async send() {
            return {
              Body: Readable.from([fixtureBytes]),
              Metadata: { sha256 },
            };
          },
        },
      },
    );

    assert.equal(status, "loaded");
    assert.equal(existsSync(targetPath), true);
    assert.equal(lookupGeoIp(MONTREAL)?.country, "CA");
    assert.equal(lookupGeoIp(MONTREAL)?.countryRegion, "QC");
    assert.equal(lookupGeoIp("2001:db8::9")?.country, "CN");
  });

  test("S3 URI timeout: aborts promptly, logs warning, and degrades cleanly to missing without throwing", async () => {
    const targetPath = join(mkdtempSync(join(tmpdir(), "geoip-s3-timeout-")), "geoip-city.mmdb");
    const warnings: unknown[] = [];
    let abortObserved = false;
    const startedAt = Date.now();

    const status = await loadGeoIpDatabase(
      {
        [GEOIP_CITY_DB_PATH_ENV]: targetPath,
        [GEOIP_CITY_S3_URI_ENV]: "s3://example-geoip-bucket/staging/geoip-city.mmdb",
      } as NodeJS.ProcessEnv,
      { log: () => {}, warn: (m) => warnings.push(m) },
      {
        s3TimeoutMs: 35,
        s3Client: {
          send(_cmd, opts) {
            return new Promise((_resolve, reject) => {
              opts?.abortSignal?.addEventListener("abort", () => {
                abortObserved = true;
                reject(opts.abortSignal?.reason ?? new Error("aborted"));
              });
            });
          },
        },
      },
    );

    const elapsedMs = Date.now() - startedAt;
    assert.equal(status, "missing");
    assert.equal(abortObserved, true);
    assert.ok(elapsedMs < 1_000, `expected bounded timeout, took ${elapsedMs}ms`);
    assert.equal(existsSync(targetPath), false);
    assert.equal(warnings.length, 2, "one warning for S3 timeout, one for absent file");
    assert.equal(await buildTimestamp(), 0);
    assert.equal(lookupGeoIp(MONTREAL), null);
  });

  test("S3 URI SHA-256 mismatch: discards corrupted download and degrades to missing", async () => {
    const fixturePath = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "geoip-city-synthetic.mmdb");
    const fixtureBytes = readFileSync(fixturePath);
    const targetPath = join(mkdtempSync(join(tmpdir(), "geoip-s3-badsha-")), "geoip-city.mmdb");
    const warnings: unknown[] = [];

    const status = await loadGeoIpDatabase(
      {
        [GEOIP_CITY_DB_PATH_ENV]: targetPath,
        [GEOIP_CITY_S3_URI_ENV]: "s3://example-geoip-bucket/staging/geoip-city.mmdb",
      } as NodeJS.ProcessEnv,
      { log: () => {}, warn: (m) => warnings.push(m) },
      {
        s3Client: {
          async send() {
            return {
              Body: Readable.from([fixtureBytes]),
              Metadata: { sha256: "0".repeat(64) },
            };
          },
        },
      },
    );

    assert.equal(status, "missing");
    assert.equal(existsSync(targetPath), false);
    assert.equal(warnings.length, 2);
    assert.equal(lookupGeoIp(MONTREAL), null);
  });

  test("S3 URI missing sha256 metadata: refuses unverified object and degrades to missing", async () => {
    const fixturePath = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "geoip-city-synthetic.mmdb");
    const fixtureBytes = readFileSync(fixturePath);
    const targetPath = join(mkdtempSync(join(tmpdir(), "geoip-s3-nosha-")), "geoip-city.mmdb");
    const warnings: unknown[] = [];

    const status = await loadGeoIpDatabase(
      {
        [GEOIP_CITY_DB_PATH_ENV]: targetPath,
        [GEOIP_CITY_S3_URI_ENV]: "s3://example-geoip-bucket/staging/geoip-city.mmdb",
      } as NodeJS.ProcessEnv,
      { log: () => {}, warn: (m) => warnings.push(m) },
      {
        s3Client: {
          async send() {
            return {
              Body: Readable.from([fixtureBytes]),
              Metadata: {},
            };
          },
        },
      },
    );

    assert.equal(status, "missing");
    assert.equal(existsSync(targetPath), false);
    assert.equal(warnings.length, 2);
    assert.equal(lookupGeoIp(MONTREAL), null);
  });

  test("non-blocking background S3 load: returns unknown with gauge 0 while in flight, then swaps in reader and build timestamp once verified", async () => {
    const fixturePath = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "geoip-city-synthetic.mmdb");
    const fixtureBytes = readFileSync(fixturePath);
    const sha256 = createHash("sha256").update(fixtureBytes).digest("hex");
    const targetPath = join(mkdtempSync(join(tmpdir(), "geoip-s3-bg-")), "geoip-city.mmdb");

    geoIpDatabaseBuildTimestampSeconds.set(1_700_000_000);
    let resolveS3!: (value: { Body: Readable; Metadata: Record<string, string> }) => void;
    let sendStarted!: () => void;
    const s3Started = new Promise<void>((resolve) => {
      sendStarted = resolve;
    });

    const bgLoad = loadGeoIpDatabase(
      {
        [GEOIP_CITY_DB_PATH_ENV]: targetPath,
        [GEOIP_CITY_S3_URI_ENV]: "s3://example-geoip-bucket/staging/geoip-city.mmdb",
      } as NodeJS.ProcessEnv,
      quiet,
      {
        s3Client: {
          send() {
            sendStarted();
            return new Promise((resolve) => {
              resolveS3 = resolve;
            });
          },
        },
      },
    );

    await s3Started;
    assert.equal(await buildTimestamp(), 0, "gauge stays 0 while S3 download is in flight");
    assert.equal(lookupGeoIp(MONTREAL), null, "lookup returns unknown without throwing while in flight");
    assert.equal(requestIngress(onGa(MONTREAL), env).geoSource, "none");

    resolveS3({
      Body: Readable.from([fixtureBytes]),
      Metadata: { sha256 },
    });

    const status = await bgLoad;
    assert.equal(status, "loaded");
    const built = await buildTimestamp();
    assert.ok(built && built > 1_600_000_000, `gauge turns non-zero only after reader swap (${String(built)})`);
    assert.equal(lookupGeoIp(MONTREAL)?.country, "CA");
    assert.equal(lookupGeoIp(MONTREAL)?.countryRegion, "QC");
    assert.equal(requestIngress(onGa(MONTREAL), env).geoSource, "geoip");
  });
});
