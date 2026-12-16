import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Transform, Writable, type Readable, type TransformCallback } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { Request } from "express";
import type multer from "multer";
import type { AttachmentUploadSource } from "./attachmentUploadWriterService";

/**
 * How many leading bytes of an upload are kept in memory for type sniffing
 * (normalizeUploadedMimeType reads magic numbers and an ISO-BMFF `ftyp` box,
 * all within the first few dozen bytes).
 */
export const ATTACHMENT_UPLOAD_HEAD_BYTES = 64 * 1024;

/** Spool dirs are `<tmp>/raft-attachment-uploads-<pid>-<random>`: one per process. */
const SPOOL_DIR_PREFIX = "raft-attachment-uploads-";
/** A dead process's spool dir is swept once it has not changed for this long. */
const STALE_SPOOL_DIR_MS = 60 * 60 * 1000;

/**
 * The most bytes this process lets uploads in flight hold in the spool at
 * once: SLOCK_ATTACHMENT_UPLOAD_SPOOL_MAX_BYTES, default 8 GiB. A production
 * task has 20 GiB of ephemeral disk with about 18 GiB free (#triage:#843),
 * shared with the image, the thumbnail decoder's temp files (up to 1 GiB
 * each) and logs: the spool takes under half of what is free. The cap is per
 * process and the disk per task; a task runs one server process
 * (packages/server/entrypoint.sh execs a single node, no cluster).
 */
export const DEFAULT_ATTACHMENT_UPLOAD_SPOOL_MAX_BYTES = 8 * 1024 * 1024 * 1024;

let spoolMaxBytesOverride: number | null = null;

/** This process's spool cap in bytes. */
export function attachmentUploadSpoolMaxBytes(): number {
  if (spoolMaxBytesOverride !== null) return spoolMaxBytesOverride;
  const raw = Number(process.env.SLOCK_ATTACHMENT_UPLOAD_SPOOL_MAX_BYTES?.trim());
  return Number.isSafeInteger(raw) && raw > 0 ? raw : DEFAULT_ATTACHMENT_UPLOAD_SPOOL_MAX_BYTES;
}

/** Test seam: a spool cap in bytes; null restores the environment's. */
export function setAttachmentUploadSpoolMaxBytesForTests(maxBytes: number | null): void {
  spoolMaxBytesOverride = maxBytes;
}

let reservedSpoolBytes = 0;

/** What the uploads in flight in this process have reserved, in bytes. */
export function attachmentUploadSpoolReservedBytes(): number {
  return reservedSpoolBytes;
}

/**
 * Reserve room in the spool for one upload request before any of its body is
 * read: `bytes` is the most it can leave on disk. Returns the release (safe to
 * call more than once), or null when the spool has no room for it: the
 * request is refused then, never cut off midway, and the uploads already
 * running keep their room.
 */
export function tryReserveAttachmentUploadSpool(bytes: number): (() => void) | null {
  if (reservedSpoolBytes + bytes > attachmentUploadSpoolMaxBytes()) return null;
  reservedSpoolBytes += bytes;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    reservedSpoolBytes -= bytes;
  };
}

/**
 * A multipart attachment as the spool storage engine leaves it: on local
 * disk, never whole in memory (there is no `buffer`). Size and sha256 were
 * counted as it streamed in; `head` holds its first bytes (at most
 * ATTACHMENT_UPLOAD_HEAD_BYTES).
 */
export type SpooledUploadFile = Omit<Express.Multer.File, "buffer" | "stream"> & Readonly<{
  path: string;
  size: number;
  contentHash: string;
  head: Buffer;
}>;

/**
 * The spool could not take the upload (out of disk, the temp dir unusable, a
 * write failed): the server's failure, answered as one, never as the
 * client's. Only the spool's own file operations raise it; a read error of
 * the request (the client went away) stays an ordinary error.
 */
export class AttachmentUploadSpoolError extends Error {
  constructor(cause: unknown) {
    super("Could not spool the upload", { cause });
    this.name = "AttachmentUploadSpoolError";
  }
}

const SPOOL_FILES = Symbol("attachmentUploadSpoolFiles");
type SpoolingRequest = Request & { [SPOOL_FILES]?: Set<string> };

let spoolDir: { tmpRoot: string; dir: Promise<string> } | null = null;

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Remove the spool dirs of processes that are gone (a crash leaves its temp
 * files behind) once they have been still for an hour. A live process's dir,
 * or a recent one, is left alone. A dir with this process's own pid but not
 * `keepDir` is an earlier process's that had the same pid (a container's
 * server is often pid 1 on every start).
 */
