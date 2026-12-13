// `raft artifact push` held, as a continuation (the continuation pilot: the
// Server's `continuations_pilot_v0` flag and a Claude runtime, the same gate
// as `raft message send`). Two holds ask instead of asking for the same
// command again:
//
//   - the Server's 409 UNSEEN_CHANGES (others commented on what the push
//     changes; every comment shown in full) or SETTLED (the push would take a
//     settled artifact back to Working): don't push (a) or push as is (c);
//   - the push's own hold of a new artifact with no page (#345, held once):
//     don't push (a; the attachment commands to run instead are printed) or
//     push it anyway (c).
//
// A hold that leaves comments unseen (not all shown in full) keeps today's
// text: answering "as is" would only be held again.
//
//   step("push")     the attempt already made, journaled as it came back
//                    (read-only: a held push wrote nothing).
//   ask(…)           `anyway` (no page) or `fresh#1` (the Server's hold).
//   step("push#2")   "as is": the push recomputed from the directory, which
//                    must be the change set the question was about (the same
//                    paths, sha256 and deletes, the same base); any file
//                    changed, added or removed since stops it (`Not pushed:
//                    <file> changed after the question.`). Then the same
//                    request again. The CLI sends no `seen`: the Server's
//                    read position is what its hold moved over the comments it
//                    showed, so a comment or a settle that came after the
//                    question holds it again (`fresh#2`, …).
//   step("dir")      pushed: the directory follows the new version (files
//                    merged in, deleted ones removed, .raft-artifact.json),
//                    and --announcement is set; journaled, so the same answer
//                    again prints the same and does none of it twice.
//
// The args keep paths and sha256 only, never file contents. A step taken over
// and run again sends an identical request on the same base, which the Server
// answers as a replay of the version (or artifact) it already made.

import { resolve } from "node:path";
import { readFileSync, rmSync } from "node:fs";

import type { AgentApiArtifactPublished, AgentApiClient, RaftFailure } from "@botiverse/raft-shared";
import {
  artifactsFile,
  artifactsPublish,
  artifactsRead,
  artifactUploadFailure,
  artifactHeldListAgainLine,
  buildAgentApiRawRoutePath,
  raftHoldsLineBreak,
  raftOneLineValue,
} from "@botiverse/raft-shared/src/agentCliSurface";
import { changedAfterQuestionText, heldArtifactPushContinuationAsk, heldOnceContinuationAsk } from "@botiverse/raft-shared/src/agentText/continuations";
import { defineCommand, type AskSpec, type JsonValue } from "@botiverse/raft-shared/src/continuations/index";

import { createAgentApiContractSurfaceClient, createAgentApiSurfaceClient } from "../../agentApiPath";
import type { CommandContext } from "../../core/context";
import { CliError, cliErrorFromJournal, journalCliError, toCliError, type JournaledCliError } from "../../core/errors";
import { outside, outsideOneLine } from "../../core/outsideText";
import { adoptCliReplyText, writeText } from "../../core/renderer";
import { defineCliContinuationCommand, runContinuable, type CliContinuationCommand, type ContinuationInvocation } from "../continuation/_runtime";
import { continuationsPilotOn, continuationsSupportedRuntime } from "../message/send";
import { shellQuoteArg } from "../message/_card";
import { deleteArtifactPushHold } from "../../state/agentLedger";
import { heldOnceStore } from "./_heldOnceStore";
import { fileTarget, readDirState, scanDir, sha256Of, writeDirState, writeFileUnder } from "./_dir";
import { formatArtifactPublished } from "./_format";
import { artifactCliError } from "./_shared";

type AgentContext = ReturnType<CommandContext["loadAgentContext"]>;

/**
 * A push refused over the agent's rate limit, before or between its file
 * uploads (Sage): nothing is pushed, and the files already uploaded stay
 * (content-addressed: the next run skips them).
 */
