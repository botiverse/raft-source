// ② Feishu → Raft files (#botiverse-raft-IM-bridge:#81): the Feishu inbound attachment adapter against the fake
// Feishu server, with the real Open API client. The source resolver is a stub here (the stored-event lookup runs for
// real in feishuBridgeInbound.db.test.ts): the adapter must ask it first and make no request when it says no.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";

import { afterEach, beforeEach, describe, test } from "vitest";

import {
  type ExternalAttachmentAuthority,
  type ExternalAttachmentProviderFailure,
  INBOUND_ATTACHMENT_MIN_ATTEMPTS,
  INBOUND_ATTACHMENT_RETRY_WINDOW_MS,
} from "./externalAttachmentProviderAdapter";
import { createFakeFeishuServer, type FakeFeishuServer } from "./feishuBridgeFakeServer.testkit";
import {
  type FeishuInboundAttachmentRef,
  feishuInboundAttachmentRefs,
  feishuInboundProviderFileId,
  parseFeishuInboundProviderFileId,
} from "./feishuBridgeInboundRender";
import { createFeishuOpenApi, FEISHU_RESOURCE_MAX_BYTES, type FeishuOpenApi } from "./feishuBridgeOpenApi";
import {
  createFeishuInboundAttachmentAdapter,
  FeishuInboundAttachmentError,
  type FeishuInboundFileSource,
  feishuInboundFilename,
} from "./feishuInboundAttachmentAdapter";

const MESSAGE = "om_inbound0001";
const SENDER = "ou_alice0001";
const CREATED = new Date("2026-12-01T00:00:00.000Z");
const authority: ExternalAttachmentAuthority = {
  provider: "feishu",
  appRegistrationId: "registration-1",
  installId: "install-1",
  workspaceId: "fake-tenant-key",
  providerAuthorityId: "fake-tenant-key",
  providerConversationId: "oc_group0001",
  connectionEpoch: 1,
  bindingId: "binding-1",
  bindingEpoch: 2,
};
const signal = new AbortController().signal;

let fake: FakeFeishuServer;
beforeEach(async () => {
  fake = await createFakeFeishuServer();
});
afterEach(async () => {
  await fake.close();
});

function harness(options: {
  sources?: Map<string, FeishuInboundFileSource>;
  api?: FeishuOpenApi;
} = {}) {
  const api = options.api ?? createFeishuOpenApi({ region: "feishu", originOverride: fake.baseUrl });
  let invalidations = 0;
  let lookups = 0;
  const adapter = createFeishuInboundAttachmentAdapter({
    api,
    tokens: {
      async acquire() {
        const outcome = await api.requestTenantToken({ appId: fake.app.appId, appSecret: fake.app.appSecret });
        assert.equal(outcome.kind, "token");
        return { kind: "token", token: (outcome as { token: string }).token, appSecretRevision: 1 };
      },
      invalidate() { invalidations += 1; },
    },
    async resolveSource({ providerFileId }) {
      lookups += 1;
      return options.sources?.get(providerFileId) ?? null;
    },
  });
  return { adapter, invalidations: () => invalidations, lookups: () => lookups };
}

function source(ref: FeishuInboundAttachmentRef): FeishuInboundFileSource {
  return { ref, senderOpenId: SENDER, createdAt: CREATED };
}

/** A file the fake serves and the stored event listed. */
function received(
  ref: FeishuInboundAttachmentRef,
  bytes: Buffer,
  contentType: string | null,
  extra: { omitContentLength?: boolean; gzip?: boolean; contentDisposition?: string } = {},
) {
  const providerFileId = feishuInboundProviderFileId(MESSAGE, ref);
  fake.addResource({ messageId: MESSAGE, key: ref.key, type: ref.resourceType, bytes, contentType, ...extra });
  return { providerFileId, sources: new Map([[providerFileId, source(ref)]]) };
}

async function download(adapter: ReturnType<typeof harness>["adapter"], providerFileId: string, maximumBytes = FEISHU_RESOURCE_MAX_BYTES) {
  const inspected = await adapter.inspectInboundAsset({ authority, providerFileId, signal });
  const chunks: Uint8Array[] = [];
  for await (const chunk of adapter.downloadInboundAsset({ authority, handle: inspected.downloadHandle, maximumBytes, signal })) chunks.push(chunk);
  return { metadata: inspected.metadata, bytes: Buffer.concat(chunks) };
}

