// `raft integration exec --service <id> --action <name> -- <command> [args...]`:
// run a command with the env a `result: child_env` action grants (childEnvContract.ts).

import { spawn, type StdioOptions } from "node:child_process";
import os from "node:os";
import type { Command } from "commander";

import { currentDate, quoteAgentOneLineText } from "@botiverse/raft-shared/src/agentCliSurface";

import { defineCommand, registerCliCommand } from "../../core/command";
import type { CommandContext, CommandRuntimeOptions } from "../../core/context";
import { cliError, CliExit } from "../../core/errors";
import { NL, writeDiagnostic } from "../../core/renderer";
import { formatIntegrationExecNotice } from "./_format";
import { ChildEnvResultError, childEnvironment, parseChildEnvResult } from "./childEnvContract";
import { invokeChildEnvAction } from "./invoke";
import { oneLineValue } from "../../core/outsideText";

interface ExecOptions {
  service?: string;
  action?: string;
  param?: string[];
  dataJson?: string;
  dataFile?: string;
  scope?: string[];
  target?: string;
  json?: boolean;
}

const FORWARDED_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

/** The exit status a shell reports for the child: its code, or 128 + the number of the signal that ended it. */
export function childExitStatus(code: number | null, signal: NodeJS.Signals | null): number {
  if (signal) return 128 + (os.constants.signals[signal] ?? 0);
  return code ?? 1;
}

/**
 * Run `program` with stdio inherited, the current environment plus `env`,
 * and no shell. Signals sent to this process are passed on, so the child is
 * not orphaned. Resolves with the child's exit status.
 *
 * The program gets this CLI's own stdout and stderr (a named passthrough:
 * childOutputPassthrough.ts). So once it has started, the CLI writes nothing
 * on either stream, on any path: the outcome is the exit status alone. Only a
 * failure to start, before the program ran, is an error of Raft's.
 */
async function runChild(program: string, args: string[], env: NodeJS.ProcessEnv, stdio: StdioOptions = "inherit"): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const child = spawn(program, args, { env, stdio, shell: false });
    let started = false;
    child.once("spawn", () => { started = true; });
    const handlers = FORWARDED_SIGNALS.map((signal) => {
      const handler = () => { child.kill(signal); };
      process.on(signal, handler);
      return handler;
    });
    const cleanup = () => FORWARDED_SIGNALS.forEach((signal, i) => process.removeListener(signal, handlers[i]!));
    // `on`, not `once`: every signal that could not be sent emits `error` (EPERM for a program that changed its
    // user, as sudo does), and an `error` nobody listens for is thrown, which would print a stack on stderr.
    child.on("error", (error: NodeJS.ErrnoException) => {
      // After the start an `error` (a signal that could not be sent) says nothing here: the exit status follows.
      if (started) return;
      cleanup();
      const code = error.code ?? "unknown error";
      reject(cliError(undefined, `could not start ${quoteAgentOneLineText(program)} (${code}); the env was not used`, {
        // As a shell answers: 127 not found, 126 found but not runnable.
        exitCode: code === "ENOENT" ? 127 : 126,
        suggestedNextAction: "Pass an executable on PATH or a path to one after --; no shell is used, so wrap shell syntax in `sh -c '...'`.",
      }));
    });
    child.once("exit", (code, signal) => {
      cleanup();
      resolve(childExitStatus(code, signal));
    });
  });
}

/**
 * exec after its arguments are checked: call the child_env action, check the
 * answer, print the one stderr notice and run the command; a non-zero status
 * is thrown as CliExit.
 */
export async function execWithChildEnv(
  ctx: CommandContext,
  input: {
    service: string;
    action: string;
    opts: Omit<ExecOptions, "service" | "action" | "json">;
    program: string;
    args: string[];
    /** Only the platform-marked official service counts (invokeAppAction's requireOfficial). */
    requireOfficial?: boolean;
    /** Where the program's streams go. Tests only (to read what it printed); a command leaves it out: inherited. */
    childStdio?: StdioOptions;
  },
): Promise<void> {
  const { action: actionName, opts, program, args } = input;
  const { service, status, value } = await invokeChildEnvAction(ctx, {
    service: input.service,
    action: actionName,
    opts,
    ...(input.requireOfficial ? { requireOfficial: true } : {}),
  });
  if (status !== 200) {
    throw cliError(undefined, `${actionName} answered HTTP ${status}; a child_env action answers HTTP 200; nothing was run`, {
      suggestedNextAction: `Ask the publisher of ${oneLineValue(service.clientId)} (its homepage is in \`raft integration list\`) to answer ${actionName} with HTTP 200 and { env, expires_at }.`,
    });
  }
  const publisher = `the publisher of ${oneLineValue(service.clientId)} (its homepage is in \`raft integration list\`)`;
  const now = currentDate();
  let grant: ReturnType<typeof parseChildEnvResult>;
  try {
    grant = parseChildEnvResult(value, now);
  } catch (error) {
    if (!(error instanceof ChildEnvResultError)) throw error;
    // The reason names a rule and at most an allowed name, never a value.
    throw cliError(undefined, `${actionName}'s child_env answer was refused: ${error.reason}; nothing was run`, {
      suggestedNextAction: error.kind === "expired"
        ? `Run it again once; if it is refused again, check this machine's clock, then ask ${publisher}.`
        : `Ask ${publisher} to fix ${actionName}'s child_env answer; retrying gets the same refusal unless the App changes.`,
    });
  }

  writeDiagnostic(ctx.io, formatIntegrationExecNotice({
    names: Object.keys(grant.env),
    expiresAt: grant.expiresAt,
    program,
    now,
  }), NL);
  // From here to the exit status the CLI prints nothing, on stdout or stderr.
  const exitStatus = await runChild(program, args, childEnvironment(ctx.env, grant.env), input.childStdio);
  if (exitStatus !== 0) throw new CliExit(exitStatus);
}