export const PUBLISH_RATE_LIMITED_LEFT_BEHIND = "Nothing was pushed yet; files already sent are kept and won't be sent again.";
type ArtifactsPublishRequest = Parameters<typeof artifactsPublish>[1];
type ArtifactPageHoldStore = NonNullable<NonNullable<Parameters<typeof artifactsPublish>[2]>["pageHold"]>["store"];

/** Where --announcement sets the new artifact: a channel (resolved before the push) or a DM. */
export type PushAnnouncement = { channel: { id: string; name: string } } | { dm: string };

/** A push, as the continuation keeps it: paths and sha256, never contents (JSON). */
export type ArtifactPushArgs = {
  /** The directory as given (what the output names). */
  dir: string;
  /** The directory, absolute: where a resumed push reads, wherever `cont` runs. */
  absDir: string;
  /** A pulled directory: its artifact and base. */
  artifact?: string;
  base?: number;
  /** A new artifact's home. */
  target?: string;
  title?: string;
  description?: string;
  entry?: string;
  note?: string;
  label?: string;
  delete: string[];
  includeHidden: boolean;
  /** The files the push sends, by path: their sha256. */
  files: Array<{ path: string; sha256: string }>;
  announcement?: PushAnnouncement;
  /** What the command was given, for the line that runs it again. */
  rerun: string;
};

/** What the directory showed besides the files sent, for the output. */
type PushLocal = { skipped: string[]; links: string[]; notDeleted: string[]; stateFiles: Record<string, string> };

type PushStep =
  | { kind: "pushed"; published: JsonValue; local: PushLocal }
  | { kind: "held"; ask: JsonValue; heldOnce: boolean; alternatives: string | null }
  | { kind: "failed"; error: JournaledCliError }
  | { kind: "changed"; file: string };

type PushOutcome =
  | { status: "not_pushed"; alternatives: string | null }
  | { status: "changed"; file: string }
  | { status: "failed"; error: JournaledCliError }
  | { status: "done"; text: string; announcementError: JournaledCliError | null };

/** JSON as the ledger keeps it (no undefined fields). */
function asJson(value: unknown): JsonValue {
  return JSON.parse(JSON.stringify(value ?? null)) as JsonValue;
}

// A step's error goes through the journal: its outside values keep their places there (journalCliError), so the error
// thrown after the step, or by `cont` later, shows them as safely as the first one would have.
const errorJson = journalCliError;
const errorOf = cliErrorFromJournal;

/** The push request (ArtifactsPublishRequest) from the args and the bytes read now. */
function pushRequest(args: ArtifactPushArgs, sent: Array<{ path: string; bytes: Uint8Array }>): ArtifactsPublishRequest {
  return {
    ...(args.artifact !== undefined ? { artifact: args.artifact, base: args.base } : { target: args.target }),
    ...(args.title === undefined ? {} : { title: args.title }),
    ...(args.description === undefined ? {} : { description: args.description }),
    ...(args.entry === undefined ? {} : { entry: args.entry }),
    ...(args.note === undefined ? {} : { note: args.note }),
    ...(args.label === undefined ? {} : { label: args.label }),
    files: sent,
    ...(args.delete.length === 0 ? {} : { delete: args.delete }),
  } as ArtifactsPublishRequest;
}

/** The Server's refusal body of the last push request (the op keeps only its words): what a hold's question needs. */
function capturingPushes(api: Pick<AgentApiClient, "artifacts">): { api: Pick<AgentApiClient, "artifacts">; lastRefusal: () => { code: string | null; details: Record<string, unknown> } | null } {
  let last: { code: string | null; details: Record<string, unknown> } | null = null;
  const push = async (body: Parameters<AgentApiClient["artifacts"]["push"]>[0]) => {
    const result = await api.artifacts.push(body);
    if (result.ok) {
      last = null;
    } else {
      const error = result.error as { kind?: string; errorCode?: unknown; response?: unknown };
      const response = (error.response && typeof error.response === "object" ? error.response : {}) as { details?: unknown };
      last = {
        code: typeof error.errorCode === "string" ? error.errorCode : null,
        details: response.details && typeof response.details === "object" ? response.details as Record<string, unknown> : {},
      };
    }
    return result;
  };
  return { api: { artifacts: { push } } as unknown as Pick<AgentApiClient, "artifacts">, lastRefusal: () => last };
}

