// #132: the Computer diagnostics zip (computer_diagnostics_bundle) is stored
// as uploaded (application/zip, no encoding), bound to a report, an agent and a
// request, capped at 10 MiB, filed in the report folder and never ingested.
import { createHash, createHmac } from "node:crypto";
import assert from "node:assert/strict";
import { FEEDBACK_DIAGNOSTICS_BUNDLE_MAX_UPLOAD_BYTES } from "@botiverse/raft-shared";
import { handleRequest, type TraceUploadWorkerEnv } from "../index";

const SECRET = "diagnostics-bundle-secret";
const AGENT_ID = "0b0e2a8e-1d2c-4f3a-9a1b-0c0d0e0f1a2b";
const REPORT_ID = "1d6f0b7a-3c2e-4a59-9e8d-5f4b3a2c1e01";

class MockR2Bucket {
  puts: Array<{ key: string; body: ArrayBuffer | string; options?: { customMetadata?: Record<string, string>; httpMetadata?: Record<string, string> } }> = [];
  async put(key: string, value: ArrayBuffer | string, options?: MockR2Bucket["puts"][number]["options"]) {
    this.puts.push({ key, body: value, options });
    return { etag: "etag" };
  }
  async get(key: string) {
    const put = [...this.puts].reverse().find((p) => p.key === key);
    if (!put) return null;
    return { body: new Response(put.body).body, customMetadata: put.options?.customMetadata };
  }
}

class Ctx {
  promises: Promise<unknown>[] = [];
  waitUntil(p: Promise<unknown>) { this.promises.push(p); }
}

function sign(claims: Record<string, unknown>): string {
  const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
  return `${payload}.${createHmac("sha256", SECRET).update(payload).digest("base64url")}`;
}

function sha256Hex(body: Uint8Array): string {
  return createHash("sha256").update(body).digest("hex");
}

function env(): { env: TraceUploadWorkerEnv; bucket: MockR2Bucket; otlpCalls: number[] } {
  const bucket = new MockR2Bucket();
  const otlpCalls: number[] = [];
  return {
    bucket,
    otlpCalls,
    env: {
      SCOPE_ATTESTATION_SECRET: SECRET,
      TRACE_BUNDLES: bucket,
      // Ingest IS configured: machine_evidence must still not go there.
      TRACE_INGEST_OTLP_ENDPOINT: "https://telescope.test/v1/traces",
      TRACE_INGEST_FETCH: async () => { otlpCalls.push(1); return new Response(null, { status: 200 }); },
    },
  };
}

function claims(metadata: Record<string, unknown>, overrides: Record<string, unknown> = {}) {
  return {
    v: 1,
    typ: "scope-attestation",
    scope: "daemon-trace-bundle:create",
    sub: "machine:machine-1",
    actorType: "machine",
    machineId: "machine-1",
    serverId: "server-1",
    aud: "trace-ingest-worker",
    resource: "servers/server-1/machines/machine-1/trace-bundles",
    nonce: "n",
    exp: Math.floor(Date.now() / 1000) + 60,
    metadata,
    ...overrides,
  };
}

const ZIP = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00, 0x08, 0x00]);

function bundleMetadata(body: Uint8Array, extra: Record<string, unknown> = {}) {
  return {
    uploadId: "upload-zip",
    objectKey: "feedback-diagnostics-bundles/server-1/machine-1/upload-zip.zip",
    bundleId: "bundle-zip",
    bundleSha256: sha256Hex(body),
    bundleSizeBytes: body.byteLength,
    maxBytes: FEEDBACK_DIAGNOSTICS_BUNDLE_MAX_UPLOAD_BYTES,
    bundleContentType: "application/zip",
    feedbackReportId: REPORT_ID,
    agentId: AGENT_ID,
    feedbackTranscriptRequestId: "req-1",
    feedbackAttachmentKind: "computer_diagnostics_bundle",
    ...extra,
  };
}

async function create(e: TraceUploadWorkerEnv, metadata: Record<string, unknown>, body: Uint8Array) {
  for (const key of Object.keys(metadata)) if (metadata[key] === undefined) delete metadata[key];
  return handleRequest(new Request("https://worker.test/api/trace-bundles", {
    method: "POST",
    body: JSON.stringify({ attestation: sign(claims(metadata)), bundleSha256: sha256Hex(body), bundleSizeBytes: body.byteLength }),
  }), e);
}

describe("trace upload worker: computer_diagnostics_bundle attachment kind", () => {
  test("create refuses the kind without its bindings, with another content type, an encoding, or a cap above 10 MiB", async () => {
    const { env: e } = env();
    const ok = await create(e, bundleMetadata(ZIP), ZIP);
    assert.equal(ok.status, 200, await ok.clone().text());
    assert.equal((await ok.json() as { feedbackAttachmentKind?: string }).feedbackAttachmentKind, "computer_diagnostics_bundle");
    for (const extra of [
      { agentId: undefined }, { feedbackReportId: undefined }, { feedbackTranscriptRequestId: undefined },
      { bundleContentType: "application/json" }, { bundleContentEncoding: "gzip" },
      { maxBytes: FEEDBACK_DIAGNOSTICS_BUNDLE_MAX_UPLOAD_BYTES + 1 },
    ]) {
      const res = await create(e, bundleMetadata(ZIP, extra), ZIP);
      assert.equal(res.status, 400, JSON.stringify(extra));
    }
  });

  test("a zip is stored as uploaded at its own key, filed under the report, never ingested; a non-zip body is refused", async () => {
    const { env: e, bucket, otlpCalls } = env();
    const ctx = new Ctx();
    const createRes = await create(e, bundleMetadata(ZIP), ZIP);
    const session = await createRes.json() as { upload: { url: string } };
    const putRes = await handleRequest(new Request(session.upload.url, { method: "PUT", body: ZIP }), e, ctx);
    assert.equal(putRes.status, 200, await putRes.clone().text());
    await Promise.all(ctx.promises);
    assert.equal(otlpCalls.length, 0, "no OTLP call");
    const object = bucket.puts.find((p) => p.key === "feedback-diagnostics-bundles/server-1/machine-1/upload-zip.zip");
    assert.ok(object, "stored at its own key");
    assert.equal(object.options?.httpMetadata?.contentType, "application/zip");
    assert.equal(object.options?.httpMetadata?.contentEncoding, undefined);
    const ledger = bucket.puts.find((p) => p.key === `feedback-report-ledgers/server-1/${REPORT_ID}/trace-upload-zip.json`);
    assert.ok(ledger, "filed in the report folder");
    assert.equal((JSON.parse(String(ledger.body)) as Record<string, unknown>).scopedb_status, "skipped");

    const notZip = new Uint8Array(Buffer.from("not a zip!"));
    const { env: e2, bucket: bucket2 } = env();
    const created = await create(e2, bundleMetadata(notZip), notZip);
    const s2 = await created.json() as { upload: { url: string } };
    const bad = await handleRequest(new Request(s2.upload.url, { method: "PUT", body: notZip }), e2, new Ctx());
    assert.equal(bad.status, 400);
    assert.equal(bucket2.puts.some((p) => p.key.startsWith("feedback-diagnostics-bundles/")), false);
  });
});