export const integrationExecCommand = defineCommand({
  name: "exec",
  description: "Run a command with the env an App's child_env action grants, keeping the values out of output and logs",
  arguments: ["[command...]"],
  argumentsMayHoldLines: ["[command...]"],
  usage: "--service <id> --action <name> [--param <key=value> ...] -- <command> [args...]",
  options: [
    { flags: "--service <id>", description: "Registered service id, client id, or exact service name" },
    { flags: "--action <name>", description: "Manifest action that declares result: child_env" },
    {
      flags: "--param <key=value>", mayHoldLines: true,
      description: "Action parameter; repeatable; read exactly as by raft integration invoke (key=@file reads text)",
      parse: (value, previous: string[] = []) => {
        previous.push(value);
        return previous;
      },
    },
    { flags: "--data-json <json>", mayHoldLines: true, description: "JSON object request body for the action" },
    { flags: "--data-file <path>", description: "JSON object request body file, or - for stdin" },
    {
      flags: "--scope <scope>",
      description: "Login scope to request before calling; can be repeated or comma-separated",
      parse: (value, previous: string[] = []) => {
        previous.push(value);
        return previous;
      },
    },
    { flags: "--target <target>", description: "Conversation target to post a human approval card when approval is required" },
    // Refused: stdout and stderr belong to the child (see the handler).
    { flags: "--json", description: "Not supported", hidden: true },
  ],
  helpAfter: [
    "",
    "Calls the action as raft integration invoke would (same session or Agent Login, parameters and",
    "errors) and runs <command> directly, without a shell, with the current environment (minus the",
    "Raft wrapper's proxy credentials) plus the env the App returned. exec keeps the values out of its",
    "output, errors, logs and disk; they are still available to you and to the command. Before the",
    "command starts, exec prints one stderr line with the names and expiry only (or that the values",
    "do not expire, when the App says so); then it exits with the command's status (128 + signal",
    "number if a signal ended it).",
    "What the command prints reaches you as usual: don't run one that prints its environment",
    "(echo $X, env, printenv, set -x).",
    "Once the program starts, everything in this command's output is the program's, not Raft's, even a",
    "line that looks like a Raft notice.",
    "The env is checked first: names ^[A-Z][A-Z0-9_]{0,63}$, at most 16, values up to 4096 bytes",
    "without line breaks, an expires_at that has not passed (or null: the values do not expire), and",
    "no name that changes how programs run (PATH, LD_*, NODE_OPTIONS, GIT_*, proxies, RAFT_*, ...).",
    "Any violation runs nothing.",
    "Your shell expands $VARS before exec runs, so to use one in arguments run",
    "  raft integration exec --service <id> --action <name> -- sh -c 'tool --token \"$TOKEN\"'",
    "Find child_env actions with raft integration invoke --service <id> --list-actions.",
  ].join("\n"),
}, async (ctx, command: string[] | undefined, opts: ExecOptions) => {
  const serviceQuery = opts.service?.trim() ?? "";
  const actionName = opts.action?.trim() ?? "";
  if (!serviceQuery || !actionName) throw cliError("INVALID_ARG", "--service and --action are required");
  if (opts.json) {
    // Any JSON here would land in the child's stdout, which belongs to the
    // child; and exec never outputs the values.
    throw cliError("INVALID_ARG", "--json is not supported by raft integration exec: the command's stdout and stderr are its own, and exec adds only one stderr line with the names it set", {
      suggestedNextAction: "Drop --json; read the outcome from the command's exit status. Errors from exec itself are on stderr.",
    });
  }
  const [program, ...args] = command ?? [];
  if (!program) {
    throw cliError("INVALID_ARG", "a command to run is required after --", {
      suggestedNextAction: `Run \`raft integration exec --service ${serviceQuery} --action ${actionName} -- <command> [args...]\`.`,
    });
  }

  await execWithChildEnv(ctx, { service: serviceQuery, action: actionName, opts, program, args });
});

export function registerIntegrationExecCommand(parent: Command, runtimeOptions: CommandRuntimeOptions = {}): void {
  registerCliCommand(parent, integrationExecCommand, runtimeOptions);
}