async function failure(promise: Promise<unknown>): Promise<ExternalAttachmentProviderFailure> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof FeishuInboundAttachmentError, String(error));
    return error.failure;
  }
  assert.fail("expected a refusal");
}

const resourceRequests = () => fake.requests.filter((request) => request.route === "resource");

const imageRef: FeishuInboundAttachmentRef = { key: "img_v3_0001", resourceType: "image", kind: "image", fileName: null };
const fileRef: FeishuInboundAttachmentRef = { key: "file_v3_0001", resourceType: "file", kind: "file", fileName: "季度报告.pdf" };

describe("provider file id", () => {
  test("`<message_id>:<image|file>:<key>`, parsed strictly", () => {
    assert.equal(feishuInboundProviderFileId(MESSAGE, imageRef), "om_inbound0001:image:img_v3_0001");
    assert.deepEqual(parseFeishuInboundProviderFileId("om_inbound0001:file:file_v3_0001"),
      { messageId: "om_inbound0001", resourceType: "file", key: "file_v3_0001" });
    for (const bad of [
      "", "om_1", "om_1:image", "om_1:video:img_1", "om_1:image:img_1:x", "..:image:img_1", "om_1:image:..", ".:file:f",
      "om_1:image:a/b", "om_1/../x:image:img_1", "om_1:image:img 1", "om_1:image:img_1?type=file", `om_1:image:${"a".repeat(320)}`,
      "om_1::img_1",
    ]) {
      assert.equal(parseFeishuInboundProviderFileId(bad), null, bad);
    }
  });

  test("a bad id is refused before the source is looked up or Feishu is asked", async () => {
    const h = harness();
    for (const bad of ["om_1:image:..", "../om_1:image:img_1", "om_1:image:img_1:x", "om_1:video:k"]) {
      assert.deepEqual(await failure(h.adapter.inspectInboundAsset({ authority, providerFileId: bad, signal })),
        { class: "deterministic", reason: "provider_file_id_invalid", retryAfterMs: null, scope: "asset_global" });
    }
    assert.equal(h.lookups(), 0);
    assert.equal(fake.requests.length, 0);
  });

  test("another provider's authority is refused", async () => {
    const h = harness();
    const result = await failure(h.adapter.inspectInboundAsset({ authority: { ...authority, provider: "slack" }, providerFileId: "om_1:image:img_1", signal }));
    assert.equal(result.class, "authority_revoked");
    assert.equal(fake.requests.length, 0);
  });
});

describe("only files of a message Raft received by event", () => {
  test("a message id with no stored inbound event (or a key it did not list) is refused with zero HTTP requests", async () => {
    // The fake would serve it: the refusal is the adapter's, before any request (no token either).
    fake.addResource({ messageId: "om_never_received", key: "img_v3_x", type: "image", bytes: Buffer.from("x") });
    const h = harness();
    const result = await failure(h.adapter.inspectInboundAsset({ authority, providerFileId: "om_never_received:image:img_v3_x", signal }));
    assert.deepEqual(result, { class: "deterministic", reason: "provider_file_not_in_received_message", retryAfterMs: null, scope: "asset_global" });
    assert.equal(h.lookups(), 1);
    assert.equal(fake.requests.length, 0);
  });

  test("a source that names another key or type is refused too", async () => {
    const { providerFileId } = received(imageRef, Buffer.from("png"), "image/png");
    const h = harness({ sources: new Map([[providerFileId, source({ ...imageRef, key: "img_v3_other" })]]) });
    assert.equal((await failure(h.adapter.inspectInboundAsset({ authority, providerFileId, signal }))).reason, "provider_file_not_in_received_message");
    assert.equal(fake.requests.length, 0);
  });
});

