import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import { BasicTracer } from "@botiverse/raft-shared";
import { LocalRotatingTraceSink } from "@botiverse/raft-trace-client";
import { DaemonTraceBundleUploader } from "./traceBundleUpload";

// #431: every upload costs the server one scope attestation (626k a day on
// 2026-12-07), and most trace files are small (each CLI process writes its own).
// A pass packs its files into bundles; what is packed and what goes alone.

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

const OLD = new Date("2026-05-08T00:00:00.000Z");
// A record the receiver ingests (trace-upload-worker isLocalTraceRecord).
const span = (id: string) => `${JSON.stringify({
  type: "span",
  schema_version: 1,
  trace_id: `t-${id}`,
  span_id: `s-${id}`,
  parent_span_id: null,
  name: "daemon.test",
  surface: "daemon",
  kind: "internal",
  status: "ok",
  start_time: "2026-05-08T00:00:00.000Z",
  end_time: "2026-05-08T00:00:00.001Z",
  attrs: {},
  events: [{ name: "e", time: "2026-05-08T00:00:00.000Z" }],
})}\n`;
const event = (id: string) => `${JSON.stringify({ type: "event", schema_version: 1, name: `ev-${id}`, surface: "cli", time: "2026-05-08T00:00:00.000Z" })}\n`;

async function writeTraceFile(machineDir: string, name: string, content: string): Promise<void> {
  const traceDir = path.join(machineDir, "traces");
  await mkdir(traceDir, { recursive: true });
  const file = path.join(traceDir, name);
  await writeFile(file, content);
  await utimes(file, OLD, OLD);
}

function recordingFetch(options: { failPut?: boolean } = {}) {
  const attestations: Array<Record<string, unknown>> = [];
  const bodies: string[] = [];
  const fetchImpl = async (url: string, init?: RequestInit): Promise<Response> => {
    if (url === "https://server.test/internal/machine/scope-attestation") {
      const body = JSON.parse(String(init?.body)) as { metadata: Record<string, unknown> };
      attestations.push(body.metadata);
      const seq = attestations.length;
      return jsonResponse({
        attestation: "signed",
        scope: "daemon-trace-bundle:create",
        audience: "trace-ingest-worker",
        resource: "servers/server-1/machines/machine-1/trace-bundles",
        metadata: { ...body.metadata, uploadId: `upload-${seq}`, objectKey: `k-${seq}` },
        expiresAt: "2026-05-08T00:02:00.000Z",
      });
    }
    if (url === "https://worker.test/api/trace-bundles") {
      return jsonResponse({ upload: { method: "PUT", url: `https://storage.test/${attestations.length}`, headers: {} } });
    }
    if (url.startsWith("https://storage.test/")) {
      if (options.failPut) return new Response(null, { status: 500 });
      const blob = init?.body as Blob;
      bodies.push(gunzipSync(Buffer.from(await blob.arrayBuffer())).toString("utf8"));
      return new Response(null, { status: 200 });
    }
    return jsonResponse({ error: `unexpected ${url}` }, 500);
  };
  return { fetchImpl, attestations, bodies };
}

async function receiptsByFile(machineDir: string): Promise<Map<string, Record<string, unknown>>> {
  const dir = path.join(machineDir, "trace-uploads");
  const out = new Map<string, Record<string, unknown>>();
  let names: string[] = [];
  try {
    names = await readdir(dir);
  } catch {
    return out;
  }
  for (const name of names.filter((entry) => entry.endsWith(".uploaded.json"))) {
    out.set(name.replace(/\.uploaded\.json$/, ""), JSON.parse(await readFile(path.join(dir, name), "utf8")) as Record<string, unknown>);
  }
  return out;
}

function uploader(machineDir: string, fetchImpl: ReturnType<typeof recordingFetch>["fetchImpl"], extra: Partial<ConstructorParameters<typeof DaemonTraceBundleUploader>[0]> = {}) {
  return new DaemonTraceBundleUploader({
    machineDir,
    serverUrl: "https://server.test",
    apiKey: "sk_machine_test",
    workerUrl: "https://worker.test/",
    minFileAgeMs: 0,
    fetchImpl,
    ...extra,
  });
}

const cli = (i: number) => `daemon-trace-cli-transport-2026-05-08T00-00-0${i}-000Z-10${i}-abcd.jsonl`;
const rotating = (i: number) => `daemon-trace-2026-05-08T00-0${i}-00-000Z-1000-000${i}.jsonl`;
const DIAG = "daemon-trace-diag-2026-05-08T00-00-00-000Z-1000.jsonl";

async function withMachineDir(run: (machineDir: string) => Promise<void>): Promise<void> {
  const machineDir = await mkdtemp(path.join(os.tmpdir(), "slock-trace-upload-packing-"));
  try {
    await run(machineDir);
  } finally {
    await rm(machineDir, { recursive: true, force: true });
  }
}

test("#431: small well-formed files are packed into one bundle: one attestation, every line once, a receipt per file with the bundle's identity", async () => {
  await withMachineDir(async (machineDir) => {
    for (let i = 0; i < 4; i += 1) await writeTraceFile(machineDir, cli(i), span(`c${i}`));
    await writeTraceFile(machineDir, cli(4), event("c4"));
    await writeTraceFile(machineDir, rotating(0), span("r0") + span("r1"));
    const fetch = recordingFetch();
    const result = await uploader(machineDir, fetch.fetchImpl).uploadOnce("manual");
    assert.deepEqual(result, { attempted: 6, uploaded: 6, deferred: 0 });
    assert.equal(fetch.attestations.length, 1, "one attestation for the pass");
    const lines = fetch.bodies[0]!.split("\n").filter(Boolean);
    assert.equal(lines.length, 7, "every record once");
    assert.ok(fetch.bodies[0]!.endsWith("\n"));
    const receipts = await receiptsByFile(machineDir);
    assert.equal(receipts.size, 6);
    for (const receipt of receipts.values()) {
      assert.equal(receipt.uploadId, "upload-1");
      assert.equal(receipt.bundleSha256, fetch.attestations[0]!.bundleSha256);
      assert.equal(receipt.bundleFiles, 6);
      assert.equal(typeof receipt.fileRawBytes, "number");
    }
    assert.equal(receipts.get(rotating(0))?.fileRawBytes, Buffer.byteLength(span("r0") + span("r1")));
  });
});

