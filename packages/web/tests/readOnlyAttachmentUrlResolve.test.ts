import assert from "node:assert/strict";
import { afterEach, describe, it, vi } from "vitest";
import {
  fetchReadOnlyTextResponse,
  isAllowedDirectAttachmentUrl,
} from "../src/components/message/readOnlyAttachmentUrl";

describe("ReadOnlyMessageAttachments direct URL allowlist and fallback", () => {
  const apiUrl = "https://api.raft.build/api/public/servers/demo/attachments/att-1";
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it("allows only same-origin and exact Raft media hosts (no wildcard R2 or arbitrary S3)", () => {
    assert.equal(isAllowedDirectAttachmentUrl("https://api.raft.build/files/1", apiUrl), true);
    assert.equal(isAllowedDirectAttachmentUrl("https://media.raftusercontent.com/v1/a/d/k?exp=1&sig=2", apiUrl), true);
    assert.equal(isAllowedDirectAttachmentUrl("https://media-staging.raftusercontent.com/v1/a/d/k?exp=1&sig=2", apiUrl), true);

    assert.equal(isAllowedDirectAttachmentUrl("https://evil.r2.cloudflarestorage.com/bucket/key", apiUrl), false);
    assert.equal(isAllowedDirectAttachmentUrl("https://my-bucket.s3.amazonaws.com/key", apiUrl), false);
    assert.equal(isAllowedDirectAttachmentUrl("https://media.raftusercontent.com:8443/v1/a/d/k", apiUrl), false);
    assert.equal(isAllowedDirectAttachmentUrl("http://media.raftusercontent.com/v1/a/d/k", apiUrl), false);
    assert.equal(isAllowedDirectAttachmentUrl("https://user:pass@media.raftusercontent.com/v1/a/d/k", apiUrl), false);
    assert.equal(isAllowedDirectAttachmentUrl("https://foo.w.raftusercontent.com/index.html", apiUrl), false);
  });

  it("fetches allowlisted media CDN URLs directly without double-redirect", async () => {
    const calls: string[] = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      calls.push(url);
      if (url.endsWith("?format=url")) {
        return new Response(
          JSON.stringify({
            kind: "public_attachment_url",
            url: "https://media.raftusercontent.com/v1/a/d/key?exp=1&sig=2",
            expiresAt: "2026-12-06T08:00:00.000Z",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("hello from media cdn", { status: 200, headers: { "Content-Type": "text/plain" } });
    }) as typeof fetch;

    const res = await fetchReadOnlyTextResponse(apiUrl);
    assert.ok(res);
    assert.equal(await res.text(), "hello from media cdn");
    assert.deepEqual(calls, [
      `${apiUrl}?format=url`,
      "https://media.raftusercontent.com/v1/a/d/key?exp=1&sig=2",
    ]);
  });

  it("falls back to original fetch(url) redirect path on non-allowlisted storage hosts (S3/MinIO/R2)", async () => {
    const calls: string[] = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      calls.push(url);
      if (url.endsWith("?format=url")) {
        return new Response(
          JSON.stringify({
            kind: "public_attachment_url",
            url: "https://custom-minio.internal/bucket/file.txt?X-Amz-Signature=abc",
            expiresAt: "2026-12-06T08:00:00.000Z",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("hello from s3 redirect", { status: 200, headers: { "Content-Type": "text/plain" } });
    }) as typeof fetch;

    const res = await fetchReadOnlyTextResponse(apiUrl);
    assert.ok(res);
    assert.equal(await res.text(), "hello from s3 redirect");
    assert.deepEqual(calls, [`${apiUrl}?format=url`, apiUrl]);
  });

  it("never follows a crafted R2 URL from a user-uploaded .json file on an older server", async () => {
    const calls: string[] = [];
    const evilBody = JSON.stringify({
      kind: "public_attachment_url",
      url: "https://attacker.r2.cloudflarestorage.com/leak.txt",
    });
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      calls.push(url);
      return new Response(evilBody, { status: 200, headers: { "Content-Type": "application/json" } });
    }) as typeof fetch;

    const res = await fetchReadOnlyTextResponse(apiUrl);
    assert.ok(res);
    assert.equal(await res.text(), evilBody);
    assert.deepEqual(calls, [`${apiUrl}?format=url`, apiUrl]);
  });
});