export async function sweepStaleAttachmentUploadSpoolDirs(
  tmpRoot = os.tmpdir(),
  now = Date.now(),
  keepDir: string | null = null,
): Promise<void> {
  const entries = await fs.promises.readdir(tmpRoot, { withFileTypes: true }).catch(() => []);
  // One at a time: a shared temp dir may hold many entries.
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith(SPOOL_DIR_PREFIX)) continue;
    const pid = Number(entry.name.slice(SPOOL_DIR_PREFIX.length).split("-")[0]);
    const dir = path.join(tmpRoot, entry.name);
    if (dir === keepDir || !Number.isSafeInteger(pid) || pid <= 0) continue;
    if (pid !== process.pid && isProcessAlive(pid)) continue;
    const stat = await fs.promises.lstat(dir).catch(() => null);
    if (!stat || stat.uid !== process.getuid?.() || now - stat.mtimeMs < STALE_SPOOL_DIR_MS) continue;
    await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * This process's spool dir, made on first use with mkdtemp: a new name only
 * this process's user can enter (0700), never a shared dir someone else may
 * have made first. Follows os.tmpdir() (TMPDIR), read on each call.
 */
export function attachmentUploadSpoolDir(): Promise<string> {
  const tmpRoot = os.tmpdir();
  if (spoolDir?.tmpRoot !== tmpRoot) {
    const dir = fs.promises.mkdtemp(path.join(tmpRoot, `${SPOOL_DIR_PREFIX}${process.pid}-`));
    spoolDir = { tmpRoot, dir };
    dir.then(
      (made) => { void sweepStaleAttachmentUploadSpoolDirs(tmpRoot, Date.now(), made).catch(() => undefined); },
      // A failed mkdtemp is tried again on the next upload.
      () => forgetSpoolDir(dir),
    );
  }
  return spoolDir.dir;
}

function forgetSpoolDir(dir: Promise<string>): void {
  if (spoolDir?.dir === dir) spoolDir = null;
}

/**
 * A new spool file, open for writing. If the spool dir was removed under
 * this process (a temp cleaner, an operator), a fresh one is made once.
 */
