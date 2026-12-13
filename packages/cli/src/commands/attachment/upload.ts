// `raft attachment upload --path <filepath> [--target <target>]`
// → GET  /internal/agent-api/attachment-upload-capabilities
// → POST /internal/agent-api/resolve-channel  (target → channelId, when --target given)
// → POST /internal/agent-api/upload           (small files: multipart)
// → POST /internal/agent-api/attachment-upload-sessions + direct PUT + complete
//                                             (large files: streamed to object storage;
//                                             also how a file over the plan limit is
//                                             declared, so the server says why)
//
// Returns the attachment id; pass it to `raft message send --attachment-id`
// (`raft task reply <ref> --attachment-id` for a task ref).
//
// A file inside the agent workspace is then recorded in the local upload index
// (`.raft/attachments-sent.jsonl`, _uploadIndex.ts): a best-effort hint for a
// later migration step, which never changes the upload's result or output.
//
// An HTML or Markdown file is held once before any request, with the artifact
// push to make instead (#347: the shared op words it, the
// agent ledger keeps it, _artifactHold.ts); the same upload again within 10
// minutes goes through.
//
// Note: v0 server's /upload endpoint still requires a channelId in the multipart
// body. The CLI surface no longer requires --channel (per locked v0 spec), but
// callers that omit it will hit MISSING_CHANNEL until the server accepts
// channel-less uploads. Tracked separately.

import { createHash, randomUUID } from "node:crypto";
import { closeSync, createReadStream, existsSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { basename } from "node:path";
import { pipeline, Transform } from "node:stream";
import { finished } from "node:stream/promises";

import type { Command } from "commander";
import { ATTACHMENT_UPLOAD_MAX_SIZE_BYTES, setClockTimeout } from "@botiverse/raft-shared/src/agentCliSurface";

import { defineCommand, registerCliCommand } from "../../core/command";
import type { CommandContext, CommandRuntimeOptions } from "../../core/context";
import { CliError, cliError, heldOnceCliError, listedCliErrorCode, type CliErrorCode } from "../../core/errors";
import { attachmentArtifactHold } from "./_artifactHold";
import { askHeldUpload } from "./_uploadContinuation";
import { writeText, adoptCliReplyText } from "../../core/renderer";
import { formatAttachmentUploaded } from "./_format";
import { recordUploadInIndex } from "./_uploadIndex";
import { createAgentApiSurfaceClient } from "../../agentApiPath";
import { apiFailureError } from "../_apiFailure";
import { proxyAwareFetch } from "../../proxy";
import { PEER_KIND_OPTION, resolveTargetAlias, type TargetAliasOpts } from "../_target";
import { oneLineValue } from "../../core/outsideText";

// Compatibility fallback for servers that predate the capability endpoint.
// Current servers always project the active plan limit at command startup.
export const MAX_ATTACHMENT_UPLOAD_BYTES = 50 * 1024 * 1024;
const FILENAME_MIME_MAP: Record<string, string> = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".pdf": "application/pdf",
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".json": "application/json",
  ".csv": "text/csv",
};
const MIME_TYPE_RE = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/i;

interface UploadOpts extends TargetAliasOpts {
  path: string;
  mimeType?: string;
}

export class AttachmentUploadArgError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly objectMayExist = false,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "AttachmentUploadArgError";
  }
}

function inferMimeTypeFromFilename(filename: string): string | null {
  const index = filename.lastIndexOf(".");
  const ext = index >= 0 ? filename.slice(index).toLowerCase() : "";
  return FILENAME_MIME_MAP[ext] || null;
}

function inferMimeTypeFromBuffer(buffer: Buffer): string | null {
  if (
    buffer.length >= 8 &&
    buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]))
  ) {
    return "image/png";
  }
  if (buffer.length >= 3 && buffer.subarray(0, 3).equals(Buffer.from([0xFF, 0xD8, 0xFF]))) {
    return "image/jpeg";
  }
  if (buffer.length >= 6) {
    const header = buffer.subarray(0, 6).toString("ascii");
    if (header === "GIF87a" || header === "GIF89a") return "image/gif";
  }
  if (
    buffer.length >= 12 &&
    buffer.subarray(0, 4).toString("ascii") === "RIFF" &&
    buffer.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "image/webp";
  }
  return null;
}

