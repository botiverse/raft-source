import { test } from "vitest";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import type { Request } from "express";
import {
  AttachmentUploadSpoolError,
  attachmentUploadSpoolReservedBytes,
  createAttachmentSpoolStorage,
  isAttachmentUploadSpoolFailure,
  removeSpooledUploads,
  setAttachmentUploadSpoolMaxBytesForTests,
  tryReserveAttachmentUploadSpool,
  sweepStaleAttachmentUploadSpoolDirs,
  spooledUploadSource,
  type SpooledUploadFile,
} from "./attachmentUploadSpool";

function spooled(filePath: string, bytes: Buffer): SpooledUploadFile {
  return {
    fieldname: "file",
    originalname: "a.bin",
    encoding: "7bit",
    mimetype: "application/octet-stream",
    destination: path.dirname(filePath),
    filename: path.basename(filePath),
    path: filePath,
    size: bytes.length,
    contentHash: createHash("sha256").update(bytes).digest("hex"),
    head: bytes.subarray(0, 16),
  };
}

async function readAll(stream: NodeJS.ReadableStream): Promise<string> {
  let text = "";
  for await (const chunk of stream) text += (chunk as Buffer).toString();
  return text;
}

test("a spooled file removed before its stream is opened rejects the open; one removed after stays readable", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spool-source-"));
  try {
    const filePath = path.join(dir, "upload");
    fs.writeFileSync(filePath, "spooled bytes");
    const source = spooledUploadSource(spooled(filePath, Buffer.from("spooled bytes")), "a.bin", "application/octet-stream");

    // Opened first, then removed (the response closed while the PUT runs): the open file still reads.
    const stream = await source.openStream();
    fs.rmSync(filePath);
    assert.equal(await readAll(stream), "spooled bytes");

    // Removed first: the open rejects, before any stream exists to error with no listener.
    await assert.rejects(source.openStream(), { code: "ENOENT" });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the spool sweep removes a gone process's stale dir and keeps a live or recent one, and this process's own", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "spool-sweep-"));
  try {
    // A pid no process has: past the kernel's pid_max (at most 2^22).
    const gonePid = 2 ** 22 + 7;
    const gone = path.join(tmpRoot, `raft-attachment-uploads-${gonePid}-abc`);
    const goneRecent = path.join(tmpRoot, `raft-attachment-uploads-${gonePid}-def`);
    const live = path.join(tmpRoot, `raft-attachment-uploads-${process.ppid}-ghi`);
    // This process's pid twice: its own dir, and an earlier process's that had the same pid.
    const own = path.join(tmpRoot, `raft-attachment-uploads-${process.pid}-own`);
    const samePidBefore = path.join(tmpRoot, `raft-attachment-uploads-${process.pid}-old`);
    const unrelated = path.join(tmpRoot, "something-else");
    for (const dir of [gone, goneRecent, live, own, samePidBefore, unrelated]) {
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir, "file"), "x");
    }
    const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
    for (const dir of [gone, live, own, samePidBefore, unrelated]) fs.utimesSync(dir, old, old);

    await sweepStaleAttachmentUploadSpoolDirs(tmpRoot, Date.now(), own);

    assert.equal(fs.existsSync(gone), false);
    assert.equal(fs.existsSync(goneRecent), true, "a dir changed within the hour is kept");
    assert.equal(fs.existsSync(live), true, "a live process's dir is kept");
    assert.equal(fs.existsSync(own), true, "this process's own dir is kept");
    assert.equal(fs.existsSync(samePidBefore), false, "an earlier process with the same pid left it");
    assert.equal(fs.existsSync(unrelated), true);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

/** Run the engine on one file part fed from `feed`, as multer would. */
function handleFile(req: Request, feed: (stream: PassThrough) => void): Promise<{ error: unknown; info: Partial<SpooledUploadFile> | undefined }> {
  const stream = new PassThrough();
  const file = { fieldname: "file", originalname: "a.bin", encoding: "7bit", mimetype: "application/octet-stream", stream } as unknown as Express.Multer.File;
  return new Promise((resolve) => {
    createAttachmentSpoolStorage()._handleFile(req, file, (error, info) => resolve({ error, info: info as Partial<SpooledUploadFile> | undefined }));
    feed(stream);
  });
}

test("the request's read failing (the client went away) is the client's error, not the spool's; a write failure is the spool's", async () => {
  const previousTmp = process.env.TMPDIR;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "spool-engine-"));
  process.env.TMPDIR = tmpDir;
  try {
    const req = {} as Request;
    const reset = Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET", syscall: "read" });
    const failed = await handleFile(req, (stream) => {
      stream.write(Buffer.alloc(1024, 1));
      setTimeout(() => stream.destroy(reset), 20);
    });
    assert.equal(failed.error, reset);
    assert.equal(isAttachmentUploadSpoolFailure(failed.error), false);

    const done = await handleFile(req, (stream) => stream.end(Buffer.from("spooled bytes")));
    assert.equal(done.error, null);
    assert.equal(done.info?.size, 13);
    await removeSpooledUploads(req);
    assert.equal(fs.existsSync(done.info!.path!), false);

    // The spool file's own write failing (out of disk) is the spool's failure.
    const enospc = Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC", syscall: "write" });
    const handlePrototype = Object.getPrototypeOf(await fs.promises.open(path.join(tmpDir, "probe"), "w").then(async (handle) => {
      await handle.close();
      return handle;
    })) as { write: (...args: unknown[]) => Promise<unknown> };
    const realWrite = handlePrototype.write;
    handlePrototype.write = () => Promise.reject(enospc);
    try {
      const full = await handleFile(req, (stream) => stream.end(Buffer.from("no room")));
      assert.ok(isAttachmentUploadSpoolFailure(full.error), String(full.error));
      assert.equal((full.error as AttachmentUploadSpoolError).cause, enospc);
    } finally {
      handlePrototype.write = realWrite;
    }
  } finally {
    if (previousTmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previousTmp;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("the spool reserves each upload's most up front and refuses one that does not fit until room is released", () => {
  setAttachmentUploadSpoolMaxBytesForTests(100);
  try {
    const first = tryReserveAttachmentUploadSpool(60);
    assert.ok(first);
    assert.equal(tryReserveAttachmentUploadSpool(41), null, "past the cap");
    const second = tryReserveAttachmentUploadSpool(40);
    assert.ok(second, "exactly at the cap fits");
    assert.equal(attachmentUploadSpoolReservedBytes(), 100);
    first();
    first();
    assert.equal(attachmentUploadSpoolReservedBytes(), 40, "a release counts once");
    second();
    assert.equal(attachmentUploadSpoolReservedBytes(), 0);
  } finally {
    setAttachmentUploadSpoolMaxBytesForTests(null);
  }
});