async function openSpoolFile(req: Request): Promise<{ filePath: string; handle: fs.promises.FileHandle }> {
  for (let attempt = 1; ; attempt++) {
    const dir = attachmentUploadSpoolDir();
    const filePath = path.join(await dir, randomUUID());
    try {
      const handle = await fs.promises.open(filePath, "wx", 0o600);
      trackSpoolFile(req, filePath);
      return { filePath, handle };
    } catch (error) {
      if (attempt > 1 || (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      forgetSpoolDir(dir);
    }
  }
}

/**
 * The spool file's sink. Each write and the close is the spool's own file
 * operation, so its failure becomes an AttachmentUploadSpoolError right
 * here; that same error object is what multer hands on, whichever of the
 * engine and the destroyed request stream reports first.
 */
function spoolFileWriter(handle: fs.promises.FileHandle): Writable {
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await handle.close();
  };
  return new Writable({
    write(chunk: Buffer, _encoding, callback) {
      void (async () => {
        let offset = 0;
        while (offset < chunk.length) {
          const { bytesWritten } = await handle.write(chunk, offset, chunk.length - offset);
          offset += bytesWritten;
        }
      })().then(() => callback(), (error: unknown) => callback(new AttachmentUploadSpoolError(error)));
    },
    final(callback) {
      close().then(() => callback(), (error: unknown) => callback(new AttachmentUploadSpoolError(error)));
    },
    destroy(error, callback) {
      close().then(() => callback(error), () => callback(error));
    },
  });
}

/** Whether a multipart parse failed on the server's side (the spool), not the client's. */
export function isAttachmentUploadSpoolFailure(error: unknown): error is AttachmentUploadSpoolError {
  return error instanceof AttachmentUploadSpoolError;
}

function trackSpoolFile(req: Request, filePath: string): void {
  const spooling = req as SpoolingRequest;
  (spooling[SPOOL_FILES] ??= new Set()).add(filePath);
}

async function removeSpoolFile(req: Request, filePath: string): Promise<void> {
  (req as SpoolingRequest)[SPOOL_FILES]?.delete(filePath);
  await fs.promises.rm(filePath, { force: true });
}

/**
 * Remove every file this request spooled. Called once the response is done
 * (or its connection is gone), whatever the route answered. A storage write
 * still in flight is unaffected: it reads through a file it already opened.
 */
export async function removeSpooledUploads(req: Request): Promise<void> {
  const files = (req as SpoolingRequest)[SPOOL_FILES];
  if (!files || files.size === 0) return;
  const paths = [...files];
  files.clear();
  // At most the route's file count (10), and no database work.
  for (const filePath of paths) {
    await fs.promises.rm(filePath, { force: true }).catch((error: unknown) => {
      console.error("[attachments] could not remove a spooled upload", { error });
    });
  }
}

/** Counts, hashes and keeps the head of the bytes passing through. */
class UploadDigest extends Transform {
  readonly hash = createHash("sha256");
  size = 0;
  private readonly headChunks: Buffer[] = [];
  private headLength = 0;

  override _transform(chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback): void {
    this.hash.update(chunk);
    this.size += chunk.length;
    if (this.headLength < ATTACHMENT_UPLOAD_HEAD_BYTES) {
      const part = chunk.subarray(0, ATTACHMENT_UPLOAD_HEAD_BYTES - this.headLength);
      // A copy: the chunk's own memory may be a slice of a larger pooled buffer.
      this.headChunks.push(Buffer.from(part));
      this.headLength += part.length;
    }
    callback(null, chunk);
  }

  head(): Buffer {
    return Buffer.concat(this.headChunks, this.headLength);
  }
}

/**
 * A multer storage engine that writes each file part to a private temp file
 * as it arrives, counting its size and sha256 on the way. The request's other
 * fields (channelId, mimeType) may follow the file in the body, so the bytes
 * cannot go to object storage until the route has read them and checked
 * access; until then they wait on disk, not in memory.
 *
 * Over the size limit, busboy truncates the part and multer reports
 * LIMIT_FILE_SIZE, then removes the file through `_removeFile`; on a client
 * abort or a write error the partial file is removed here. A failure of the
 * spool itself (disk, temp dir) is an AttachmentUploadSpoolError.
 */
export function createAttachmentSpoolStorage(): multer.StorageEngine {
  return {
    _handleFile(req, file, callback) {
      void (async () => {
        let filePath: string | null = null;
        let info: Partial<SpooledUploadFile>;
        try {
          let opened: Awaited<ReturnType<typeof openSpoolFile>>;
          try {
            opened = await openSpoolFile(req);
          } catch (error) {
            throw new AttachmentUploadSpoolError(error);
          }
          filePath = opened.filePath;
          const digest = new UploadDigest();
          await pipeline(file.stream, digest, spoolFileWriter(opened.handle));
          info = { path: filePath, size: digest.size, contentHash: digest.hash.digest("hex"), head: digest.head() };
        } catch (error) {
          if (filePath) await removeSpoolFile(req, filePath).catch(() => undefined);
          // The spool's own failure (AttachmentUploadSpoolError) passes as
          // it is; so does the client's (an aborted or malformed body).
          callback(error instanceof Error ? error : new Error("Upload failed"));
          return;
        }
        callback(null, info);
      })();
    },
    _removeFile(req, file, callback) {
      if (!file.path) {
        callback(null);
        return;
      }
      removeSpoolFile(req, file.path).then(() => callback(null), (error: Error) => callback(error));
    },
  };
}

/** The multer file the spool engine wrote, or a refusal to treat anything else as one. */
export function asSpooledUploadFile(file: Express.Multer.File): SpooledUploadFile {
  const spooled = file as Partial<SpooledUploadFile>;
  if (typeof spooled.path !== "string" || typeof spooled.contentHash !== "string" || !Buffer.isBuffer(spooled.head)) {
    throw new Error("Upload was not spooled to disk");
  }
  return file as unknown as SpooledUploadFile;
}

/**
 * A spooled file as the attachment writer reads it: streamed to storage, read
 * whole only for a bounded preview. Each stream is opened before it is handed
 * over, so the file being removed meanwhile (the client went away and the
 * response closed) rejects here, and a removal after that leaves the open
 * file readable.
 */
export function spooledUploadSource(
  file: SpooledUploadFile,
  filename: string,
  mimeType: string,
): AttachmentUploadSource {
  return {
    filename,
    mimeType,
    sizeBytes: file.size,
    contentHash: file.contentHash,
    openStream: async (): Promise<Readable> => {
      const handle = await fs.promises.open(file.path, "r");
      return handle.createReadStream({ autoClose: true });
    },
    readBytes: () => fs.promises.readFile(file.path),
  };
}
