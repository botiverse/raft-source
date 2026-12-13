import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { AGENT_UPLOAD_INDEX_FILE, AGENT_UPLOAD_INDEX_VERSION, type AgentUploadIndexEntry } from "@botiverse/raft-shared/src/agentCliSurface";
import { afterEach, beforeEach } from "vitest";

import { globalFetchJsonTransport, setJsonTransportForTests } from "../../client";
import { attachmentUploadCommand, putFileToPresignedUrl } from "./upload";
import { mergeUploadIndex, readUploadIndex, recordUploadInIndex } from "./_uploadIndex";

let previousJsonTransport: ReturnType<typeof setJsonTransportForTests>;
beforeEach(() => { previousJsonTransport = setJsonTransportForTests(globalFetchJsonTransport); });
afterEach(() => { setJsonTransportForTests(previousJsonTransport); });

const AGENT_ID = "agent-1";
const ATTACHMENT_ID = "44444444-4444-4444-8444-444444444444";

interface Fixture {
  root: string;
  home: string;
  workspace: string;
  env: NodeJS.ProcessEnv;
  indexPath: string;
}

function fixture(): Fixture {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "raft-upload-index-")));
  const home = path.join(root, "home");
  const workspace = path.join(home, "agents", AGENT_ID);
  fs.mkdirSync(workspace, { recursive: true });
  return { root, home, workspace, env: { RAFT_HOME: home }, indexPath: path.join(workspace, AGENT_UPLOAD_INDEX_FILE) };
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function write(filePath: string, content: string): string {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
  return filePath;
}

/** A command context whose server takes small files as multipart (no direct upload). */
function multipartCtx(env: NodeJS.ProcessEnv, sizeBytes: number, onOutput: (text: string) => void = () => undefined) {
  return {
    env,
    io: { stdout: { write: (value: string) => { onOutput(value); return true; } }, stderr: { write: () => true } },
    loadAgentContext: () => ({
      agentId: AGENT_ID,
      token: "sk_agent_test",
      serverUrl: "https://api.example.test",
      clientMode: "self-hosted-runner",
      secretSource: "profile-credential-file",
      activeCapabilities: null,
    }),
    createApiClient: () => ({
      request: async (_method: string, pathname: string) => {
        if (pathname === "/internal/agent-api/attachment-upload-capabilities") {
          return { ok: true, status: 200, data: { directUploadEnabled: false, directUploadThresholdBytes: null, maxBytes: 50 * 1024 * 1024, sessionExpiresInSeconds: null }, error: null };
        }
        if (pathname === "/internal/agent-api/resolve-channel") return { ok: true, status: 200, data: { channelId: "11111111-1111-4111-8111-111111111111" }, error: null };
        throw new Error(`Unexpected request ${pathname}`);
      },
      requestMultipart: async () => ({
        ok: true,
        status: 200,
        data: { id: ATTACHMENT_ID, filename: "f.bin", mimeType: "application/octet-stream", sizeBytes, thumbnailUrl: null },
        error: null,
      }),
    }),
  };
}

/** A command context whose server takes the file by direct PUT. */
function directCtx(env: NodeJS.ProcessEnv, sizeBytes: number) {
  return {
    ...multipartCtx(env, sizeBytes),
    createApiClient: () => ({
      request: async (_method: string, pathname: string) => {
        if (pathname === "/internal/agent-api/attachment-upload-capabilities") {
          return { ok: true, status: 200, data: { directUploadEnabled: true, directUploadThresholdBytes: 1, maxBytes: 200 * 1024 * 1024, sessionExpiresInSeconds: 900 }, error: null };
        }
        if (pathname === "/internal/agent-api/resolve-channel") return { ok: true, status: 200, data: { channelId: "11111111-1111-4111-8111-111111111111" }, error: null };
        if (pathname === "/internal/agent-api/attachment-upload-sessions") {
          return { ok: true, status: 201, data: { uploadId: "33333333-3333-4333-8333-333333333333", attachmentId: ATTACHMENT_ID, state: "pending", expiresAt: "2026-07-27T08:00:00.000Z", upload: { method: "PUT", url: "https://r2.example.test/presigned", headers: { "Content-Type": "application/octet-stream", "If-None-Match": "*" } } }, error: null };
        }
        if (pathname.endsWith("/complete")) {
          return { ok: true, status: 200, data: { uploadId: "33333333-3333-4333-8333-333333333333", state: "completed", attachment: { id: ATTACHMENT_ID, filename: "big.bin", mimeType: "application/octet-stream", sizeBytes, thumbnailUrl: null } }, error: null };
        }
        throw new Error(`Unexpected request ${pathname}`);
      },
      requestMultipart: async () => { throw new Error("multipart must not run"); },
    }),
  };
}

