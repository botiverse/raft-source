import assert from "node:assert/strict";
import { request, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import express from "express";

import { createApiTest } from "../test/integration/apiTest";
import { RESPONSE_COMPRESSION_THRESHOLD_BYTES, responseCompression } from "./responseCompression";

const apiTest = createApiTest();

type RawResponse = { status: number; headers: IncomingHttpHeaders; body: Buffer };

// node:http, not fetch: fetch decodes the body and asks for its own encodings.
function get(baseUrl: string, path: string, headers: Record<string, string> = {}): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const req = request(new URL(path, baseUrl), { headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
      res.on("error", reject);
    });
    req.on("error", reject);
    req.end();
  });
}

function decode(res: RawResponse): string {
  if (res.headers["content-encoding"] === "br") return brotliDecompressSync(res.body).toString("utf8");
  if (res.headers["content-encoding"] === "gzip") return gunzipSync(res.body).toString("utf8");
  assert.equal(res.headers["content-encoding"], undefined);
  return res.body.toString("utf8");
}

// Through the real app: the middleware is mounted for the API, so a JSON
// answer over the threshold is compressed in the encoding the client asks
// for, and a small one goes out as it is.
apiTest("the API compresses a JSON answer over 1 KB with br or gzip, and not a small one", async ({ app }) => {
  const path = "/.well-known/openid-configuration";
  const identity = await get(app.baseUrl, path);
  assert.equal(identity.status, 200);
  assert.equal(identity.headers["content-encoding"], undefined, "no Accept-Encoding, no encoding");
  assert.ok(identity.body.length >= RESPONSE_COMPRESSION_THRESHOLD_BYTES, `the probe answer is over the threshold (${identity.body.length} bytes)`);

  for (const encoding of ["br", "gzip"]) {
    const res = await get(app.baseUrl, path, { "Accept-Encoding": encoding });
    assert.equal(res.status, 200);
    assert.equal(res.headers["content-encoding"], encoding);
    assert.match(String(res.headers.vary), /Accept-Encoding/);
    assert.ok(res.body.length < identity.body.length, `${encoding} is smaller`);
    assert.equal(decode(res), identity.body.toString("utf8"), `${encoding} decodes to the same JSON`);
  }

  const small = await get(app.baseUrl, "/robots.txt", { "Accept-Encoding": "br, gzip" });
  assert.equal(small.status, 200);
  assert.ok(small.body.length < RESPONSE_COMPRESSION_THRESHOLD_BYTES, "robots.txt is under the threshold");
  assert.equal(small.headers["content-encoding"], undefined);
  assert.equal(small.headers["content-length"], String(small.body.length));
});

// What the filter leaves alone, each over the threshold and of a type the
// package would otherwise compress.
const BIG_TEXT = "x".repeat(RESPONSE_COMPRESSION_THRESHOLD_BYTES * 4);

async function listen(app: express.Express): Promise<{ baseUrl: string; server: Server }> {
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  return { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, server };
}

test("an event stream, a file delivery and an already-encoded answer are not compressed", async () => {
  const app = express();
  app.use(responseCompression);
  // An event stream that does not say no-transform: each event is written
  // when it happens, so it must not wait in a compression buffer.
  app.get("/events", (_req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    res.write(`data: ${BIG_TEXT}\n\n`);
    res.end();
  });
  // A text attachment, whole and as a byte range: the stored bytes, as stored.
  app.get("/file", (req, res) => {
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    res.setHeader("Content-Disposition", 'attachment; filename="notes.txt"');
    res.setHeader("Accept-Ranges", "bytes");
    if (req.headers.range === "bytes=0-1999") {
      res.status(206).setHeader("Content-Range", `bytes 0-1999/${BIG_TEXT.length}`);
      res.send(BIG_TEXT.slice(0, 2000));
      return;
    }
    res.send(BIG_TEXT);
  });
  app.get("/encoded", (_req, res) => {
    res.setHeader("Content-Type", "application/json");
    res.setHeader("Content-Encoding", "gzip");
    res.end(Buffer.from(BIG_TEXT));
  });
  app.get("/json", (_req, res) => {
    res.json({ text: BIG_TEXT });
  });
  const { baseUrl, server } = await listen(app);
  try {
    const accept = { "Accept-Encoding": "br, gzip" };
    const json = await get(baseUrl, "/json", accept);
    assert.equal(json.headers["content-encoding"], "br", "the control: this app compresses JSON");

    const viaCloudFront = await get(baseUrl, "/json", { ...accept, "X-Amz-Cf-Id": "abc123" });
    assert.equal(viaCloudFront.headers["content-encoding"], undefined, "came through CloudFront: the edge compresses it");
    assert.deepEqual(JSON.parse(viaCloudFront.body.toString("utf8")), { text: BIG_TEXT });

    const events = await get(baseUrl, "/events", accept);
    assert.equal(events.headers["content-encoding"], undefined, "event stream");
    assert.equal(events.body.toString("utf8"), `data: ${BIG_TEXT}\n\n`);

    const file = await get(baseUrl, "/file", accept);
    assert.equal(file.headers["content-encoding"], undefined, "file delivery");
    assert.equal(file.headers["content-length"], String(BIG_TEXT.length));
    assert.equal(file.body.toString("utf8"), BIG_TEXT);

    const range = await get(baseUrl, "/file", { ...accept, Range: "bytes=0-1999" });
    assert.equal(range.status, 206);
    assert.equal(range.headers["content-encoding"], undefined, "byte range");
    assert.equal(range.headers["content-length"], "2000");

    const encoded = await get(baseUrl, "/encoded", accept);
    assert.equal(encoded.headers["content-encoding"], "gzip", "the route's own encoding is kept");
    assert.equal(encoded.body.toString("utf8"), BIG_TEXT, "and its bytes are not encoded again");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("the span says what this server compressed a response with", async () => {
  const { responseCompressedAs } = await import("./requestObservability");
  const res = (encoding?: string) => ({ getHeader: (name: string) => (name === "Content-Encoding" ? encoding : undefined) });
  assert.equal(responseCompressedAs(res("br")), "br");
  assert.equal(responseCompressedAs(res("gzip")), "gzip");
  assert.equal(responseCompressedAs(res()), "none");
  assert.equal(responseCompressedAs(res("identity")), "none");
});