describe("download", () => {
  test("an image: type=image, the bytes as Feishu sent them; `image.<ext>`, size and type from the answer; deterministic between phases", async () => {
    const bytes = randomBytes(70_000);
    const { providerFileId, sources } = received(imageRef, bytes, "image/png");
    const h = harness({ sources });
    const first = await h.adapter.inspectInboundAsset({ authority, providerFileId, signal });
    const { metadata, bytes: downloaded } = await download(h.adapter, providerFileId);
    assert.deepEqual(metadata, first.metadata);
    assert.deepEqual(metadata, {
      providerFileId,
      sourceExternalActorId: SENDER,
      filename: "image.png",
      declaredSizeBytes: bytes.length,
      mimeType: "image/png",
      providerCreatedAt: CREATED,
    });
    assert.ok(downloaded.equals(bytes));
    const requests = resourceRequests();
    assert.equal(requests.length, 3, "inspect twice (both phases), download once");
    for (const request of requests) {
      assert.equal(request.method, "GET");
      assert.equal(request.path, `/open-apis/im/v1/messages/${MESSAGE}/resources/img_v3_0001?type=image`);
      assert.match(request.authorization ?? "", /^Bearer t-/u);
    }
  });

  test("a file: type=file, the event's file_name", async () => {
    const bytes = Buffer.from("%PDF-1.7 report");
    const { providerFileId, sources } = received(fileRef, bytes, "application/pdf");
    const { metadata, bytes: downloaded } = await download(harness({ sources }).adapter, providerFileId);
    assert.equal(metadata.filename, "季度报告.pdf");
    assert.equal(metadata.mimeType, "application/pdf");
    assert.ok(downloaded.equals(bytes));
    assert.equal(resourceRequests()[0]!.path, `/open-apis/im/v1/messages/${MESSAGE}/resources/file_v3_0001?type=file`);
  });

  test("no Content-Length: counting stops past the recipient plan's limit, read no further than it", async () => {
    const size = 1024 * 1024;
    const chunk = new Uint8Array(64 * 1024).fill(3);
    let served = 0;
    const counting = createFeishuOpenApi({
      region: "feishu",
      fetch: (async (input: string | URL | Request) => {
        if (String(input).includes("tenant_access_token")) {
          return new Response(JSON.stringify({ code: 0, tenant_access_token: "t-x", expire: 7200 }), { status: 200 });
        }
        let sent = 0;
        const body = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (sent >= size) return controller.close();
            sent += chunk.byteLength;
            served += chunk.byteLength;
            controller.enqueue(chunk);
          },
        });
        return new Response(body, { status: 200, headers: { "content-type": "application/zip" } });
      }) as typeof fetch,
    });
    const h = harness({ api: counting, sources: new Map([["om_1:file:file_plan", source({ ...fileRef, key: "file_plan" })]]) });
    await assert.rejects(
      h.adapter.inspectInboundAsset({ authority, providerFileId: "om_1:file:file_plan", signal, maximumBytes: 100_000 }),
      (error: unknown) => error instanceof Error && error.message === "recipient_plan_file_limit_exceeded",
    );
    assert.ok(served <= 100_000 + 2 * chunk.byteLength, `read ${served} bytes for a 100 KB plan`);
    // Within the plan: counted as before.
    const within = await h.adapter.inspectInboundAsset({ authority, providerFileId: "om_1:file:file_plan", signal, maximumBytes: 2 * size });
    assert.equal(within.metadata.declaredSizeBytes, size);
  });

  test("no Content-Length: the size is the counted body, the same in both phases", async () => {
    const bytes = randomBytes(50_000);
    const { providerFileId, sources } = received(fileRef, bytes, "application/zip", { omitContentLength: true });
    const { metadata, bytes: downloaded } = await download(harness({ sources }).adapter, providerFileId);
    assert.equal(metadata.declaredSizeBytes, bytes.length);
    assert.ok(downloaded.equals(bytes));
  });

  test("over the bound: a file larger than the plan allows is refused before reading; a stream past its size stops", async () => {
    const bytes = randomBytes(4_096);
    const { providerFileId, sources } = received(fileRef, bytes, "application/octet-stream");
    const h = harness({ sources });
    const inspected = await h.adapter.inspectInboundAsset({ authority, providerFileId, signal });
    const before = resourceRequests().length;
    const plan = await failure((async () => {
      for await (const chunk of h.adapter.downloadInboundAsset({ authority, handle: inspected.downloadHandle, maximumBytes: 1_024, signal })) void chunk;
    })());
    assert.deepEqual(plan, { class: "deterministic", reason: "provider_file_size_exceeds_plan", retryAfterMs: null, scope: "occurrence_local" });
    assert.equal(resourceRequests().length, before, "no download");

    // A body longer than its Content-Length / the inspected size (a fetch that answers more than it declared).
    const lying = createFeishuOpenApi({
      region: "feishu",
      fetch: (async (input: string | URL | Request) => {
        if (String(input).includes("tenant_access_token")) {
          return new Response(JSON.stringify({ code: 0, tenant_access_token: "t-x", expire: 7200 }), { status: 200 });
        }
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array(3));
            controller.enqueue(new Uint8Array(3));
            controller.close();
          },
        });
        return new Response(body, { status: 200, headers: { "content-type": "image/png" } });
      }) as typeof fetch,
    });
    const lyingHarness = harness({ api: lying, sources: new Map([["om_1:image:img_1", source({ ...imageRef, key: "img_1" })]]) });
    const handle = { ...(await lyingHarness.adapter.inspectInboundAsset({ authority, providerFileId: "om_1:image:img_1", signal })).downloadHandle, declaredSizeBytes: 4 };
    const chunks: Uint8Array[] = [];
    const stream = await failure((async () => {
      for await (const chunk of lyingHarness.adapter.downloadInboundAsset({ authority, handle, maximumBytes: 1_024, signal })) chunks.push(chunk);
    })());
    assert.equal(stream.reason, "provider_file_stream_exceeded_bound");
    assert.equal(stream.class, "deterministic");
    assert.equal(chunks.reduce((total, chunk) => total + chunk.byteLength, 0), 3, "nothing past the bound is handed on");
  });

  test("no Content-Length and past Feishu's 100 MB: counting stops at the bound", async () => {
    let served = 0;
    const endless = createFeishuOpenApi({
      region: "feishu",
      fetch: (async (input: string | URL | Request) => {
        if (String(input).includes("tenant_access_token")) {
          return new Response(JSON.stringify({ code: 0, tenant_access_token: "t-x", expire: 7200 }), { status: 200 });
        }
        const chunk = new Uint8Array(1024 * 1024);
        const body = new ReadableStream<Uint8Array>({
          pull(controller) {
            served += chunk.byteLength;
            controller.enqueue(chunk);
          },
        });
        return new Response(body, { status: 200, headers: { "content-type": "application/octet-stream" } });
      }) as typeof fetch,
    });
    const h = harness({ api: endless, sources: new Map([["om_1:file:file_1", source({ ...fileRef, key: "file_1" })]]) });
    const result = await failure(h.adapter.inspectInboundAsset({ authority, providerFileId: "om_1:file:file_1", signal }));
    assert.deepEqual(result, { class: "deterministic", reason: "provider_file_size_exceeds_limit", retryAfterMs: null, scope: "asset_global" });
    assert.ok(served <= FEISHU_RESOURCE_MAX_BYTES + 4 * 1024 * 1024, `read ${served} bytes`);
  });

  test("Content-Length mismatch: a file whose length changed between inspect and download is refused", async () => {
    const { providerFileId, sources } = received(fileRef, Buffer.from("first version"), "application/pdf");
    const h = harness({ sources });
    const inspected = await h.adapter.inspectInboundAsset({ authority, providerFileId, signal });
    fake.addResource({ messageId: MESSAGE, key: fileRef.key, type: "file", bytes: Buffer.from("a longer second version"), contentType: "application/pdf" });
    const result = await failure((async () => {
      for await (const chunk of h.adapter.downloadInboundAsset({ authority, handle: inspected.downloadHandle, maximumBytes: 1_024, signal })) void chunk;
    })());
    assert.deepEqual(result, { class: "deterministic", reason: "provider_file_size_changed", retryAfterMs: null, scope: "asset_global" });
  });

  test("a content type the kernel does not store (text/html, svg) is refused at inspect; an unreadable one too", async () => {
    for (const [index, contentType, reason] of [
      [1, "text/html; charset=utf-8", "provider_file_mime_disallowed"],
      [2, "image/svg+xml", "provider_file_mime_disallowed"],
      [3, "not a type", "provider_file_mime_invalid"],
    ] as const) {
      const ref = { ...fileRef, key: `file_v3_mime${index}` };
      const { providerFileId, sources } = received(ref, Buffer.from("<html>"), contentType);
      assert.deepEqual(await failure(harness({ sources }).adapter.inspectInboundAsset({ authority, providerFileId, signal })),
        { class: "deterministic", reason, retryAfterMs: null, scope: "asset_global" }, contentType);
    }
  });
});