export function normalizeExplicitMimeType(mimeType: string | null | undefined): string | null {
  const normalized = mimeType?.trim().toLowerCase();
  if (!normalized) return null;
  if (!MIME_TYPE_RE.test(normalized)) {
    throw new AttachmentUploadArgError(
      "INVALID_ARG",
      // On `cont` the value comes back from the continuation's record.
      `--mime-type must look like type/subtype, got: ${oneLineValue(mimeType ?? "")}`,
    );
  }
  return normalized;
}

export function inferUploadMimeType(
  filename: string,
  buffer: Buffer,
  explicitMimeType?: string | null,
): string {
  const explicit = normalizeExplicitMimeType(explicitMimeType);
  return explicit
    || inferMimeTypeFromBuffer(buffer)
    || inferMimeTypeFromFilename(filename)
    || "application/octet-stream";
}

function uploadSizeLimitMessage(size: number, maxBytes: number): string {
  return `--path is ${formatBytes(size)}; max upload size is ${formatBytes(maxBytes)}`;
}

/**
 * Declare a file over the plan's limit to an upload session: the session if
 * the server takes it, else the local refusal, with the server's next action
 * when it refused the file for size (413). A proxy or transport failure says
 * nothing about the file, so the local refusal stands then too.
 */
async function declareOverLimitFile<T extends { ok: boolean; status: number; suggestedNextAction?: string | null }>(
  createUploadSession: () => Promise<T>,
  size: number,
  maxBytes: number,
): Promise<T> {
  let declared: T;
  try {
    declared = await createUploadSession();
  } catch (err) {
    if (err instanceof CliError) throw cliError("INVALID_ARG", uploadSizeLimitMessage(size, maxBytes), { cause: err });
    throw err;
  }
  if (declared.ok) return declared;
  // refusal-ok: a 413 is the honest "this file is over the limit"; the Server's step is kept.
  throw cliError("INVALID_ARG", uploadSizeLimitMessage(size, maxBytes), {
    suggestedNextAction: declared.status === 413 ? declared.suggestedNextAction ?? undefined : undefined,
  });
}

export function validateUploadFileSize(size: number, maxBytes = MAX_ATTACHMENT_UPLOAD_BYTES): void {
  if (size > maxBytes) {
    throw new AttachmentUploadArgError("INVALID_ARG", uploadSizeLimitMessage(size, maxBytes));
  }
  if (size === 0) {
    throw new AttachmentUploadArgError(
      "INVALID_ARG",
      "--path is empty; refusing to upload a 0-byte attachment",
    );
  }
}

