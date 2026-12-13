import assert from "node:assert/strict";
import { test } from "vitest";
import { AgentMigrationInsecureObjectUrlError, assertAgentMigrationObjectUrl } from "./agentMigrationObjectUrl";

test("https chunk URLs pass unchanged", () => {
  const url = "https://acct.r2.cloudflarestorage.com/bucket/agent-migrations/s/resumable/g/chunks/0?X-Amz-Signature=abc";
  assert.equal(assertAgentMigrationObjectUrl(url), url);
});

test("plain http passes only to a loopback host", () => {
  for (const url of [
    "http://localhost:9000/bucket/key",
    "http://127.0.0.1:41234/object-store/chunk-0",
    "http://127.1.2.3/x",
    "http://[::1]:9000/x",
    "http://rustfs.localhost/x",
  ]) {
    assert.equal(assertAgentMigrationObjectUrl(url), url, url);
  }
});

test("plaintext to anywhere else, other schemes and unparsable URLs are refused without echoing the URL", () => {
  for (const [url, protocol] of [
    ["http://acct.r2.cloudflarestorage.com/bucket/key?X-Amz-Signature=secret", "http"],
    ["http://10.0.0.5:9000/key?X-Amz-Signature=secret", "http"],
    ["http://localhost.evil.example/key?X-Amz-Signature=secret", "http"],
    ["http://127.0.0.1.evil.example/key?X-Amz-Signature=secret", "http"],
    ["ftp://storage.example/key?X-Amz-Signature=secret", "ftp"],
    ["file:///etc/passwd", "file"],
    ["not a url X-Amz-Signature=secret", "invalid"],
  ] as const) {
    assert.throws(
      () => assertAgentMigrationObjectUrl(url),
      (error: unknown) => error instanceof AgentMigrationInsecureObjectUrlError
        && error.message === `MIGRATION_CHUNK_URL_INSECURE:${protocol}`
        && !error.message.includes("secret"),
      url,
    );
  }
});
