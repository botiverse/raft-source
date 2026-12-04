import assert from "node:assert/strict";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  BasicTracer,
  FEEDBACK_DIAGNOSTICS_BUNDLE_ATTACHMENT_KIND,
  FEEDBACK_DIAGNOSTICS_BUNDLE_MAX_UPLOAD_BYTES,
  MemoryTraceSink,
} from "@botiverse/raft-shared";
import {
  collectFeedbackDiagnosticsBundle,
  type ComputerReportIssueDiagnosticsExporter,
  type FeedbackDiagnosticsBundleInput,
} from "./feedbackDiagnosticsBundle";

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const REQUEST = { scope: "full_bundle", from: "2026-11-24T08:00:00.000Z", to: "2026-11-24T09:01:00.000Z" };
const ZIP = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from("zip-body")]);

interface Captured {
  metadata: Record<string, unknown> | null;
  contentType: string | null;
  uploaded: Buffer | null;
  calls: string[];
}

/** A zip on disk and an exporter that hands it out, recording the windows it was asked for. */
async function packedZip(bytes: Buffer = ZIP, truncated = false) {
  const dir = await mkdtemp(path.join(tmpdir(), "feedback-diag-bundle-"));
  dirs.push(dir);
  const zipPath = path.join(dir, "bundle.zip");
  await writeFile(zipPath, bytes);
  const windows: Array<{ from: Date; to: Date }> = [];
  let cleanups = 0;
  const exporter: ComputerReportIssueDiagnosticsExporter = async (window) => {
    windows.push(window);
    return {
      ok: true,
      path: zipPath,
      zipBytes: bytes.byteLength,
      truncated,
      cleanup: async () => {
        cleanups += 1;
        await rm(zipPath, { force: true });
      },
    };
  };
  return { zipPath, exporter, windows, cleanups: () => cleanups };
}