describe("answers that are not what they seem", () => {
  test("a compressed answer: identity is asked for, and a gzip body anyway is counted, not taken at its compressed length", async () => {
    // Compressible: its gzip is far shorter than the file.
    const bytes = Buffer.alloc(200_000, "feishu ");
    const { providerFileId, sources } = received(fileRef, bytes, "application/pdf", { gzip: true });
    const { metadata, bytes: downloaded } = await download(harness({ sources }).adapter, providerFileId);
    assert.equal(metadata.declaredSizeBytes, bytes.length);
    assert.ok(downloaded.equals(bytes));
    const requests = resourceRequests();
    assert.ok(requests.length > 0);
    for (const request of requests) assert.equal(request.acceptEncoding, "identity");
  });

  test("a 200 answer that is exactly Feishu's error envelope refuses only this file; any other JSON is the file", async () => {
    let invalidations = 0;
    const inspectWith200 = async (code: number) => {
      const { providerFileId, sources } = received(imageRef, Buffer.from("png"), "image/png");
      fake.injectFault("resource", { kind: "error_code", code, httpStatus: 200 });
      const h = harness({ sources });
      const result = await failure(h.adapter.inspectInboundAsset({ authority, providerFileId, signal }));
      invalidations += h.invalidations();
      return result;
    };
    assert.deepEqual(await inspectWith200(234009),
      { class: "deterministic", reason: "provider_conversation_external", retryAfterMs: null, scope: "occurrence_local" });
    assert.deepEqual(await inspectWith200(234003),
      { class: "deterministic", reason: "feishu_resource_refused:feishu_234003", retryAfterMs: null, scope: "asset_global" });
    // A user's JSON file can look like the envelope: from a 200 the code never marks the scope missing (the banner),
    // never drops the token, and never holds the group as a rate limit.
    assert.equal((await inspectWith200(99991672)).reason, "feishu_resource_refused:feishu_99991672");
    assert.equal((await inspectWith200(99991400)).reason, "feishu_resource_refused:feishu_99991400");
    assert.equal((await inspectWith200(99991663)).reason, "feishu_resource_refused:feishu_99991663");
    assert.equal(invalidations, 0, "no token dropped for a 200 envelope");

    // A JSON file is downloaded as it is: code 0, no code, other fields, longer than the 64 KB read, or the envelope
    // itself sent as an attachment (Content-Disposition).
    for (const [index, [body, contentDisposition]] of ([
      [JSON.stringify({ code: 0, msg: "a json file" }), undefined],
      [JSON.stringify({ rows: [1, 2, 3] }), undefined],
      [JSON.stringify({ code: 99991672, msg: "x", rows: [] }), undefined],
      [JSON.stringify({ code: 99991672 }), undefined],
      [JSON.stringify({ code: 1, msg: "x", padding: "x".repeat(70 * 1024) }), undefined],
      [JSON.stringify({ code: 99991672, msg: "x" }), 'attachment; filename="scope.json"'],
    ] as Array<[string, string | undefined]>).entries()) {
      const ref = { ...fileRef, key: `file_v3_json${index}` };
      const bytes = Buffer.from(body);
      const { providerFileId, sources } = received(ref, bytes, "application/json; charset=utf-8",
        contentDisposition === undefined ? {} : { contentDisposition });
      const { metadata, bytes: downloaded } = await download(harness({ sources }).adapter, providerFileId);
      assert.equal(metadata.declaredSizeBytes, bytes.length);
      assert.ok(downloaded.equals(bytes), body.slice(0, 40));
    }
  });

  test("a body counted at one phase (no Content-Length) is not read again at the next: two full reads, not three", async () => {
    const size = 1024 * 1024;
    const chunk = new Uint8Array(64 * 1024).fill(7);
    let served = 0;
    const counting = createFeishuOpenApi({
      region: "feishu",
      fetch: (async (input: string | URL | Request) => {
        if (String(input).includes("tenant_access_token")) {
          return new Response(JSON.stringify({ code: 0, tenant_access_token: "t-x", expire: 7200 }), { status: 200 });
        }
        let sent = 0;
        const body = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (sent >= size) return controller.close();
            sent += chunk.byteLength;
            served += chunk.byteLength;
            controller.enqueue(chunk);
          },
        }, { highWaterMark: 0 });
        return new Response(body, { status: 200, headers: { "content-type": "application/octet-stream" } });
      }) as typeof fetch,
    });
    const h = harness({ api: counting, sources: new Map([["om_1:file:file_1", source({ ...fileRef, key: "file_1" })]]) });
    const first = await h.adapter.inspectInboundAsset({ authority, providerFileId: "om_1:file:file_1", signal });
    assert.equal(first.metadata.declaredSizeBytes, size);
    const { metadata, bytes } = await download(h.adapter, "om_1:file:file_1");
    assert.equal(metadata.declaredSizeBytes, size);
    assert.equal(bytes.length, size);
    assert.ok(served <= 2 * size + 2 * chunk.byteLength, `read ${served} bytes for a ${size}-byte file`);
  });
});

