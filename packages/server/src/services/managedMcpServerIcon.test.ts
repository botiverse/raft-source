import assert from "node:assert/strict";
import sharp from "sharp";
import { setImageDecodeSlotWaitForTests, setImageRenderDeadlineForTests, withImageDecodeSlot } from "../lib/imageDecodeLimit";
import { ImageDecodeBusyError } from "../lib/imageDecodeBusy";
import { setNativeImageDecodeSurfacesForTests } from "./attachmentImageDecode/nativeSurfaces";
import { nativeImageDecodeConfigFromEnv, setNativeImageDecodeConfigForTests } from "./attachmentImageDecode/nativeThumbnail";
import { fetchMcpServerIcon, isRasterImage } from "./managedMcpServerIcon";

const ICON_URL = "https://cdn.example.test/icon.png";
const png = (width = 2, height = 2) => sharp({ create: { width, height, channels: 3, background: "#ffffff" } }).png().toBuffer();

/** A fake network answering the icon URL with `body` and `contentType`, recording each request. */
function serve(body: BodyInit | null, contentType: string, status = 200) {
  const requested: string[] = [];
  const fetch = (async (input: URL | RequestInfo) => {
    requested.push(input instanceof URL ? input.toString() : typeof input === "string" ? input : input.url);
    return new Response(body, { status, headers: { "Content-Type": contentType } });
  }) as typeof globalThis.fetch;
  return { fetch, requested };
}

test("⭐ list-02: a server's raster icon is fetched and returned for re-encoding", async () => {
  const bytes = await png();
  const net = serve(new Uint8Array(bytes), "image/png");
  assert.deepEqual(await fetchMcpServerIcon(ICON_URL, { fetch: net.fetch }), bytes);
  assert.deepEqual(net.requested, [ICON_URL]);
});

test("⭐ #proj-apps:#152: an SVG icon is taken when the SVG pipeline can draw it (the logo store rasterises it)", async () => {
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24"><circle cx="12" cy="12" r="10"/></svg>';
  assert.deepEqual(await fetchMcpServerIcon(ICON_URL, { fetch: serve(svg, "image/svg+xml").fetch }), Buffer.from(svg));
  assert.deepEqual(await fetchMcpServerIcon(`data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`), Buffer.from(svg));
  // Over the SVG pixel cap, or not an SVG the pipeline can draw.
  const huge = '<svg xmlns="http://www.w3.org/2000/svg" width="5000" height="5000"/>';
  await assert.rejects(fetchMcpServerIcon(ICON_URL, { fetch: serve(huge, "image/svg+xml").fetch }), { code: "managed_mcp_server_icon_unavailable" });
  await assert.rejects(fetchMcpServerIcon(ICON_URL, { fetch: serve("<html><svg></html>", "image/svg+xml").fetch }), { code: "managed_mcp_server_icon_unavailable" });
});

test("⭐ what is not an image is refused, whatever it claims to be", async () => {
  await assert.rejects(fetchMcpServerIcon(ICON_URL, { fetch: serve("plain text", "image/png").fetch }), { code: "managed_mcp_server_icon_unavailable" }, "content type lies: the bytes decide");
  await assert.rejects(fetchMcpServerIcon(ICON_URL, { fetch: serve("<html>", "text/html").fetch }), { code: "managed_mcp_server_icon_unavailable" });
  await assert.rejects(fetchMcpServerIcon(ICON_URL, { fetch: serve(null, "image/png", 404).fetch }), { code: "managed_mcp_server_icon_unavailable" });
  // A PNG signature with a broken body: the decoder refuses it before the logo store would.
  const broken = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(16)]);
  await assert.rejects(fetchMcpServerIcon(ICON_URL, { fetch: serve(new Uint8Array(broken), "image/png").fetch }), { code: "managed_mcp_server_icon_unavailable" });
  // A valid header with the image data cut off: the header passes, the full decode does not.
  const whole = await sharp({ create: { width: 64, height: 64, channels: 3, background: "#336699" } }).jpeg().toBuffer();
  await assert.rejects(fetchMcpServerIcon(ICON_URL, { fetch: serve(new Uint8Array(whole.subarray(0, Math.floor(whole.length / 2))), "image/jpeg").fetch }), { code: "managed_mcp_server_icon_unavailable" });
  // A small file declaring a huge canvas.
  await assert.rejects(fetchMcpServerIcon(ICON_URL, { fetch: serve(new Uint8Array(await png(5_000, 1)), "image/png").fetch }), { code: "managed_mcp_server_icon_unavailable" });
});