export function readFilePrefix(filePath: string, maxBytes = 16): Buffer {
  const fd = openSync(filePath, "r");
  try {
    const buffer = Buffer.alloc(maxBytes);
    const bytesRead = readSync(fd, buffer, 0, buffer.length, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    closeSync(fd);
  }
}

export async function putFileToPresignedUrl(
  filePath: string,
  sizeBytes: number,
  url: string,
  signedHeaders: Readonly<Record<string, string>>,
  // The presigned URL is object storage, not the Raft server: it must honor
  // HTTPS_PROXY / NO_PROXY like the server requests do.
  fetchImpl: typeof fetch = (input, init) => proxyAwareFetch(input as string | URL, init),
  // Called with the sha256 of an attempt's body when the request read all of
  // it (exactly `sizeBytes`), so the upload index needs no second read.
  onBodyRead?: (sha256: string) => void,
): Promise<"uploaded" | "already_exists"> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const source = createReadStream(filePath);
    const hash = createHash("sha256");
    let bytesRead = 0;
    const body = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        hash.update(chunk);
        bytesRead += chunk.length;
        callback(null, chunk);
      },
      flush(callback) {
        if (bytesRead === sizeBytes) onBodyRead?.(hash.digest("hex"));
        callback();
      },
    });
    // pipeline (not pipe): a read error destroys the body too, so the request fails as it did when the body was the file stream.
    pipeline(source, body, () => undefined);
    try {
      let response: Response;
      try {
        response = await fetchImpl(url, {
          method: "PUT",
          headers: { ...signedHeaders, "Content-Length": String(sizeBytes) },
          body: body as unknown as BodyInit,
          redirect: "error",
          duplex: "half",
        } as RequestInit & { duplex: "half" });
      } catch (err) {
        if (attempt === 0) continue;
        throw new AttachmentUploadArgError(
          "UPLOAD_OBJECT_PUT_FAILED",
          "Direct object upload lost its response; the server will verify whether the write succeeded",
          true,
          { cause: err },
        );
      }
      if (response.ok) return "uploaded";
      if (response.status === 412) return "already_exists";

      const objectMayExist = response.status === 408
        || response.status === 429
        || response.status >= 500;
      if (objectMayExist && attempt === 0) continue;
      throw new AttachmentUploadArgError(
        "UPLOAD_OBJECT_PUT_FAILED",
        `Direct object upload failed with HTTP ${response.status}`,
        objectMayExist,
      );
    } finally {
      source.destroy();
      body.destroy();
      await finished(source).catch(() => undefined);
      await finished(body).catch(() => undefined);
    }
  }
  throw new AttachmentUploadArgError(
    "UPLOAD_OBJECT_PUT_FAILED",
    "Direct object upload ended without a terminal response",
    true,
  );
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setClockTimeout(resolve, ms));
}

type UploadFailureResponse = Readonly<{
  status: number;
  error?: string | null;
  errorCode?: string | null;
  suggestedNextAction?: string | null;
  proxy?: Parameters<typeof apiFailureError>[0]["proxy"];
}>;

function throwUploadFailure(response: UploadFailureResponse, fallbackCode?: CliErrorCode): never {
  throw apiFailureError(response, fallbackCode);
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0B";
  const units = ["B", "KB", "MB", "GB"] as const;
  let value = bytes;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  return `${unitIndex === 0 ? value.toFixed(0) : value.toFixed(1)}${units[unitIndex]}`;
}

export const attachmentUploadCommand = defineCommand(
  {
    name: "upload",
    description: "Upload a local file as an attachment (server plan limit applies)",
    options: [
      { flags: "--path <filepath>", description: "Absolute path to the local file to upload" },
      {
        flags: "--target <target>",
        description: "Target where the attachment will be used: '#channel', 'dm:@peer', or thread variants. Required by the v0 server until channel-less uploads land.",
      },
      { flags: "--channel <target>", description: "Legacy alias for --target (accepted during transition)" },
      PEER_KIND_OPTION,
      { flags: "--mime-type <type>", description: "Explicit MIME type override, e.g. image/png" },
    ],
  },
  async (ctx, opts: UploadOpts) => {
      if (typeof opts.path !== "string" || opts.path.length === 0) {
        throw cliError("INVALID_ARG", "--path is required");
      }
      if (!existsSync(opts.path)) {
        throw cliError("INVALID_ARG", `--path does not exist: ${opts.path}`);
      }
      const stat = statSync(opts.path);
      if (!stat.isFile()) {
        throw cliError("INVALID_ARG", `--path is not a regular file: ${opts.path}`);
      }
      if (stat.size === 0) throw cliError("INVALID_ARG", "--path is empty; refusing to upload a 0-byte attachment");

      const target = resolveTargetAlias(opts);
      if (!target) {
        throw cliError(
          undefined,
          "v0 server requires a target to attach the upload to. Pass --target '#name', 'dm:@peer', or a thread target.",
        );
      }

      const filename = basename(opts.path);
      let explicitMimeType: string | null;
      try {
        explicitMimeType = normalizeExplicitMimeType(opts.mimeType);
      } catch (err) {
        if (err instanceof AttachmentUploadArgError) throw cliError(listedCliErrorCode(err.code), err.message, { cause: err });
        throw err;
      }
      const uploadMimeType = inferUploadMimeType(filename, readFilePrefix(opts.path), explicitMimeType);

      const agentContext = ctx.loadAgentContext();
      // An HTML or Markdown file is held once, the last check before any request (#347); in the continuation pilot it asks instead (_uploadContinuation.ts).
      let heldKey: string | undefined;
      const hold = await attachmentArtifactHold(ctx, agentContext.agentId, opts.path, target, (key) => { heldKey = key; });
      if (hold.held) {
        if (await askHeldUpload(ctx, agentContext, hold.held, heldKey, { path: opts.path, target, ...(opts.mimeType === undefined ? {} : { mimeType: opts.mimeType }) })) return;
        throw heldOnceCliError(hold.held.error);
      }
      const attachment = await sendAttachmentUpload(ctx, agentContext, { path: opts.path, target, filename, size: stat.size, uploadMimeType, explicitMimeType });
      writeText(ctx.io, formatAttachmentUploaded(attachment, target));
      await hold.release();
  },
);