describe("retries are bounded", () => {
  test("30 minutes after its first attempt, and after a few tries, a failure that would be retried ends the file", () => {
    const { adapter } = harness();
    const created = new Date("2026-12-01T00:00:00.000Z");
    const at = (ms: number, attempts = INBOUND_ATTACHMENT_MIN_ATTEMPTS, firstAttemptAt: Date | null = created) =>
      ({ jobCreatedAt: created, firstAttemptAt, attempts, now: new Date(created.getTime() + ms) });
    const exhausted = { class: "deterministic", reason: "provider_attachment_retry_exhausted", retryAfterMs: null, scope: "occurrence_local" };
    const transient = new FeishuInboundAttachmentError({ class: "transient", reason: "feishu_resource_unavailable", retryAfterMs: null, scope: "occurrence_local" });
    const limited = new FeishuInboundAttachmentError({ class: "rate_limited", reason: "feishu_rate_limited", retryAfterMs: 5_000, scope: "occurrence_local" });
    const refused = new FeishuInboundAttachmentError({ class: "deterministic", reason: "feishu_scope_missing", retryAfterMs: null, scope: "occurrence_local" });
    // Before the window: retried as before.
    assert.deepEqual(adapter.classifyFailure(transient, at(INBOUND_ATTACHMENT_RETRY_WINDOW_MS - 1)), transient.failure);
    assert.deepEqual(adapter.classifyFailure(limited, at(INBOUND_ATTACHMENT_RETRY_WINDOW_MS - 10_000)), limited.failure);
    assert.equal(adapter.classifyFailure(new Error("socket hang up"), at(60_000)).class, "transient");
    // From it on: every retryable failure (an unknown error too) ends the file; a refusal keeps its own reason.
    assert.deepEqual(adapter.classifyFailure(transient, at(INBOUND_ATTACHMENT_RETRY_WINDOW_MS)), exhausted);
    assert.deepEqual(adapter.classifyFailure(limited, at(INBOUND_ATTACHMENT_RETRY_WINDOW_MS)), exhausted);
    assert.deepEqual(adapter.classifyFailure(new Error("socket hang up"), at(2 * INBOUND_ATTACHMENT_RETRY_WINDOW_MS)), exhausted);
    assert.deepEqual(adapter.classifyFailure(refused, at(2 * INBOUND_ATTACHMENT_RETRY_WINDOW_MS)), refused.failure);
    assert.ok(INBOUND_ATTACHMENT_RETRY_WINDOW_MS <= 60 * 60_000, "well before the shared event's 24 h expiry");
  });

  test("Feishu's reset is waited for in full; a wait as long as the window, or past its end after the tries, ends the file", () => {
    const { adapter } = harness();
    const created = new Date("2026-12-01T00:00:00.000Z");
    const context = (attempts: number, nowMs: number) =>
      ({ jobCreatedAt: created, firstAttemptAt: created, attempts, now: new Date(created.getTime() + nowMs) });
    const limited = (waitMs: number) =>
      new FeishuInboundAttachmentError({ class: "rate_limited", reason: "feishu_rate_limited", retryAfterMs: waitMs, scope: "occurrence_local" });
    // A 20-minute reset early on: waited for in full (no 10-minute cut).
    assert.equal(adapter.classifyFailure(limited(20 * 60_000), context(1, 60_000)).retryAfterMs, 20 * 60_000);
    // An hour (Feishu's longest): the group would wait that long, so the file ends now, on any try.
    assert.equal(adapter.classifyFailure(limited(60 * 60_000), context(1, 0)).reason, "provider_attachment_retry_exhausted");
    // Past the window's end: waited for while the file has had fewer tries than it is owed, ended after.
    const late = INBOUND_ATTACHMENT_RETRY_WINDOW_MS - 60_000;
    assert.equal(adapter.classifyFailure(limited(5 * 60_000), context(INBOUND_ATTACHMENT_MIN_ATTEMPTS - 1, late)).retryAfterMs, 5 * 60_000);
    assert.equal(
      adapter.classifyFailure(limited(5 * 60_000), context(INBOUND_ATTACHMENT_MIN_ATTEMPTS, late)).reason,
      "provider_attachment_retry_exhausted",
    );
  });

  test("a job first worked on late (a busy queue, a paused bridge) still gets its window and its tries", () => {
    const { adapter } = harness();
    const created = new Date("2026-12-01T00:00:00.000Z");
    const late = new Date(created.getTime() + 2 * INBOUND_ATTACHMENT_RETRY_WINDOW_MS);
    const transient = new FeishuInboundAttachmentError({ class: "transient", reason: "feishu_resource_unavailable", retryAfterMs: null, scope: "occurrence_local" });
    const context = (attempts: number, firstAttemptAt: Date | null, nowMs: number) =>
      ({ jobCreatedAt: created, firstAttemptAt, attempts, now: new Date(created.getTime() + nowMs) });
    // First claimed an hour after the hand-off: its first failure is retried, the window counts from that claim.
    assert.deepEqual(adapter.classifyFailure(transient, context(1, late, 2 * INBOUND_ATTACHMENT_RETRY_WINDOW_MS)), transient.failure);
    assert.deepEqual(
      adapter.classifyFailure(transient, context(INBOUND_ATTACHMENT_MIN_ATTEMPTS, late, 3 * INBOUND_ATTACHMENT_RETRY_WINDOW_MS - 1)),
      transient.failure,
    );
    // Window passed but too few tries (it waited behind other files): retried.
    assert.deepEqual(
      adapter.classifyFailure(transient, context(INBOUND_ATTACHMENT_MIN_ATTEMPTS - 1, created, 2 * INBOUND_ATTACHMENT_RETRY_WINDOW_MS)),
      transient.failure,
    );
    // Both passed: ends.
    assert.equal(
      adapter.classifyFailure(transient, context(INBOUND_ATTACHMENT_MIN_ATTEMPTS, late, 3 * INBOUND_ATTACHMENT_RETRY_WINDOW_MS)).reason,
      "provider_attachment_retry_exhausted",
    );
  });
});