test("⭐ a refused answer's body is cancelled, never left holding the connection (a 404 page, an image served as octet-stream)", async () => {
  for (const [status, contentType] of [[404, "text/html"], [200, "application/octet-stream"]] as const) {
    let cancelled = false;
    const endless = new ReadableStream<Uint8Array>({
      pull: (controller) => { controller.enqueue(new Uint8Array(16 * 1024)); },
      cancel: () => { cancelled = true; },
    });
    const fetch = (async () => new Response(endless, { status, headers: { "Content-Type": contentType } })) as typeof globalThis.fetch;
    await assert.rejects(fetchMcpServerIcon(ICON_URL, { fetch }), { code: "managed_mcp_server_icon_unavailable" });
    assert.equal(cancelled, true, `${status} ${contentType}`);
  }
});

test("⭐ only a URL the stored suggestion could hold is fetched; private and local addresses are refused before any request", async () => {
  const net = serve("x", "image/png");
  for (const url of ["http://cdn.example.test/icon.png", "https://cdn.example.test/icon.svgz", "file:///etc/passwd", "data:text/html;base64,PGI+"]) {
    await assert.rejects(fetchMcpServerIcon(url, { fetch: net.fetch }), { code: "managed_mcp_server_icon_unavailable" }, url);
  }
  assert.deepEqual(net.requested, []);
  // The real (SSRF-safe) fetch: a literal private address is refused by the endpoint policy.
  await assert.rejects(fetchMcpServerIcon("https://127.0.0.1/icon.png"), { code: "managed_mcp_endpoint_blocked" });
  await assert.rejects(fetchMcpServerIcon("https://metadata.internal/icon.png"), { code: "managed_mcp_endpoint_blocked" });
});

test("a data: icon is decoded locally, never fetched", async () => {
  const bytes = await png();
  assert.deepEqual(await fetchMcpServerIcon(`data:image/png;base64,${bytes.toString("base64")}`, { fetch: serve("x", "image/png").fetch }), bytes);
  assert.equal(isRasterImage(Buffer.from("GIF89a......")), true);
  assert.equal(isRasterImage(Buffer.from("<svg")), false);
});

test("⭐ #proj-apps:#164: an SVG icon still rendering at the deadline is refused then, without waiting for librsvg", async () => {
  // Wide blurs over many shapes: librsvg takes seconds over this even at the 64 px pre-check size.
  const rects = Array.from({ length: 250 }, (_, i) => `<rect x="${i}" y="${i}" width="1200" height="1200" fill="#c00" filter="url(#b)" opacity="0.5"/>`).join("");
  const slow = `<svg xmlns="http://www.w3.org/2000/svg" width="1500" height="1500"><defs><filter id="b" x="-50%" y="-50%" width="200%" height="200%"><feGaussianBlur stdDeviation="300"/><feMorphology operator="dilate" radius="200"/></filter></defs>${rects}</svg>`;
  setImageRenderDeadlineForTests(200);
  try {
    const startedAt = performance.now();
    await assert.rejects(fetchMcpServerIcon(ICON_URL, { fetch: serve(slow, "image/svg+xml").fetch }), {
      code: "managed_mcp_server_icon_unavailable",
      message: "This MCP server's icon took too long to render",
    });
    assert.ok(performance.now() - startedAt < 1500, "answered at the deadline, not when the render ends");
  } finally {
    setImageRenderDeadlineForTests(null);
  }
});

/** Runs `fn` with the pre-check in the native decoder (`mcp_icon`), with `iconTimeoutMs` as its icon limits' clocks when given. */
async function withNativeMcpIcon(fn: () => Promise<void>, overrides: { iconTimeoutMs?: number; concurrency?: number; queueTimeoutMs?: number } = {}): Promise<void> {
  const base = nativeImageDecodeConfigFromEnv({});
  const ms = overrides.iconTimeoutMs;
  setNativeImageDecodeSurfacesForTests(["mcp_icon"]);
  setNativeImageDecodeConfigForTests({
    ...base,
    concurrency: overrides.concurrency ?? base.concurrency,
    queueTimeoutMs: overrides.queueTimeoutMs ?? base.queueTimeoutMs,
    killGraceMs: 300,
    iconLimits: ms ? { ...base.iconLimits, jobTimeoutMs: ms, timeoutMs: ms, headerTimeoutMs: ms } : base.iconLimits,
  });
  try {
    await fn();
  } finally {
    setNativeImageDecodeSurfacesForTests(null);
    setNativeImageDecodeConfigForTests(null);
  }
}

