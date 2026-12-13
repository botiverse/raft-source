import assert from "node:assert/strict";
import sharp from "sharp";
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
