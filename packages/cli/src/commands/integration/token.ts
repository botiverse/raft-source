import { spawn } from "node:child_process";
import type { Writable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import type { Command } from "commander";
import { defineCommand, registerCliCommand } from "../../core/command";
import type { CommandRuntimeOptions } from "../../core/context";
import type { CliIo } from "../../core/io";
import { cliError, serverRefusalCode } from "../../core/errors";
import { RAFT_FRAME_BREAKS } from "@botiverse/raft-shared/src/agentCliSurface";
import { createGutterStreamPair, type GutterStream } from "../../core/gutterFramer";
import { writeText, writeDiagnostic, NL } from "../../core/renderer";
import { formatIntegrationTokenReceiverOutput, formatIntegrationTokenReceipt, formatIntegrationTokenStdoutFile } from "./_format";
import { createAgentApiSurfaceClient } from "../../agentApiPath";
import { openStdoutFile } from "./_stdoutFile";

type IssuedToken = { access_token: string; audience: string; expires_in: number; expires_at: string };

/** A character a reader splits a line on (the gutter framer's set). */
const isLineBreak = (char: string): boolean => RAFT_FRAME_BREAKS.has(char.codePointAt(0)!);

/**
 * How much of the end of `pending` may be the start of a token whose rest has not arrived: at most a token less one
 * character. A token holds no line break (when it does, this shortcut is off), so the start of one cannot reach back
 * across a break: nothing up to the last break in that tail is held. Output that ends its line is then written whole,
 * and the stream is not left mid-line for the other stream to cut (receiverOutputStreams).
 */
function heldBack(pending: string, token: string): number {
  const most = Math.min(pending.length, Math.max(0, token.length - 1));
  if ([...token].some(isLineBreak)) return most;
  for (let held = 0; held < most; held += 1) {
    if (isLineBreak(pending[pending.length - 1 - held]!)) return held;
  }
  return most;
}

// Child output can accidentally echo its input. Keep a token-sized tail so
// even a JWT split across chunks is redacted before any bytes reach CLI output.
function redactedWriter(write: (value: string) => void, secret: () => string) {
  const decoder = new StringDecoder("utf8");
  let pending = "";
  const flush = (final: boolean) => {
    const token = secret();
    if (token) pending = pending.replaceAll(token, "<redacted>");
    const count = final ? pending.length : pending.length - heldBack(pending, token);
    if (count > 0) { write(pending.slice(0, count)); pending = pending.slice(count); }
  };
  return {
    data: (chunk: Buffer) => { pending += decoder.write(chunk); flush(false); },
    end: () => { pending += decoder.end(); flush(true); },
  };
}

/**
 * Where the receiving program's output goes: each stream behind the gutter, piece by piece. A shell usually reads the
 * two as one (`2>&1`), so they are a pair (core/gutterFramer.ts createGutterStreamPair): each keeps its own place in
 * its line, and the one being left closes a line it left open before the other writes. `end` closes a line a stream
 * left open, before any line of Raft's.
 */
export function receiverOutputStreams(io: CliIo): Record<"out" | "err", GutterStream> {
  const [out, err] = createGutterStreamPair(
    (framed) => writeText(io, formatIntegrationTokenReceiverOutput(framed)),
    (framed) => writeDiagnostic(io, formatIntegrationTokenReceiverOutput(framed)),
  );
  return { out, err };
}

export async function deliverAgentTokenToProcess(input: {
  program: string; args: string[]; env: NodeJS.ProcessEnv; io: CliIo;
  timeoutMs: number; issue: (signal: AbortSignal) => Promise<IssuedToken>;
  /**
   * Where the program's stdout goes instead of Raft's stdout (`--stdout-file`), after the same redaction. Its stderr
   * still goes behind the gutter.
   */
  receiverStdout?: (redacted: string) => void;
  /** Called once the program has the token: from then on its output is a result worth keeping, whatever its exit. */
  onDelivered?: () => void;
}): Promise<{ audience: string; expiresAt: string }> {
  if (process.platform !== "darwin" && process.platform !== "linux") {
    throw cliError(undefined, "Private JWT process delivery requires Linux or macOS");
  }
  const childEnv: NodeJS.ProcessEnv = {};
  for (const key of ["PATH", "LANG", "LC_ALL", "LC_CTYPE", "TZ", "TMPDIR"]) {
    if (input.env[key] !== undefined) childEnv[key] = input.env[key];
  }
  childEnv.RAFT_INTEGRATION_TOKEN_FD = "3";
  const controller = new AbortController();
  const child = spawn(input.program, input.args, { env: childEnv, shell: false, stdio: ["ignore", "pipe", "pipe", "pipe"] });
  let secret = "";
  // The receiving program's output is not Raft's: each stream goes out behind the gutter, piece by piece as the
  // redaction lets it through, and a line left open is closed when the stream ends, before any line of Raft's.
  const streams = receiverOutputStreams(input.io);
  const out = redactedWriter(input.receiverStdout ?? streams.out.write, () => secret);
  const err = redactedWriter(streams.err.write, () => secret);
  child.stdout!.on("data", out.data);
  child.stderr!.on("data", err.data);
  child.stdout!.on("end", () => { out.end(); streams.out.end(); });
  child.stderr!.on("end", () => { err.end(); streams.err.end(); });
  let failed = false;
  let abortCode: "PROCESS_TIMEOUT" | "PROCESS_CANCELLED" | null = null;
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  const stop = () => {
    controller.abort();
    child.kill("SIGTERM");
    killTimer ??= setTimeout(() => child.kill("SIGKILL"), 1000);
    killTimer.unref();
  };
  const cancel = () => { abortCode = "PROCESS_CANCELLED"; stop(); };
  const timer = setTimeout(() => { abortCode = "PROCESS_TIMEOUT"; stop(); }, input.timeoutMs);
  timer.unref();
  process.once("SIGINT", cancel);
  process.once("SIGTERM", cancel);
  const closed = new Promise<number | null>((resolve) => {
    child.once("error", () => { failed = true; });
    child.once("close", resolve);
  });
  const pipe = child.stdio[3] as Writable;
  // Handle EPIPE even if the receiving program exits before issuance finishes.
  pipe.on("error", () => { failed = true; stop(); });
  try {
    await new Promise<void>((resolve, reject) => {
      child.once("spawn", resolve);
      child.once("error", () => reject(cliError(undefined, "Could not start the JWT receiving program")));
    });
    if (abortCode || controller.signal.aborted) throw cliError(undefined, "JWT delivery was cancelled before issuance");
    let issued: IssuedToken;
    try {
      issued = await input.issue(controller.signal);
    } catch (error) {
      if (abortCode) throw cliError(undefined, "JWT issuance was cancelled or timed out; delivery did not complete");
      throw error;
    }
    secret = issued.access_token;
    if (abortCode || child.exitCode !== null || child.signalCode !== null || failed) {
      throw cliError(undefined, "JWT was not delivered to a running receiver");
    }
    await new Promise<void>((resolve, reject) => {
      pipe.end(`${secret}\n`, (error?: Error | null) => error
        ? reject(cliError(undefined, "Could not deliver JWT to the private process pipe"))
        : resolve());
    });
    input.onDelivered?.();
    const code = await closed;
    if (abortCode) throw cliError(undefined, "The JWT receiving program was cancelled or timed out");
    if (code !== 0 || failed) throw cliError(undefined, "The JWT receiving program did not complete successfully");
    return { audience: issued.audience, expiresAt: issued.expires_at };
  } finally {
    clearTimeout(timer);
    process.removeListener("SIGINT", cancel);
    process.removeListener("SIGTERM", cancel);
    if (child.exitCode === null && child.signalCode === null && !failed) stop();
    pipe.destroy();
    await closed;
    if (killTimer) clearTimeout(killTimer);
    secret = "";
  }
}

export const integrationTokenCommand = defineCommand({
  name: "token",
  description: "Deliver a five-minute Agent JWT to a child process through private FD 3; never print the token",
  arguments: ["[args...]"],
  argumentsMayHoldLines: ["[args...]"],
  options: [
    { flags: "--service <client-key>", description: "Exact registered client key of an enabled App owned by or installed on this Server" },
    { flags: "--exec <program>", description: "Trusted receiving program; read the token from RAFT_INTEGRATION_TOKEN_FD (3)" },
    { flags: "--timeout <seconds>", description: "Receiver deadline, 1–300 seconds (default 300)" },
    { flags: "--stdout-file <path>", description: "Write the child's stdout (JWT redacted) to this new file, mode 0600, instead of to raft's stdout; refused before the child runs if the path exists or is a symlink" },
  ],
  helpAfter: "Pass program arguments after --. The child receives only PATH, locale, timezone, TMPDIR and the FD number; no Raft/cloud credentials or HOME. No shell is used. Child output is forwarded behind the `│` gutter with the issued JWT redacted: it is framed for agents, not for a program to parse. A program that needs the child's result gets it from a file: --stdout-file PATH (raft prints one line naming it and the byte count; stderr stays framed), or pass the child a result-file path among its arguments. This is not a sandbox. Issuance/delivery does not prove service authentication; the child must validate its service response. Supported on Linux/macOS only.",
}, async (ctx, args: string[], opts: { service?: string; exec?: string; timeout?: string; stdoutFile?: string }) => {
  const service = opts.service?.trim();
  const program = opts.exec?.trim();
  const seconds = opts.timeout === undefined ? 300 : Number(opts.timeout);
  if (!service || !/^[a-z][a-z0-9-]{2,63}$/.test(service) || !program || !Number.isInteger(seconds) || seconds < 1 || seconds > 300) {
    throw cliError("INVALID_ARG", "--service <client-key> and --exec <program> are required; --timeout must be 1–300 seconds");
  }
  // Checked before anything runs, so a typo runs nothing (_stdoutFile.ts).
  const file = opts.stdoutFile === undefined ? undefined : openStdoutFile(opts.stdoutFile);
  let delivered = false;
  let result: { audience: string; expiresAt: string };
  try {
    result = await deliverAgentTokenToProcess({
      program, args, env: ctx.env, io: ctx.io, timeoutMs: seconds * 1000,
      ...(file ? { receiverStdout: file.write, onDelivered: () => { delivered = true; } } : {}),
      issue: async (signal) => {
        const client = ctx.createApiClient(ctx.loadAgentContext());
        const response = await createAgentApiSurfaceClient(client, { signal }).integrations.token({ service });
        if (!response.ok || !response.data) throw cliError(serverRefusalCode(response.errorCode), response.error ?? "Agent JWT issuance failed");
        if (response.data.audience !== service) throw cliError(undefined, "Issued JWT audience did not match the requested service");
        return response.data;
      },
    });
  } catch (error) {
    // The program's output is kept once it had the token (a failure's output is what explains it); exit code and
    // stderr stay those of the failure.
    if (file && delivered) {
      try {
        writeText(ctx.io, formatIntegrationTokenStdoutFile(file.commit()), NL);
      } catch {
        /* the failure that matters is the one already being thrown; the temp file is gone */
      }
    } else file?.discard();
    throw error;
  }
  if (file) writeText(ctx.io, formatIntegrationTokenStdoutFile(file.commit()), NL);
  // Metadata goes to stderr to keep the receiver's stdout independently usable.
  writeDiagnostic(ctx.io, formatIntegrationTokenReceipt(result), NL);
});

export function registerIntegrationTokenCommand(parent: Command, options: CommandRuntimeOptions = {}): void {
  registerCliCommand(parent, integrationTokenCommand, options);
}
