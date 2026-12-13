// `raft attachment upload` of an HTML or Markdown file held once (#347), as
// a continuation (the continuation pilot: the Server's
// `continuations_pilot_v0` flag and a Claude runtime, the same gate as `raft
// message send`): instead of "only if it is finished …, run the same command
// again", the upload asks.
//
//   ask("anyway")   the hold's own sentences as the question, the artifact
//                   push to make instead as its preview: don't upload (a; the
//                   push is printed again) or upload it anyway (c). Nothing
//                   was sent before it.
//   step("upload")  "anyway": the file must still be the one asked about (its
//                   sha256 now; changed: `Not uploaded: <file> changed after
//                   the question.`), then the upload, as the command does it.
//                   An upload has no idempotency key: the step is journaled,
//                   so the same answer again reads the attachment it made
//                   instead of uploading again; an upload session (a large
//                   file) also takes the step's key as its request id, which
//                   the Server replays.
//
// The args keep the file's path and sha256, never its contents. In the pilot
// the agent ledger keeps no hold: the answer is the confirmation.

import { createHash } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { basename, resolve } from "node:path";

import type { RaftFailure } from "@botiverse/raft-shared";
import { attachmentUploadNothingToCheckText, changedAfterQuestionText, heldOnceContinuationAsk } from "@botiverse/raft-shared/src/agentText/continuations";
import { defineCommand, type JsonValue } from "@botiverse/raft-shared/src/continuations/index";

import type { CommandContext } from "../../core/context";
import { CliError, cliErrorFromJournal, journalCliError, type JournaledCliError } from "../../core/errors";
import { outside, outsideOneLine } from "../../core/outsideText";
import { adoptCliReplyText } from "../../core/renderer";
import { deleteArtifactPushHold } from "../../state/agentLedger";
import { defineCliContinuationCommand, runContinuable, type CliContinuationCommand, type ContinuationInvocation } from "../continuation/_runtime";
import { shellQuoteArg } from "../message/_card";
import { continuationsPilotOn, continuationsSupportedRuntime } from "../message/send";
import { hashAndHead } from "./_artifactHold";
import { formatAttachmentUploaded } from "./_format";
import { inferUploadMimeType, normalizeExplicitMimeType, readFilePrefix, sendAttachmentUpload } from "./upload";

type AgentContext = ReturnType<CommandContext["loadAgentContext"]>;

/** A held upload, as the continuation keeps it: the file's path and sha256, never its contents (JSON). */
export type AttachmentUploadArgs = {
  /** The file as given (what the lines name). */
  path: string;
  /** The file, absolute: where a resumed upload reads, wherever `cont` runs. */
  absPath: string;
  target: string;
  mimeType?: string;
  sha256: string;
  /** The hold's sentences (the question), and the push to make instead (printed after "don't upload"). */
  question: string;
  alternatives: string;
};

type ErrorJson = JournaledCliError;

type UploadStep =
  | { kind: "uploaded"; attachment: JsonValue }
  | { kind: "changed" }
  | { kind: "failed"; error: ErrorJson };

type UploadOutcome =
  | { status: "not_uploaded"; alternatives: string }
  | { status: "changed"; file: string }
  | { status: "failed"; error: ErrorJson }
  | { status: "done"; attachment: JsonValue; target: string };

function asJson(value: unknown): JsonValue {
  return JSON.parse(JSON.stringify(value ?? null)) as JsonValue;
}

