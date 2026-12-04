import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setDaemonFetchImplForTests } from "../daemonFetch";
import { downloadPinned, InstallBackoff, InstallFailure, parseIntegrity, placeFile, type DownloadTrace, type PinnedDownload } from "./download";

const BODY = Buffer.from("npm tarball bytes ".repeat(500));
const SRI = `sha512-${createHash("sha512").update(BODY).digest("base64")}`;
const SHA256 = createHash("sha256").update(BODY).digest("hex");

type Handler = (req: IncomingMessage, res: ServerResponse) => void;
let server: Server;
let handlers: Record<string, Handler>;
let hits: string[];
let baseUrl: string;
let dir: string;

const ok = (body: Buffer = BODY, headers: Record<string, string> = {}): Handler => (_req, res) => {
  res.writeHead(200, headers);
  res.end(body);
};
const status = (code: number): Handler => (_req, res) => {
  res.writeHead(code, { "cf-ray": "1a2b-AMS" });
  res.end("no");
};

beforeEach(async () => {
  dir = mkdtempSync(path.join(tmpdir(), "native-download-"));
  hits = [];
  handlers = {};
  server = createServer((req, res) => {
    hits.push(req.url!);
    (handlers[req.url!] ?? status(404))(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  vi.useRealTimers();
  setDaemonFetchImplForTests(undefined);
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(dir, { recursive: true, force: true });
});

function options(overrides: Partial<PinnedDownload> = {}): PinnedDownload & { trace: DownloadTrace } {
  return {
    urls: [`${baseUrl}/npm.tgz`],
    destPath: path.join(dir, ".pkg.tgz.part"),
    size: BODY.length,
    digest: { integrity: SRI },
    isolationKey: "native-download-test",
    timeoutMs: 60_000,
    idleTimeoutMs: 60_000,
    trace: { responded: false, bytes: 0 },
    ...overrides,
  };
}

async function failure(opts: PinnedDownload): Promise<InstallFailure> {
  const err = await downloadPinned(opts).then(() => null, (e: unknown) => e);
  expect(err).toBeInstanceOf(InstallFailure);
  expect(existsSync(opts.destPath)).toBe(false);
  return err as InstallFailure;
}

describe("downloadPinned", () => {
  it("writes the pinned bytes when the npm integrity matches", async () => {
    handlers["/npm.tgz"] = ok();
    const opts = options();
    await downloadPinned(opts);
    expect(readFileSync(opts.destPath).equals(BODY)).toBe(true);
    expect(statSync(opts.destPath).mode & 0o777).toBe(0o600);
    expect(opts.trace).toMatchObject({ responded: true, httpStatus: 200, bytes: BODY.length });
    expect(opts.trace.failedCandidates).toBeUndefined();
  });

  it("also verifies a plain sha256 pin", async () => {
    handlers["/npm.tgz"] = ok();
    await downloadPinned(options({ digest: { sha256: SHA256 } }));
    const err = await failure(options({ digest: { sha256: "0".repeat(64) }, destPath: path.join(dir, ".other.part") }));
    expect([err.step, err.reason]).toEqual(["verify_download", "hash_mismatch"]);
  });

  it("tries the candidates in order and stops at the first that yields the pinned bytes", async () => {
    handlers["/npm.tgz"] = status(503);
    handlers["/mirror.tgz"] = ok();
    handlers["/never.tgz"] = ok();
    const opts = options({ urls: [`${baseUrl}/npm.tgz`, `${baseUrl}/mirror.tgz`, `${baseUrl}/never.tgz`] });
    await downloadPinned(opts);
    expect(hits).toEqual(["/npm.tgz", "/mirror.tgz"]);
    expect(readFileSync(opts.destPath).equals(BODY)).toBe(true);
    // The trace describes the candidate that answered; the earlier failure is listed.
    expect(opts.trace).toMatchObject({ httpStatus: 200, cfRay: undefined, bytes: BODY.length, failedCandidates: [`${new URL(baseUrl).host} http_status`] });
  });

  it("moves past a candidate serving other bytes, and fails with the last reason when none matches", async () => {
    const tampered = Buffer.from(BODY);
    tampered[0] ^= 1;
    handlers["/npm.tgz"] = ok(tampered);
    handlers["/mirror.tgz"] = ok();
    await downloadPinned(options({ urls: [`${baseUrl}/npm.tgz`, `${baseUrl}/mirror.tgz`] }));
    expect(hits).toEqual(["/npm.tgz", "/mirror.tgz"]);

    handlers["/mirror.tgz"] = ok(tampered);
    const opts = options({ urls: [`${baseUrl}/mirror.tgz`, `${baseUrl}/npm.tgz`], verifyStep: "verify_tarball" });
    const err = await failure(opts);
    expect([err.step, err.reason]).toEqual(["verify_tarball", "hash_mismatch"]);
    expect(opts.trace.failedCandidates).toHaveLength(1);
  });

  it("caps the body at the pinned size, by content-length and while streaming", async () => {
    const longer = Buffer.concat([BODY, Buffer.from("extra")]);
    handlers["/declared.tgz"] = ok(longer);
    handlers["/chunked.tgz"] = (_req, res) => {
      res.writeHead(200, { "transfer-encoding": "chunked" });
      res.write(longer.subarray(0, 1000));
      res.end(longer.subarray(1000));
    };
    for (const name of ["declared", "chunked"]) {
      const err = await failure(options({ urls: [`${baseUrl}/${name}.tgz`] }));
      expect([err.step, err.reason]).toEqual(["download", "too_large"]);
    }
    handlers["/short.tgz"] = ok(BODY.subarray(1));
    const err = await failure(options({ urls: [`${baseUrl}/short.tgz`] }));
    expect([err.step, err.reason]).toEqual(["verify_download", "size_mismatch"]);
  });

  it("aborts a candidate that goes idle, then tries the next", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const calls: string[] = [];
    setDaemonFetchImplForTests((async (url: unknown, init?: { signal?: AbortSignal }) => {
      calls.push(String(url));
      if (String(url).endsWith("/stall.tgz")) {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array(BODY.subarray(0, 100)));
            init?.signal?.addEventListener("abort", () => controller.error(new Error("aborted")));
          },
        });
        return new Response(body, { status: 200 });
      }
      return new Response(new Uint8Array(BODY), { status: 200 });
    }) as never);
    const opts = options({ urls: ["https://registry.npmjs.org/stall.tgz", "https://registry.npmmirror.com/ok.tgz"], idleTimeoutMs: 30_000 });
    const pending = downloadPinned(opts);
    await vi.advanceTimersByTimeAsync(29_000);
    expect(calls).toEqual(["https://registry.npmjs.org/stall.tgz"]);
    await vi.advanceTimersByTimeAsync(2_000);
    await pending;
    expect(calls).toEqual(["https://registry.npmjs.org/stall.tgz", "https://registry.npmmirror.com/ok.tgz"]);
    expect(opts.trace.failedCandidates).toEqual(["registry.npmjs.org idle"]);
    expect(readFileSync(opts.destPath).equals(BODY)).toBe(true);
  });

  it("reports no_response when nothing answers", async () => {
    const opts = options({ urls: ["http://127.0.0.1:1/x.tgz"] });
    const err = await failure(opts);
    expect([err.step, err.reason]).toEqual(["download", "no_response"]);
    expect(opts.trace.responded).toBe(false);
  });
});