function server(opts: { signKind?: boolean; ackKind?: boolean; putStatus?: number } = {}) {
  const captured: Captured = { metadata: null, contentType: null, uploaded: null, calls: [] };
  const fetchImpl = async (url: string, init?: RequestInit): Promise<Response> => {
    captured.calls.push(url);
    if (url.includes("/internal/machine/scope-attestation")) {
      const parsed = JSON.parse(String(init?.body)) as { metadata: Record<string, unknown> };
      captured.metadata = parsed.metadata;
      const metadata: Record<string, unknown> = { ...parsed.metadata, uploadId: "upload-1", objectKey: "k" };
      if (opts.signKind === false) delete metadata.feedbackAttachmentKind;
      return new Response(JSON.stringify({
        attestation: "signed", scope: "daemon-trace-bundle:create", audience: "trace-ingest-worker",
        resource: "servers/s/machines/m/trace-bundles", metadata,
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (url.includes("/api/trace-bundles")) {
      return new Response(JSON.stringify({
        id: "bundle-diag-1",
        ...(opts.ackKind === false ? {} : { feedbackAttachmentKind: FEEDBACK_DIAGNOSTICS_BUNDLE_ATTACHMENT_KIND }),
        upload: { url: "https://worker.test/put", method: "PUT", headers: {} },
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    const blob = init?.body as Blob;
    captured.contentType = blob.type;
    captured.uploaded = Buffer.from(await blob.arrayBuffer());
    return new Response("", { status: opts.putStatus ?? 200 });
  };
  return { fetchImpl, captured };
}

function input(overrides: Partial<FeedbackDiagnosticsBundleInput>): FeedbackDiagnosticsBundleInput {
  return {
    request: REQUEST,
    agentId: "agent-1",
    feedbackReportId: "report-1",
    requestId: "request-1",
    exporter: null,
    privacyMode: false,
    serverUrl: "https://server.test",
    daemonApiKey: "key",
    workerUrl: "https://worker.test",
    tracer: new BasicTracer({ sink: new MemoryTraceSink() }),
    fetchImpl: server().fetchImpl as never,
    ...overrides,
  };
}

describe("feedback diagnostics bundle (#132)", () => {
  test("uploads the zip as its own kind, application/zip without encoding, bound to report, agent and request; then removes it", async () => {
    const packed = await packedZip(ZIP, true);
    const { fetchImpl, captured } = server();
    const outcome = await collectFeedbackDiagnosticsBundle(input({ exporter: packed.exporter, fetchImpl: fetchImpl as never }));
    assert.deepEqual(outcome, { status: "uploaded", traceBundleId: "bundle-diag-1", bytes: ZIP.byteLength, truncated: true });
    assert.deepEqual(packed.windows, [{ from: new Date(REQUEST.from), to: new Date(REQUEST.to) }]);
    assert.equal(captured.metadata?.feedbackAttachmentKind, "computer_diagnostics_bundle");
    assert.equal(captured.metadata?.feedbackReportId, "report-1");
    assert.equal(captured.metadata?.agentId, "agent-1");
    assert.equal(captured.metadata?.feedbackTranscriptRequestId, "request-1");
    assert.equal(captured.metadata?.bundleContentType, "application/zip");
    assert.equal("bundleContentEncoding" in (captured.metadata ?? {}), false);
    assert.equal(captured.metadata?.bundleSizeBytes, ZIP.byteLength);
    assert.equal(captured.contentType, "application/zip");
    assert.deepEqual(captured.uploaded, ZIP);
    assert.equal(packed.cleanups(), 1);
    await assert.rejects(stat(packed.zipPath));
  });

  test("no path, file name or other field from the server: the request is rejected before anything is packed", async () => {
    const packed = await packedZip();
    const bad: unknown[] = [
      { ...REQUEST, path: "/etc/passwd" },
      { ...REQUEST, desktopLogDirs: ["/home/u/Library/Logs/Raft"] },
      { ...REQUEST, serverId: "22222222-2222-4222-8222-222222222222" },
      { ...REQUEST, scope: "../../servers" },
      { ...REQUEST, from: "2026-11-24T08:00:00+08:00" },
      { ...REQUEST, from: "2026-11-01T00:00:00.000Z" },
      "full_bundle",
      null,
    ];
    for (const request of bad) {
      const outcome = await collectFeedbackDiagnosticsBundle(input({ request, exporter: packed.exporter }));
      assert.equal(outcome.status, "rejected", JSON.stringify(request));
    }
    assert.equal(packed.windows.length, 0);
  });

  test("the exporter receives only a window (the server id is bound by the Computer)", async () => {
    const packed = await packedZip();
    await collectFeedbackDiagnosticsBundle(input({ exporter: packed.exporter, fetchImpl: server().fetchImpl as never }));
    assert.equal(packed.windows.length, 1);
    assert.deepEqual(Object.keys(packed.windows[0]!).sort(), ["from", "to"]);
  });

  test("busy and rate limited come back as their own statuses", async () => {
    const busy = await collectFeedbackDiagnosticsBundle(input({ exporter: async () => ({ ok: false, code: "diagnostics_busy" }) }));
    assert.equal(busy.status, "busy");
    const limited = await collectFeedbackDiagnosticsBundle(input({ exporter: async () => ({ ok: false, code: "diagnostics_rate_limited", retryAfterMs: 125_000 }) }));
    assert.equal(limited.status, "rate_limited");
    assert.match(limited.error ?? "", /3 bundles per machine per hour; try again in 3 min/);
  });

  test("privacy mode, a missing Computer hook or worker URL: nothing is packed", async () => {
    const packed = await packedZip();
    assert.equal((await collectFeedbackDiagnosticsBundle(input({ exporter: packed.exporter, privacyMode: true }))).status, "rejected");
    assert.equal((await collectFeedbackDiagnosticsBundle(input({ exporter: null }))).status, "unsupported");
    assert.equal((await collectFeedbackDiagnosticsBundle(input({ exporter: packed.exporter, workerUrl: null }))).status, "failed");
    assert.equal(packed.windows.length, 0);
  });

  test("over the 10 MiB limit: not uploaded, still removed", async () => {
    const packed = await packedZip(Buffer.alloc(64, 1));
    const { fetchImpl, captured } = server();
    const outcome = await collectFeedbackDiagnosticsBundle(input({ exporter: packed.exporter, fetchImpl: fetchImpl as never, maxBytes: 32 }));
    assert.equal(outcome.status, "failed");
    assert.equal(outcome.bytes, 64);
    assert.deepEqual(captured.calls, []);
    assert.equal(packed.cleanups(), 1);
    assert.equal(FEEDBACK_DIAGNOSTICS_BUNDLE_MAX_UPLOAD_BYTES, 10 * 1024 * 1024);
  });

  test("an older server or worker that does not know the kind: unsupported, nothing uploaded, removed", async () => {
    for (const opts of [{ signKind: false }, { ackKind: false }]) {
      const packed = await packedZip();
      const { fetchImpl, captured } = server(opts);
      const outcome = await collectFeedbackDiagnosticsBundle(input({ exporter: packed.exporter, fetchImpl: fetchImpl as never }));
      assert.equal(outcome.status, "unsupported", JSON.stringify(opts));
      assert.equal(captured.uploaded, null);
      assert.equal(packed.cleanups(), 1);
    }
  });

  test("a failed upload or a throwing packer: failed, and the zip is still removed", async () => {
    const packed = await packedZip();
    const { fetchImpl } = server({ putStatus: 500 });
    const outcome = await collectFeedbackDiagnosticsBundle(input({ exporter: packed.exporter, fetchImpl: fetchImpl as never }));
    assert.equal(outcome.status, "failed");
    assert.equal(packed.cleanups(), 1);
    const thrown = await collectFeedbackDiagnosticsBundle(input({ exporter: async () => { throw new Error("disk full"); } }));
    assert.deepEqual(thrown, { status: "failed", error: "packing failed: disk full" });
  });
});