test("#431: a file with a bad or partial line, and a diag marker, go alone; the rest are still packed", async () => {
  await withMachineDir(async (machineDir) => {
    await writeTraceFile(machineDir, cli(0), span("a"));
    await writeTraceFile(machineDir, cli(1), `${span("b")}{"type":"span","schema_ver`);
    await writeTraceFile(machineDir, cli(2), `${span("c")}not json\n`);
    // Parses and says "span", but lacks fields the receiver requires: its whole bundle would be rejected.
    await writeTraceFile(machineDir, cli(3), `{"type":"span","schema_version":1,"trace_id":"t","span_id":"s","name":"x"}\n`);
    await writeTraceFile(machineDir, cli(4), span("d"));
    await writeTraceFile(machineDir, DIAG, span("diag"));
    const fetch = recordingFetch();
    const result = await uploader(machineDir, fetch.fetchImpl, { maxBundlesPerRun: 10 }).uploadOnce("manual");
    assert.equal(result.uploaded, 6);
    assert.equal(fetch.attestations.length, 5, "the two good files together; three bad files and the diag marker alone");
    const receipts = await receiptsByFile(machineDir);
    assert.equal(receipts.get(cli(0))?.uploadId, receipts.get(cli(4))?.uploadId, "the good files share a bundle");
    for (const alone of [cli(1), cli(2), cli(3), DIAG]) {
      assert.equal(receipts.get(alone)?.fileRawBytes, undefined, `${alone}: a lone file's receipt is as before`);
      assert.equal(receipts.get(alone)?.bundleFiles, undefined, `${alone} went alone`);
    }
    assert.ok(fetch.bodies.includes(`${span("b")}{"type":"span","schema_ver`), "a lone file is sent byte for byte, as before");
  });
});

test("#431: bundles hold at most maxBundleRawBytes; a pass sends at most maxBundlesPerRun and defers the rest", async () => {
  await withMachineDir(async (machineDir) => {
    const record = span("x");
    for (let i = 0; i < 8; i += 1) await writeTraceFile(machineDir, cli(i), record);
    const fetch = recordingFetch();
    // Two files (plus their line ends) per bundle, two bundles per pass.
    const result = await uploader(machineDir, fetch.fetchImpl, {
      maxBundleRawBytes: 2 * (record.length + 1),
      maxBundlesPerRun: 2,
    }).uploadOnce("manual");
    assert.deepEqual(result, { attempted: 8, uploaded: 4, deferred: 4 });
    assert.equal(fetch.attestations.length, 2);
    for (const body of fetch.bodies) assert.equal(body.split("\n").filter(Boolean).length, 2);
    assert.equal((await receiptsByFile(machineDir)).size, 4, "deferred files have no receipt");
  });
});

test("#431: a file larger than a bundle goes alone, as before", async () => {
  await withMachineDir(async (machineDir) => {
    await writeTraceFile(machineDir, rotating(0), span("big").repeat(10));
    await writeTraceFile(machineDir, cli(0), span("a"));
    await writeTraceFile(machineDir, cli(1), span("b"));
    const fetch = recordingFetch();
    const result = await uploader(machineDir, fetch.fetchImpl, { maxBundleRawBytes: 3 * span("a").length }).uploadOnce("manual");
    assert.equal(result.uploaded, 3);
    assert.equal(fetch.attestations.length, 2, "the large file alone; the two small ones together");
  });
});

test("#431: a failed bundle writes no receipt for any of its files", async () => {
  await withMachineDir(async (machineDir) => {
    for (let i = 0; i < 3; i += 1) await writeTraceFile(machineDir, cli(i), span(`f${i}`));
    const fetch = recordingFetch({ failPut: true });
    const result = await uploader(machineDir, fetch.fetchImpl).uploadOnce("manual");
    assert.deepEqual(result, { attempted: 3, uploaded: 0, deferred: 0 });
    assert.equal((await receiptsByFile(machineDir)).size, 0);
  });
});

test("#431: files the daemon's own sink writes (spans and events) are packed, not sent alone", async () => {
  await withMachineDir(async (machineDir) => {
    const sink = new LocalRotatingTraceSink({ machineDir, maxFileBytes: 1024 * 1024, maxFiles: 16 });
    const tracer = new BasicTracer({ sink });
    const closed: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      const started = tracer.startSpan(`daemon.test.${i}`, { surface: "daemon", kind: "internal", attrs: { n: i } });
      started.addEvent("daemon.test.event", { n: i });
      started.end("ok", { attrs: { done: true } });
      sink.recordLogEvent({ name: `daemon.test.log.${i}`, surface: "daemon", timeMs: Date.UTC(2026, 4, 8), context: null, attrs: { n: i } });
      const file = sink.rotateNow();
      assert.ok(file, "the sink wrote a file");
      closed.push(file);
    }
    for (const file of closed) await utimes(file, OLD, OLD);
    const fetch = recordingFetch();
    const result = await uploader(machineDir, fetch.fetchImpl).uploadOnce("manual");
    assert.equal(result.uploaded, 3);
    assert.equal(fetch.attestations.length, 1, "the sink's files pass the receiver's record check and share a bundle");
  });
});