/** What one upload sends: the file as checked, and its MIME types. */
export interface AttachmentUploadInput {
  path: string;
  target: string;
  filename: string;
  size: number;
  uploadMimeType: string;
  explicitMimeType: string | null;
  /** The upload session's request id (a UUID); default: a new one. */
  clientRequestId?: string;
}

/**
 * Upload the file and return the attachment the Server made: by an upload
 * session when the Server takes large files directly (or to declare one over
 * the plan's limit), else as multipart. Throws the command's usual failures.
 */
export async function sendAttachmentUpload(
  ctx: CommandContext,
  agentContext: ReturnType<CommandContext["loadAgentContext"]>,
  input: AttachmentUploadInput,
): Promise<Parameters<typeof formatAttachmentUploaded>[0]> {
  // Taken before any byte is read: the index entry is written only if the file still matches it afterwards.
  let before: { size: bigint; mtimeNs: bigint } | null = null;
  try {
    before = statSync(input.path, { bigint: true });
  } catch {
    before = null;
  }
  const sent: UploadedBytes = {};
  const attachment = await uploadAttachmentBytes(ctx, agentContext, input, sent);
  if (before && before.size === BigInt(input.size) && attachment.id) {
    const sha256 = sent.sha256 ?? (sent.direct ? await sha256OfFile(input.path).catch(() => null) : null);
    if (sha256) {
      await recordUploadInIndex(
        { filePath: input.path, size: input.size, mtimeNs: before.mtimeNs, sha256, attachmentId: attachment.id },
        { env: ctx.env ?? process.env, agentId: agentContext.agentId },
      );
    }
  }
  return attachment;
}

/** What the upload learnt about the bytes it sent. */
interface UploadedBytes {
  /** sha256 of exactly the bytes sent, when they were all read in one go. */
  sha256?: string;
  /** Sent by a direct PUT: without `sha256` (a 412, a retried or unread body), the file is hashed once more. */
  direct?: boolean;
}