/** The step's idempotency key as a UUID (the upload session's request id takes one): the same key, the same id. */
function uuidOf(key: string): string {
  const hex = createHash("sha256").update(key).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${((parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16)}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** The hold's commands to make instead: its next step without the last line (the one that says to run the same command again). */
function alternativesOf(nextAction: string): string {
  return nextAction.split("\n").slice(0, -1).join("\n");
}

/** `raft attachment upload` again, as given. */
function uploadRerun(args: Pick<AttachmentUploadArgs, "path" | "target" | "mimeType">): string {
  return `raft attachment upload --path ${shellQuoteArg(args.path)} --target ${shellQuoteArg(args.target)}${args.mimeType === undefined ? "" : ` --mime-type ${shellQuoteArg(args.mimeType)}`}`;
}

/**
 * A held upload, as a continuation, built for this invocation (its step
 * uploads through this invocation's agent and API client). In the table
 * `cont` resumes from (continuation/_commands.ts).
 */
export function attachmentUploadContinuation(ctx: CommandContext, _invocation: ContinuationInvocation): CliContinuationCommand<AttachmentUploadArgs, UploadOutcome> {
  const upload = async (args: AttachmentUploadArgs, idempotencyKey: string): Promise<UploadStep> => {
    // The file asked about, or nothing is sent.
    if (!existsSync(args.absPath) || !statSync(args.absPath).isFile() || hashAndHead(args.absPath).sha256 !== args.sha256) return { kind: "changed" };
    try {
      const filename = basename(args.absPath);
      const explicitMimeType = normalizeExplicitMimeType(args.mimeType);
      const uploadMimeType = inferUploadMimeType(filename, readFilePrefix(args.absPath), explicitMimeType);
      const agentContext = ctx.loadAgentContext();
      const attachment = await sendAttachmentUpload(ctx, agentContext, {
        path: args.absPath, target: args.target, filename, size: statSync(args.absPath).size, uploadMimeType, explicitMimeType,
        clientRequestId: uuidOf(idempotencyKey),
      });
      return { kind: "uploaded", attachment: asJson(attachment) };
    } catch (error) {
      if (!(error instanceof CliError)) throw error;
      // Through the journal with the places of its outside values (journalCliError).
      return { kind: "failed", error: journalCliError(error) };
    }
  };
  const definition = defineCommand<AttachmentUploadArgs, UploadOutcome>("attachment upload", async (cctx, args) => {
    const answer = await cctx.ask("anyway", heldOnceContinuationAsk(args.question, "upload", args.alternatives));
    if (answer.choice !== "c") return { status: "not_uploaded", alternatives: args.alternatives };
    const result = await cctx.step("upload", ({ idempotencyKey }) => upload(args, idempotencyKey));
    if (result.kind === "changed") return { status: "changed", file: args.path };
    if (result.kind === "failed") return { status: "failed", error: result.error };
    return { status: "done", attachment: result.attachment, target: args.target };
  });
  return defineCliContinuationCommand<AttachmentUploadArgs, UploadOutcome>({
    definition,
    rerun: (args) => uploadRerun(args),
    // An upload posts nothing, so no read shows whether it went through: the line says so, and that a second upload is harmless.
    check: () => attachmentUploadNothingToCheckText(),
    renderResult: (outcome) => {
      switch (outcome.status) {
        case "not_uploaded":
          return adoptCliReplyText(`Not uploaded: nothing was sent. Instead:\n${outcome.alternatives}\n`);
        case "changed":
          // The path comes back from the continuation's record.
          throw new CliError({ message: outside`${outsideOneLine(changedAfterQuestionText(outcome.file, "attachment upload"))}` });
        case "failed":
          throw cliErrorFromJournal(outcome.error);
        case "done":
          return formatAttachmentUploaded(outcome.attachment as unknown as Parameters<typeof formatAttachmentUploaded>[0], outcome.target);
      }
    },
    createdSpanAttrs: { pilot: true, cause: "held" },
  });
}

/**
 * A held upload, in the continuation pilot: ask instead (exit 10 while the
 * question waits), and true. False when not in the pilot (flag off, an older
 * Server, another runtime): the caller prints today's hold.
 */
export async function askHeldUpload(
  ctx: CommandContext,
  agentContext: AgentContext,
  held: RaftFailure,
  heldKey: string | undefined,
  input: { path: string; target: string; mimeType?: string },
): Promise<boolean> {
  if (!continuationsSupportedRuntime(ctx.env) || !await continuationsPilotOn(ctx, agentContext)) return false;
  // Asked instead: the answer confirms it, so the ledger forgets the hold.
  if (heldKey !== undefined) {
    try { deleteArtifactPushHold(agentContext.agentId, heldKey, ctx.env); } catch { /* the hold is a nudge: a record left lets the same upload through once */ }
  }
  const absPath = resolve(input.path);
  const args: AttachmentUploadArgs = {
    path: input.path,
    absPath,
    target: input.target,
    ...(input.mimeType === undefined ? {} : { mimeType: input.mimeType }),
    sha256: hashAndHead(absPath).sha256,
    question: held.error.message,
    alternatives: alternativesOf(held.error.nextAction),
  };
  await runContinuable(ctx, ctx.continuations, attachmentUploadContinuation(ctx, { answering: null }), args);
  return true;
}