test("⭐ #raft-architecture:#75: with mcp_icon native, the pre-check takes and refuses the same icons", async () => {
  await withNativeMcpIcon(async () => {
    const bytes = await png();
    assert.deepEqual(await fetchMcpServerIcon(ICON_URL, { fetch: serve(new Uint8Array(bytes), "image/png").fetch }), bytes);
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24"><circle cx="12" cy="12" r="10"/></svg>';
    assert.deepEqual(await fetchMcpServerIcon(ICON_URL, { fetch: serve(svg, "image/svg+xml").fetch }), Buffer.from(svg));
    const huge = '<svg xmlns="http://www.w3.org/2000/svg" width="5000" height="5000"/>';
    await assert.rejects(fetchMcpServerIcon(ICON_URL, { fetch: serve(huge, "image/svg+xml").fetch }), { code: "managed_mcp_server_icon_unavailable" });
    await assert.rejects(fetchMcpServerIcon(ICON_URL, { fetch: serve("<html><svg></html>", "image/svg+xml").fetch }), { code: "managed_mcp_server_icon_unavailable" });
    await assert.rejects(fetchMcpServerIcon(ICON_URL, { fetch: serve("plain text", "image/png").fetch }), { code: "managed_mcp_server_icon_unavailable" });
    const whole = await sharp({ create: { width: 64, height: 64, channels: 3, background: "#336699" } }).jpeg().toBuffer();
    await assert.rejects(fetchMcpServerIcon(ICON_URL, { fetch: serve(new Uint8Array(whole.subarray(0, Math.floor(whole.length / 2))), "image/jpeg").fetch }), { code: "managed_mcp_server_icon_unavailable" });
    await assert.rejects(fetchMcpServerIcon(ICON_URL, { fetch: serve(new Uint8Array(await png(5_000, 1)), "image/png").fetch }), {
      code: "managed_mcp_server_icon_unavailable",
      message: "This MCP server's icon is too large",
    });
  });
});

test("⭐ #raft-architecture:#75: with mcp_icon native, a hung SVG icon is killed at the deadline and a full decoder is a 503", async () => {
  const rects = Array.from({ length: 250 }, (_, i) => `<rect x="${i}" y="${i}" width="1200" height="1200" fill="#c00" filter="url(#b)" opacity="0.5"/>`).join("");
  const slow = `<svg xmlns="http://www.w3.org/2000/svg" width="1500" height="1500"><defs><filter id="b" x="-50%" y="-50%" width="200%" height="200%"><feGaussianBlur stdDeviation="300"/><feMorphology operator="dilate" radius="200"/></filter></defs>${rects}</svg>`;
  await withNativeMcpIcon(async () => {
    const startedAt = performance.now();
    const hung = fetchMcpServerIcon(ICON_URL, { fetch: serve(slow, "image/svg+xml").fetch }).then(() => null, (error: unknown) => error);
    await new Promise((resolve) => setTimeout(resolve, 50));
    // The one slot is the hung render's: the next icon is refused as busy, not as unusable.
    const busy = await fetchMcpServerIcon(ICON_URL, { fetch: serve(new Uint8Array(await png()), "image/png").fetch }).then(() => null, (error: unknown) => error);
    assert.ok(busy instanceof ImageDecodeBusyError, String(busy));
    assert.equal((busy as ImageDecodeBusyError).status, 503);
    assert.deepEqual(
      { code: (await hung as { code?: string }).code, message: (await hung as Error).message },
      { code: "managed_mcp_server_icon_unavailable", message: "This MCP server's icon took too long to render" },
    );
    assert.ok(performance.now() - startedAt < 3_000, "killed at the deadline");
    // The slot is back: the next icon is checked at once.
    const bytes = await png();
    assert.deepEqual(await fetchMcpServerIcon(ICON_URL, { fetch: serve(new Uint8Array(bytes), "image/png").fetch }), bytes);
  }, { iconTimeoutMs: 800, concurrency: 1, queueTimeoutMs: 100 });
});

test("v1.64.0 audit L4: with every decode slot held, the icon check answers busy (retry), not that the icon is unusable", async () => {
  const releases: Array<() => void> = [];
  const holders = [0, 1].map(() => withImageDecodeSlot(() => new Promise<void>((resolve) => { releases.push(resolve); })));
  // Both slots held (a slow render from an earlier test may still have one for a while).
  while (releases.length < 2) await new Promise((resolve) => setTimeout(resolve, 10));
  setImageDecodeSlotWaitForTests(50);
  try {
    for (const [body, type] of [[await png(), "image/png"], [Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"/>'), "image/svg+xml"]] as const) {
      await assert.rejects(fetchMcpServerIcon(ICON_URL, { fetch: serve(body, type).fetch }), ImageDecodeBusyError);
    }
  } finally {
    for (const release of releases) release();
    await Promise.all(holders);
    setImageDecodeSlotWaitForTests(null);
  }
});