/** sha256 of the file, streamed: for a direct upload whose body the request did not read to the end. */
async function sha256OfFile(filePath: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(filePath)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

async function uploadAttachmentBytes(
  ctx: CommandContext,
  agentContext: ReturnType<CommandContext["loadAgentContext"]>,
  input: AttachmentUploadInput,
  sent: UploadedBytes,
): Promise<Parameters<typeof formatAttachmentUploaded>[0]> {
      const { target, filename, uploadMimeType, explicitMimeType } = input;
      const stat = { size: input.size };
      const opts = { path: input.path };
      const client = ctx.createApiClient(agentContext);
      const agentApi = createAgentApiSurfaceClient(client);

      const capabilityResponse = await agentApi.attachments.uploadCapabilities();
      // refusal-ok: a 404 here is a Server older than the capability route (whatever code its catch-all carries): upload without sessions.
      const capability = capabilityResponse.ok
        ? capabilityResponse.data!
        : capabilityResponse.status === 404
          ? {
              directUploadEnabled: false,
              directUploadThresholdBytes: null,
              maxBytes: MAX_ATTACHMENT_UPLOAD_BYTES,
              sessionExpiresInSeconds: null,
            }
          : throwUploadFailure(capabilityResponse);
      // A file over the plan's limit that an upload session can still declare
      // is declared, so the server refuses it and can say why (on Free, a file
      // Pro would take comes with how to offer an upgrade card). Anything
      // larger, or a server without the capability endpoint, is refused here.
      const declareOverLimit = capabilityResponse.ok
        && stat.size > capability.maxBytes
        && stat.size <= ATTACHMENT_UPLOAD_MAX_SIZE_BYTES;
      if (!declareOverLimit) {
        try {
          validateUploadFileSize(stat.size, capability.maxBytes);
        } catch (err) {
          if (err instanceof AttachmentUploadArgError) throw cliError(listedCliErrorCode(err.code), err.message, { cause: err });
          throw err;
        }
      }

      const resolved = await agentApi.channels.resolve({ target });
      if (!resolved.ok || !resolved.data?.channelId) {
        const code = resolved.status >= 500 ? "SERVER_5XX" : undefined;
        throw cliError(code, resolved.error ?? `Could not resolve target: ${target}`);
      }
      const channelId = resolved.data!.channelId!;

      const createUploadSession = () => agentApi.attachments.createUploadSession({
        channelId,
        filename,
        mimeType: uploadMimeType,
        sizeBytes: stat.size,
        // A resumed upload passes its step's own id, so a step run twice makes one upload session (the Server replays it).
        clientRequestId: input.clientRequestId ?? randomUUID(),
      });
      const directUploadApplies = capability.directUploadEnabled
        && capability.directUploadThresholdBytes !== null
        && stat.size >= capability.directUploadThresholdBytes;
      // The session a direct upload goes through. A declared over-limit file
      // has one only if the server takes it (the plan changed since the
      // capabilities read); otherwise it was refused as before.
      const created = declareOverLimit
        ? await declareOverLimitFile(createUploadSession, stat.size, capability.maxBytes)
        : directUploadApplies ? await createUploadSession() : null;

      if (created) {
        if (!created.ok) throwUploadFailure(created);

        const uploadId = created.data!.uploadId;
        sent.direct = true;
        try {
          await putFileToPresignedUrl(
            opts.path,
            stat.size,
            created.data!.upload.url,
            created.data!.upload.headers,
            undefined,
            (sha256) => { sent.sha256 = sha256; },
          );
        } catch (err) {
          if (err instanceof AttachmentUploadArgError && !err.objectMayExist) {
            await agentApi.attachments.cancelUploadSession({ uploadId }).catch(() => undefined);
            throw cliError(listedCliErrorCode(err.code), err.message, { cause: err });
          }
          // A transport failure can happen after object storage committed the
          // conditional PUT. Preserve the session and let server-side HEAD
          // verification decide whether the write exists.
        }

        for (let attempt = 0; attempt < 3; attempt += 1) {
          const completed = await agentApi.attachments.completeUploadSession({ uploadId });
          if (completed.ok) {
            return completed.data!.attachment;
          }
          const retryable = completed.errorCode === "UPLOAD_OBJECT_NOT_FOUND"
            || completed.errorCode === "UPLOAD_VERIFICATION_IN_PROGRESS";
          if (!retryable || attempt === 2) throwUploadFailure(completed);
          await wait(250 * (attempt + 1));
        }
        throw cliError(undefined, "Direct upload completion ended without a terminal response");
      }

      const buffer = readFileSync(opts.path);
      if (buffer.length === stat.size) sent.sha256 = createHash("sha256").update(buffer).digest("hex");
      const blob = new Blob([buffer], { type: uploadMimeType });
      const form = new FormData();
      form.append("file", blob, filename);
      form.append("channelId", channelId);
      if (explicitMimeType) {
        form.append("mimeType", explicitMimeType);
      }

      const res = await agentApi.attachments.upload(form);
      if (!res.ok) throwUploadFailure(res);
      return res.data!;
}


export function registerAttachmentUploadCommand(parent: Command, runtimeOptions: CommandRuntimeOptions = {}): void {
  registerCliCommand(parent, attachmentUploadCommand, runtimeOptions);
}