describe("parseIntegrity", () => {
  it("accepts one canonical sha512/sha384/sha256 token", () => {
    expect(parseIntegrity(SRI).algorithm).toBe("sha512");
  });

  it.each([
    `sha1-${createHash("sha1").update(BODY).digest("base64")}`,
    `${SRI} ${SRI}`,
    `sha512-${createHash("sha256").update(BODY).digest("base64")}`,
    "sha512-",
    SHA256,
  ])("refuses %s", (value) => {
    expect(() => parseIntegrity(value)).toThrow();
  });
});

describe("placeFile", () => {
  it("renames the verified temp over the final path in one step, with the given mode", async () => {
    const temp = path.join(dir, ".rg-1-abc.part");
    const final = path.join(dir, "rg");
    writeFileSync(final, "old");
    writeFileSync(temp, "new", { mode: 0o600 });
    await placeFile(temp, final, 0o755);
    expect(readFileSync(final, "utf8")).toBe("new");
    expect(existsSync(temp)).toBe(false);
    if (process.platform !== "win32") expect(statSync(final).mode & 0o777).toBe(0o755);
  });
});

describe("InstallBackoff", () => {
  it("waits after a failure, stops after the limit, and only a verified file ends the run", () => {
    const backoff = new InstallBackoff(1000, 2);
    expect(backoff.active(0)).toBe(false);
    backoff.failed(0);
    expect(backoff.active(999)).toBe(true);
    expect(backoff.active(1000)).toBe(false);
    backoff.installed();
    expect(backoff.consecutiveFailures).toBe(1);
    backoff.failed(5000);
    expect(backoff.active(1_000_000)).toBe(true);
    backoff.verifiedIntact();
    backoff.installed();
    expect(backoff.active(1_000_000)).toBe(false);
  });
});