/** The no-page hold's commands to run instead: its next step without the last line (the one that says to run the same command again). */
function alternativesOf(nextAction: string): string {
  const lines = nextAction.split("\n");
  return lines.slice(0, -1).join("\n");
}

/**
 * Which hold a failed push is, as a question: the Server's (UNSEEN_CHANGES
 * with nothing left unread, or SETTLED), or the push's own held-once one; null
 * for any other failure, and for a hold that leaves comments unseen.
 */
function heldQuestion(failure: RaftFailure, refusal: { code: string | null; details: Record<string, unknown> } | null, artifact: string): Extract<PushStep, { kind: "held" }> | null {
  const { error } = failure;
  if (error.heldOnce) {
    return { kind: "held", ask: asJson(heldOnceContinuationAsk(error.message, "push", alternativesOf(error.nextAction))), heldOnce: true, alternatives: alternativesOf(error.nextAction) };
  }
  if (error.serverCode === "SETTLED" && refusal?.code === "SETTLED") {
    return { kind: "held", ask: asJson(heldArtifactPushContinuationAsk({ message: error.message })), heldOnce: false, alternatives: null };
  }
  if (error.serverCode === "UNSEEN_CHANGES" && refusal?.code === "UNSEEN_CHANGES") {
    const unseen = (refusal.details.unseen && typeof refusal.details.unseen === "object" ? refusal.details.unseen : {}) as { unread?: unknown };
    // Some comments stay unseen: the same push would be held again until they are read (today's text says how).
    if (typeof unseen.unread === "number" && unseen.unread > 0) return null;
    return {
      kind: "held",
      ask: asJson(heldArtifactPushContinuationAsk({ message: error.message, listAgain: artifactHeldListAgainLine(refusal.details, artifact, "cli") })),
      heldOnce: false,
      alternatives: null,
    };
  }
  return null;
}

/** The push's files now, as the args name them: the first file that differs from the change set the question was about, else the bytes to send. */
function recompute(args: ArtifactPushArgs): { changed: string } | { sent: Array<{ path: string; bytes: Uint8Array }>; local: PushLocal } {
  const state = readDirState(args.absDir);
  // The base moved (another push or pull in the directory), or the directory is another artifact's now.
  if ((state?.artifact ?? undefined) !== args.artifact || (state?.version ?? undefined) !== args.base) return { changed: ".raft-artifact.json" };
  const scan = scanDir(args.absDir, state ? Object.keys(state.files) : [], args.includeHidden);
  const now = new Map(state
    ? [...scan.files].filter(([path, file]) => state.files[path] !== file.sha256).map(([path, file]) => [path, file.sha256] as const)
    : [...scan.files].map(([path, file]) => [path, file.sha256] as const));
  const asked = new Map(args.files.map((file) => [file.path, file.sha256] as const));
  const paths = [...new Set([...asked.keys(), ...now.keys()])].sort();
  const differs = paths.find((path) => asked.get(path) !== now.get(path));
  if (differs !== undefined) return { changed: differs };
  // The bytes sent are the bytes asked about: hash what is read now.
  const sent = args.files.map(({ path }) => ({ path, bytes: new Uint8Array(readFileSync(fileTarget(args.absDir, path))) }));
  const reread = sent.find(({ path, bytes }) => sha256Of(bytes) !== asked.get(path));
  if (reread) return { changed: reread.path };
  const notDeleted = state ? Object.keys(state.files).filter((path) => !scan.files.has(path) && !args.delete.includes(path)).sort() : [];
  return { sent, local: { skipped: scan.skipped, links: scan.links, notDeleted, stateFiles: state?.files ?? {} } };
}