function entry(pathName: string, n: number): AgentUploadIndexEntry {
  return { v: AGENT_UPLOAD_INDEX_VERSION, path: pathName, size: n + 1, mtimeNs: String(n), sha256: "a".repeat(64), attachmentId: `att-${n}`, uploadedAt: new Date(n * 1000).toISOString() };
}

test("a multipart upload of a workspace file records path, size, mtime (ns), sha256, attachment id and time", async () => {
  const f = fixture();
  try {
    const filePath = write(path.join(f.workspace, "shots", "a.bin"), "hello world");
    const stat = fs.statSync(filePath, { bigint: true });
    let output = "";
    await attachmentUploadCommand.handler(multipartCtx(f.env, 11, (text) => { output += text; }) as never, { path: filePath, target: "#general" });
    assert.match(output, new RegExp(`Attachment ID: ${ATTACHMENT_ID}`));
    const entries = readUploadIndex(f.indexPath);
    assert.equal(entries.length, 1);
    const [recorded] = entries;
    assert.deepEqual({ ...recorded, uploadedAt: undefined }, {
      v: 1,
      path: "shots/a.bin",
      size: 11,
      mtimeNs: stat.mtimeNs.toString(),
      sha256: sha256("hello world"),
      attachmentId: ATTACHMENT_ID,
      uploadedAt: undefined,
    });
    assert.ok(!Number.isNaN(Date.parse(recorded!.uploadedAt)));
    // Nothing is left beside the index (no lock, no temp file).
    assert.deepEqual(fs.readdirSync(path.dirname(f.indexPath)), ["attachments-sent.jsonl"]);
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test("a direct upload hashes the body as the PUT reads it", async () => {
  const f = fixture();
  const originalFetch = globalThis.fetch;
  try {
    const content = "x".repeat(200_000);
    const filePath = write(path.join(f.workspace, "big.bin"), content);
    let received = 0;
    globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      for await (const chunk of init!.body as unknown as AsyncIterable<Buffer>) received += chunk.length;
      return new Response(null, { status: 200 });
    }) as typeof fetch;
    await attachmentUploadCommand.handler(directCtx(f.env, content.length) as never, { path: filePath, target: "#general" });
    assert.equal(received, content.length);
    const entries = readUploadIndex(f.indexPath);
    assert.deepEqual(entries.map((e) => [e.path, e.size, e.sha256, e.attachmentId]), [["big.bin", content.length, sha256(content), ATTACHMENT_ID]]);
  } finally {
    globalThis.fetch = originalFetch;
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test("a direct upload whose body was not read (412 already there) still records the file's sha256", async () => {
  const f = fixture();
  const originalFetch = globalThis.fetch;
  try {
    const filePath = write(path.join(f.workspace, "again.bin"), "same bytes");
    globalThis.fetch = (async () => new Response(null, { status: 412 })) as typeof fetch;
    await attachmentUploadCommand.handler(directCtx(f.env, 10) as never, { path: filePath, target: "#general" });
    assert.deepEqual(readUploadIndex(f.indexPath).map((e) => e.sha256), [sha256("same bytes")]);
  } finally {
    globalThis.fetch = originalFetch;
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test("files outside the workspace, and symlinks out of it, are not recorded; a link inside records the real path", async () => {
  const f = fixture();
  try {
    const outside = write(path.join(f.root, "elsewhere", "o.bin"), "outside");
    await attachmentUploadCommand.handler(multipartCtx(f.env, 7) as never, { path: outside, target: "#general" });
    const escaping = path.join(f.workspace, "link-out.bin");
    fs.symlinkSync(outside, escaping);
    await attachmentUploadCommand.handler(multipartCtx(f.env, 7) as never, { path: escaping, target: "#general" });
    assert.equal(fs.existsSync(f.indexPath), false);

    const real = write(path.join(f.workspace, "real", "r.bin"), "inside");
    const inner = path.join(f.workspace, "link-in.bin");
    fs.symlinkSync(real, inner);
    await attachmentUploadCommand.handler(multipartCtx(f.env, 6) as never, { path: inner, target: "#general" });
    assert.deepEqual(readUploadIndex(f.indexPath).map((e) => e.path), ["real/r.bin"]);
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test("no workspace on this machine: the upload succeeds and nothing is written", async () => {
  const f = fixture();
  try {
    const filePath = write(path.join(f.root, "f.bin"), "abc");
    let output = "";
    await attachmentUploadCommand.handler(multipartCtx({ RAFT_HOME: path.join(f.root, "no-home") }, 3, (text) => { output += text; }) as never, { path: filePath, target: "#general" });
    assert.match(output, /Attachment ID:/);
    assert.equal(fs.existsSync(path.join(f.root, "no-home")), false);
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test("an index that cannot be written never fails the upload", async () => {
  const f = fixture();
  try {
    write(path.join(f.workspace, ".raft"), "a file where the directory should be");
    const filePath = write(path.join(f.workspace, "f.bin"), "abc");
    let output = "";
    await attachmentUploadCommand.handler(multipartCtx(f.env, 3, (text) => { output += text; }) as never, { path: filePath, target: "#general" });
    assert.match(output, new RegExp(`Attachment ID: ${ATTACHMENT_ID}`));
    assert.equal(fs.readFileSync(path.join(f.workspace, ".raft"), "utf8"), "a file where the directory should be");
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test("a corrupt index is read as its valid lines and rewritten", async () => {
  const f = fixture();
  try {
    const kept = entry("old/kept.bin", 1);
    write(f.indexPath, [
      "not json",
      JSON.stringify(kept),
      JSON.stringify({ ...entry("bad.bin", 2), sha256: "zz" }),
      JSON.stringify({ ...entry("../escape.bin", 3) }),
      JSON.stringify({ ...entry("future.bin", 4), v: 2 }),
      "{\"v\":1,\"path\":",
    ].join("\n"));
    const filePath = write(path.join(f.workspace, "new.bin"), "new");
    await attachmentUploadCommand.handler(multipartCtx(f.env, 3) as never, { path: filePath, target: "#general" });
    const lines = fs.readFileSync(f.indexPath, "utf8").trimEnd().split("\n");
    assert.equal(lines.length, 2);
    assert.deepEqual(JSON.parse(lines[0]!), kept);
    assert.equal(JSON.parse(lines[1]!).path, "new.bin");
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test("one entry per path (the newest), capped by dropping the oldest", () => {
  let entries: AgentUploadIndexEntry[] = [];
  for (let n = 0; n < 5; n += 1) entries = mergeUploadIndex(entries, entry(`f${n}`, n), 3);
  assert.deepEqual(entries.map((e) => e.path), ["f2", "f3", "f4"]);
  entries = mergeUploadIndex(entries, entry("f3", 9), 3);
  assert.deepEqual(entries.map((e) => [e.path, e.attachmentId]), [["f2", "att-2"], ["f4", "att-4"], ["f3", "att-9"]]);
});

async function recordFile(f: Fixture, name: string, content: string): Promise<boolean> {
  const filePath = write(path.join(f.workspace, name), content);
  const stat = fs.statSync(filePath, { bigint: true });
  return recordUploadInIndex(
    { filePath, size: content.length, mtimeNs: stat.mtimeNs, sha256: sha256(content), attachmentId: `att-${name}` },
    { env: f.env, agentId: AGENT_ID },
  );
}

test("a held lock is waited for; a lock left by a dead call is broken; one held too long skips the entry", async () => {
  const f = fixture();
  try {
    const lockPath = `${f.indexPath}.lock`;
    write(lockPath, "123 held\n");
    const waiting = recordFile(f, "a.bin", "a");
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(fs.existsSync(f.indexPath), false, "nothing is written while another call holds the lock");
    fs.rmSync(lockPath);
    assert.equal(await waiting, true);

    write(lockPath, "123 dead\n");
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(lockPath, old, old);
    assert.equal(await recordFile(f, "b.bin", "b"), true);

    write(lockPath, "123 held\n");
    assert.equal(await recordFile(f, "c.bin", "c"), false);
    assert.deepEqual(readUploadIndex(f.indexPath).map((e) => e.path), ["a.bin", "b.bin"]);
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test("concurrent raft processes each land their entry", async () => {
  const f = fixture();
  try {
    const script = path.join(f.root, "record.ts");
    const moduleUrl = new URL("./_uploadIndex.ts", import.meta.url).href;
    fs.writeFileSync(script, [
      `import { createHash } from "node:crypto";`,
      `import fs from "node:fs";`,
      `const { recordUploadInIndex } = await import(${JSON.stringify(moduleUrl)});`,
      `const [filePath, agentId, go] = process.argv.slice(2);`,
      // Every process starts writing at once: none of them is done before the last one has started.
      `fs.writeFileSync(filePath + ".ready", "");`,
      `while (!fs.existsSync(go)) await new Promise((resolve) => setTimeout(resolve, 2));`,
      `const bytes = fs.readFileSync(filePath);`,
      `const stat = fs.statSync(filePath, { bigint: true });`,
      `const ok = await recordUploadInIndex({ filePath, size: bytes.length, mtimeNs: stat.mtimeNs, sha256: createHash("sha256").update(bytes).digest("hex"), attachmentId: "att-" + process.pid }, { env: process.env, agentId });`,
      `process.exit(ok ? 0 : 3);`,
    ].join("\n"));
    const count = 8;
    const go = path.join(f.root, "go");
    const exits = (Array.from({ length: count }, (_, n) => {
      const filePath = write(path.join(f.workspace, `p${n}.bin`), `process ${n}`);
      const child = spawn(process.execPath, ["--import", "@oxc-node/core/register", script, filePath, AGENT_ID, go], {
        cwd: process.cwd(),
        env: { PATH: process.env.PATH, RAFT_HOME: f.home },
        stdio: ["ignore", "ignore", "inherit"],
      });
      return once(child, "exit").then(([code]) => code);
    }));
    const ready = () => Array.from({ length: count }, (_, n) => fs.existsSync(path.join(f.workspace, `p${n}.bin.ready`))).every(Boolean);
    while (!ready()) await new Promise((resolve) => setTimeout(resolve, 10));
    fs.writeFileSync(go, "");
    const codes = await Promise.all(exits);
    assert.deepEqual(codes, Array(count).fill(0));
    assert.deepEqual(readUploadIndex(f.indexPath).map((e) => e.path).sort(), Array.from({ length: count }, (_, n) => `p${n}.bin`).sort());
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
}, 60_000);

test("a file changed after it was read for the upload is not recorded", async () => {
  const f = fixture();
  try {
    const filePath = write(path.join(f.workspace, "moving.bin"), "first");
    const stat = fs.statSync(filePath, { bigint: true });
    fs.writeFileSync(filePath, "second, longer");
    const recorded = await recordUploadInIndex(
      { filePath, size: 5, mtimeNs: stat.mtimeNs, sha256: sha256("first"), attachmentId: "att" },
      { env: f.env, agentId: AGENT_ID },
    );
    assert.equal(recorded, false);
    assert.equal(fs.existsSync(f.indexPath), false);
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test("a direct PUT body that fails to read fails the request instead of hanging (the hashing tap passes the error on)", async () => {
  const f = fixture();
  try {
    const unreadable = path.join(f.workspace, "a-directory");
    fs.mkdirSync(unreadable);
    let hashed = false;
    const result = putFileToPresignedUrl(
      unreadable,
      5,
      "https://r2.example.test/presigned",
      {},
      (async (_input: string | URL | Request, init?: RequestInit) => {
        for await (const _chunk of init!.body as unknown as AsyncIterable<Buffer>) { /* drain */ }
        return new Response(null, { status: 200 });
      }) as typeof fetch,
      () => { hashed = true; },
    );
    await assert.rejects(result, (err: unknown) => err instanceof Error && /lost its response/.test(err.message));
    assert.equal(hashed, false);
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
}, 10_000);