describe("Feishu's refusals", () => {
  const inspectWith = async (fault: Parameters<FakeFeishuServer["injectFault"]>[1]) => {
    const { providerFileId, sources } = received(imageRef, Buffer.from("png"), "image/png");
    fake.injectFault("resource", fault);
    return failure(harness({ sources }).adapter.inspectInboundAsset({ authority, providerFileId, signal }));
  };

  test("99991672: the read scope is missing, a clear reason for this message (not a crash)", async () => {
    assert.deepEqual(await inspectWith({ kind: "error_code", code: 99991672, httpStatus: 403 }),
      { class: "deterministic", reason: "feishu_scope_missing", retryAfterMs: null, scope: "occurrence_local" });
  });

  test("234009: the group is external", async () => {
    assert.deepEqual(await inspectWith({ kind: "error_code", code: 234009, httpStatus: 400 }),
      { class: "deterministic", reason: "provider_conversation_external", retryAfterMs: null, scope: "occurrence_local" });
  });

  test("429 / 99991400: rate limited until Feishu's reset", async () => {
    assert.deepEqual(await inspectWith({ kind: "rate_limited", resetSeconds: 7 }),
      { class: "rate_limited", reason: "feishu_rate_limited", retryAfterMs: 7_000, scope: "occurrence_local" });
    // The whole reset, an hour included (classifyFailure decides whether to wait for it).
    assert.equal((await inspectWith({ kind: "rate_limited", resetSeconds: 3_600 })).retryAfterMs, 3_600_000);
    assert.equal((await inspectWith({ kind: "error_code", code: 99991400, httpStatus: 400 })).class, "rate_limited");
  });

  test("another 4xx is refused for good; a 5xx or a dropped connection is tried again", async () => {
    assert.deepEqual(await inspectWith({ kind: "error_code", code: 234003, httpStatus: 400 }),
      { class: "deterministic", reason: "feishu_resource_refused:feishu_234003", retryAfterMs: null, scope: "asset_global" });
    assert.equal((await inspectWith({ kind: "server_error" })).class, "transient");
    assert.equal((await inspectWith({ kind: "disconnect_before" })).class, "transient");
  });

  test("a token Feishu refuses is dropped and the request made once more with a fresh one", async () => {
    const bytes = Buffer.from("png bytes");
    const { providerFileId, sources } = received(imageRef, bytes, "image/png");
    fake.injectFault("resource", { kind: "token_invalid" });
    const h = harness({ sources });
    const { bytes: downloaded } = await download(h.adapter, providerFileId);
    assert.ok(downloaded.equals(bytes));
    assert.equal(h.invalidations(), 1);
    assert.equal(resourceRequests().length, 3, "the refused request, its retry, then the download");

    // Refused again with the fresh token: a transient failure (the kernel tries later).
    fake.injectFault("resource", { kind: "token_invalid" });
    fake.injectFault("resource", { kind: "token_invalid" });
    assert.deepEqual(await failure(h.adapter.inspectInboundAsset({ authority, providerFileId, signal })),
      { class: "transient", reason: "feishu_token_invalid", retryAfterMs: null, scope: "occurrence_local" });
    assert.equal(h.invalidations(), 2);
  });
});