/** What a push sends besides the request: its uploader, against this client. */
function uploaderFor(client: ReturnType<CommandContext["createApiClient"]>, dir: string) {
  return async (sha256: string, bytes: Uint8Array) => {
    const path = buildAgentApiRawRoutePath("artifactUpload", { params: { sha256 } }) as string;
    const res = await client.requestRawBody("PUT", path, bytes);
    return res.ok ? { ok: true as const } : { ok: false as const, failure: artifactUploadFailure(res.status, res.errorBody ?? { error: res.error, code: res.errorCode }, "cli", dir) };
  };
}

/**
 * Once pushed: the directory follows the new version (others' merged files
 * fetched or removed, deleted files removed, the base moved), then the
 * announcement is set. Setting it never throws: a refused or failed
 * announcement comes back as the error to end with, after the push's output.
 */
export async function followPush(
  ctx: CommandContext,
  agentContext: AgentContext,
  args: Pick<ArtifactPushArgs, "dir" | "target" | "delete" | "announcement"> & { fsDir: string; isNew: boolean },
  published: AgentApiArtifactPublished,
  sent: Array<{ path: string; sha256: string }>,
  local: PushLocal,
): Promise<{ text: string; announcementError: CliError | null }> {
  const client = ctx.createApiClient(agentContext);
  const api = createAgentApiContractSurfaceClient(client);
  const id = published.artifact.id;
  const number = published.version.number;
  const files: Record<string, string> = { ...local.stateFiles };
  for (const { path, sha256 } of sent) files[path] = sha256;
  for (const path of args.delete) {
    delete files[path];
    rmSync(fileTarget(args.fsDir, path), { force: true });
  }
  const updated: string[] = [];
  const removed: string[] = [];
  const notUpdated: string[] = [];
  const merged = published.version.merged.flatMap((m) => (m.path === null ? [] : [m.path]));
  if (merged.length > 0) {
    const now = await artifactsRead(api, { artifact: id, version: number });
    const inVersion = now.ok && now.data.version ? new Set(now.data.version.files.map((f) => f.path)) : null;
    for (const path of merged) {
      if (inVersion && !inVersion.has(path)) {
        rmSync(fileTarget(args.fsDir, path), { force: true });
        delete files[path];
        removed.push(path);
        continue;
      }
      const got = inVersion ? await artifactsFile(api, { artifact: id, path, version: number }) : null;
      if (got?.ok) {
        writeFileUnder(args.fsDir, path, got.data.bytes);
        files[path] = sha256Of(got.data.bytes);
        updated.push(path);
      } else {
        notUpdated.push(path);
      }
    }
  }
  writeDirState(args.fsDir, { artifact: id, title: published.artifact.title, version: number, files });
  let text: string = formatArtifactPublished(published, {
    dir: args.dir,
    ...(!args.isNew || args.target === undefined ? {} : { target: args.target }),
    updated,
    removed,
    notUpdated,
    notDeleted: local.notDeleted.filter((path) => !merged.includes(path)),
    skipped: local.skipped,
    links: local.links,
  });
  const announcement = args.announcement;
  if (!announcement) return { text, announcementError: null };
  // The channel's name is the Server's: with a line break in it the sentences say `?` (raftOneLineValue) and no command is built from it.
  const typedTarget = "channel" in announcement ? `#${announcement.channel.name}` : announcement.dm;
  const target = raftOneLineValue(typedTarget);
  const channelId = "channel" in announcement
    ? announcement.channel.id
    : (published.artifact.home.kind === "conversation" && published.artifact.home.conversation.id) || announcement.dm;
  let set: Awaited<ReturnType<ReturnType<typeof createAgentApiSurfaceClient>["channels"]["update"]>>;
  try {
    set = await createAgentApiSurfaceClient(client).channels.update({ channelId: channelId as never }, { announcement: id });
  } catch (error) {
    // A failure the client throws (a transport failure, a proxy 5xx): the push's output still comes first.
    return { text, announcementError: toCliError(error) };
  }
  if (!set.ok) {
    return {
      text,
      announcementError: new CliError({
        code: set.status >= 500 ? "SERVER_5XX" : "CHANNEL_ANNOUNCEMENT_NOT_SET",
        // The id is the Server's, and so is the sentence after the colon.
        message: outside`Pushed ${outsideOneLine(id)}, but it is not the announcement of ${target}: ${outsideOneLine(set.error ?? `HTTP ${set.status}`)}`,
        suggestedNextAction: set.suggestedNextAction ?? (raftHoldsLineBreak(typedTarget) ? undefined : outside`Set it once that is fixed: raft channel update --target "${target}" --announcement ${outsideOneLine(id)}`),
      }),
    };
  }
  text += `It is now the announcement of ${target}.\n`;
  return { text, announcementError: null };
}

/** A hold store that has the push confirmed (it was answered "anyway"), and forgets the real record once it goes through. */
function answeredHoldStore(real: ArtifactPageHoldStore, now: number): ArtifactPageHoldStore {
  return { heldAt: () => now, hold: () => undefined, release: (key) => real.release(key) };
}

/** What one invocation keeps between its steps. */
interface Live {
  first: Extract<PushStep, { kind: "held" }> | undefined;
}

/**
 * A push held, as a continuation, built for this invocation (its steps push
 * through this invocation's agent and API client). In the table `cont`
 * resumes from (continuation/_commands.ts).
 */
export function artifactPushContinuation(
  ctx: CommandContext,
  _invocation: ContinuationInvocation,
  first?: Extract<PushStep, { kind: "held" }>,
): CliContinuationCommand<ArtifactPushArgs, PushOutcome> {
  const live: Live = { first };
  const attempt = async (args: ArtifactPushArgs): Promise<PushStep> => {
    if (live.first) {
      // The first push happened before the continuation existed: journal what it got.
      const held = live.first;
      live.first = undefined;
      return held;
    }
    const files = recompute(args);
    if ("changed" in files) return { kind: "changed", file: files.changed };
    const agentContext = ctx.loadAgentContext();
    const client = ctx.createApiClient(agentContext);
    const captured = capturingPushes(createAgentApiContractSurfaceClient(client));
    const real = heldOnceStore(agentContext.agentId, "artifact_push_no_page", ctx.env);
    const at = (ctx.now ?? Date.now)();
    const outcome = await artifactsPublish(captured.api, pushRequest(args, files.sent), {
      upload: uploaderFor(client, args.dir),
      dir: args.dir,
      // Answered "push it anyway": not held again for having no page.
      ...(args.artifact === undefined ? { pageHold: { store: answeredHoldStore(real, at), dir: args.absDir, now: () => at } } : {}),
    });
    if (outcome.ok) return { kind: "pushed", published: asJson(outcome.data), local: files.local };
    const held = heldQuestion(outcome, captured.lastRefusal(), args.artifact ?? args.title ?? "");
    if (held && !held.heldOnce) return held;
    return { kind: "failed", error: errorJson(artifactCliError(outcome, args.rerun, PUBLISH_RATE_LIMITED_LEFT_BEHIND)) };
  };
  const definition = defineCommand<ArtifactPushArgs, PushOutcome>("artifact push", async (cctx, args) => {
    let holds = 0;
    for (let n = 1; ; n += 1) {
      const result = await cctx.step(n === 1 ? "push" : `push#${n}`, () => attempt(args), { readOnly: n === 1 });
      if (result.kind === "changed") return { status: "changed", file: result.file };
      if (result.kind === "failed") return { status: "failed", error: result.error };
      if (result.kind === "pushed") {
        const followed = await cctx.step("dir", async () => {
          const agentContext = ctx.loadAgentContext();
          const done = await followPush(ctx, agentContext, { ...args, fsDir: args.absDir, isNew: args.artifact === undefined }, result.published as unknown as AgentApiArtifactPublished, args.files, result.local);
          return { text: done.text, announcementError: done.announcementError ? errorJson(done.announcementError) : null };
        });
        return { status: "done", text: followed.text, announcementError: followed.announcementError };
      }
      const id = result.heldOnce ? "anyway" : `fresh#${++holds}`;
      const answer = await cctx.ask(id, result.ask as unknown as AskSpec);
      if (answer.choice !== "c") return { status: "not_pushed", alternatives: result.alternatives };
    }
  });
  return defineCliContinuationCommand<ArtifactPushArgs, PushOutcome>({
    definition,
    rerun: (args) => args.rerun,
    check: (args) => (args?.artifact !== undefined ? `raft artifact read ${shellQuoteArg(args.artifact)}` : "raft artifact list"),
    renderResult: (outcome) => {
      switch (outcome.status) {
        case "not_pushed":
          return adoptCliReplyText(outcome.alternatives ? `Not pushed: the artifact is unchanged. Instead:\n${outcome.alternatives}\n` : "Not pushed: the artifact is unchanged.\n");
        case "changed":
          // The file's name is the file system's or the state file's.
          throw new CliError({ message: outside`${outsideOneLine(changedAfterQuestionText(outcome.file, "artifact push"))}` });
        case "failed":
          throw errorOf(outcome.error);
        case "done":
          if (outcome.announcementError) {
            writeText(ctx.io, adoptCliReplyText(outcome.text));
            throw errorOf(outcome.announcementError);
          }
          return adoptCliReplyText(outcome.text);
      }
    },
    createdSpanAttrs: { pilot: true, cause: "held" },
  });
}