describe("what a message brings in", () => {
  test("image, file, video (its file, not its cover), voice, post img nodes; a sticker never; 10 at most, each key once", () => {
    const refs = (messageType: string, content: unknown) => feishuInboundAttachmentRefs({ messageType, content: JSON.stringify(content) }, { messageId: MESSAGE });
    assert.deepEqual(refs("image", { image_key: "img_1" }), [{ key: "img_1", resourceType: "image", kind: "image", fileName: null }]);
    assert.deepEqual(refs("file", { file_key: "file_1", file_name: "a.pdf" }), [{ key: "file_1", resourceType: "file", kind: "file", fileName: "a.pdf" }]);
    assert.deepEqual(refs("media", { file_key: "file_2", image_key: "img_cover", file_name: "clip.mp4", duration: 3 }),
      [{ key: "file_2", resourceType: "file", kind: "media", fileName: "clip.mp4" }]);
    assert.deepEqual(refs("audio", { file_key: "file_3", duration: 2000 }), [{ key: "file_3", resourceType: "file", kind: "audio", fileName: null }]);
    assert.deepEqual(refs("sticker", { file_key: "file_sticker" }), []);
    const images = Array.from({ length: 12 }, (_, index) => ({ tag: "img", image_key: `img_${index}` }));
    const post = refs("post", { zh_cn: { title: "t", content: [[{ tag: "text", text: "a" }, ...images.slice(0, 2)], [images[0], ...images.slice(2)]] },
      en_us: { content: [[{ tag: "img", image_key: "img_en" }]] } });
    assert.deepEqual(post.map((ref) => ref.key), images.slice(0, 10).map((image) => image.image_key));
    // Keys that cannot name a resource path never become files.
    assert.deepEqual(refs("image", { image_key: "../x" }), []);
    assert.deepEqual(refs("image", { image_key: "a:b" }), []);
    assert.deepEqual(feishuInboundAttachmentRefs({ messageType: "image", content: "{\"image_key\":\"img_1\"}" }, { messageId: "om:1" }), []);
  });

  test("names: no directory part, control or bidi characters; images and voice messages are named from their type", () => {
    assert.equal(feishuInboundFilename({ kind: "file", fileName: "../../etc/passwd" }, "application/octet-stream"), "passwd");
    assert.equal(feishuInboundFilename({ kind: "file", fileName: "C:\\Users\\me\\report.pdf" }, "application/pdf"), "report.pdf");
    assert.equal(feishuInboundFilename({ kind: "file", fileName: "invoice\u202Efdp.exe" }, "application/octet-stream"), "invoicefdp.exe");
    assert.equal(feishuInboundFilename({ kind: "file", fileName: "a\u0000b\nc.txt" }, "text/plain"), "abc.txt");
    // Soft hyphen, Mongolian vowel separator, line/paragraph separators, tag characters, word joiner.
    assert.equal(
      feishuInboundFilename({ kind: "file", fileName: "re\u00ADpo\u180Ert\u2028\u2029\u{E0041}\u{E007F}\u2060.pdf" }, "application/pdf"),
      "report.pdf",
    );
    assert.equal(feishuInboundFilename({ kind: "file", fileName: ".." }, "application/zip"), "file.bin");
    assert.equal(feishuInboundFilename({ kind: "file", fileName: null }, "application/zip"), "file.bin");
    assert.equal(feishuInboundFilename({ kind: "media", fileName: "" }, "video/mp4"), "video.mp4");
    assert.equal(feishuInboundFilename({ kind: "image", fileName: "ignored.png" }, "image/jpeg"), "image.jpg");
    assert.equal(feishuInboundFilename({ kind: "post_img", fileName: null }, "image/webp"), "image.webp");
    assert.equal(feishuInboundFilename({ kind: "audio", fileName: null }, "application/octet-stream"), "audio.opus");
    const long = feishuInboundFilename({ kind: "file", fileName: `${"长".repeat(300)}.xlsx` }, "application/octet-stream");
    assert.equal(Array.from(long).length, 200);
    assert.ok(long.endsWith(".xlsx"));
  });
});