/**
 * Push, and end the command with today's output. Held (the Server's hold with
 * every comment shown, or a new artifact with no page), in the continuation
 * pilot: ask instead (exit 10 while the question waits). Otherwise, and off,
 * unknown (an older Server) or unreadable: today's output, hold or failure.
 */
export async function runArtifactPush(
  ctx: CommandContext,
  agentContext: AgentContext,
  args: ArtifactPushArgs,
  sent: Array<{ path: string; bytes: Uint8Array }>,
  local: PushLocal,
  again: string | null,
  rateLimitedLeftBehind: string,
): Promise<void> {
  const client = ctx.createApiClient(agentContext);
  const captured = capturingPushes(createAgentApiContractSurfaceClient(client));
  const real = heldOnceStore(agentContext.agentId, "artifact_push_no_page", ctx.env);
  // The no-page hold's key, kept when it holds: in the pilot the question is the confirmation, so the ledger forgets it.
  let heldKey: string | undefined;
  const outcome = await artifactsPublish(captured.api, pushRequest(args, sent), {
    upload: uploaderFor(client, args.dir),
    dir: args.dir,
    // A new artifact with no page is held once; the hold is kept in this agent's ledger, keyed with the absolute directory.
    ...(args.artifact !== undefined ? {} : { pageHold: {
      store: { heldAt: (key: string) => real.heldAt(key), hold: (key: string, at: number) => { heldKey = key; real.hold(key, at); }, release: (key: string) => real.release(key) },
      dir: resolve(args.dir),
      ...(ctx.now ? { now: ctx.now } : {}),
    } }),
  });
  if (!outcome.ok) {
    const held = heldQuestion(outcome, captured.lastRefusal(), args.artifact ?? args.title ?? "");
    if (held && continuationsSupportedRuntime(ctx.env) && await continuationsPilotOn(ctx, agentContext)) {
      // Asked instead: the answer confirms it, so the ledger forgets the hold (not counted as gone through).
      if (held.heldOnce && heldKey !== undefined) {
        try { deleteArtifactPushHold(agentContext.agentId, heldKey, ctx.env); } catch { /* the hold is a nudge: a record left lets the same push through once */ }
      }
      await runContinuable(ctx, ctx.continuations, artifactPushContinuation(ctx, { answering: null }, held), asJson(args) as unknown as ArtifactPushArgs);
      return;
    }
    throw artifactCliError(outcome, again, rateLimitedLeftBehind);
  }
  const done = await followPush(ctx, agentContext, { ...args, fsDir: args.dir, isNew: args.artifact === undefined }, outcome.data, args.files, local);
  writeText(ctx.io, adoptCliReplyText(done.text));
  if (done.announcementError) throw done.announcementError;
}
