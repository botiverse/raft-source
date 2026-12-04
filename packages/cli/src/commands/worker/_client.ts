// `raft worker` (Worker v1, phase 2c): the daemon's worker routes (shared
// daemonApiContract `worker*`), answered by the daemon itself through the
// managed runner's credential proxy as the caller's registration. Only a
// managed runner has one; elsewhere, and from a daemon without the routes
// (the path reaches the Server, which has none), Workers are not on.
//
// The texts are shared (agentText/workerCli.ts, the reviewed page). A
// refusal from the daemon is its lines as they are, printed after `Error: `,
// with no code: no program acts on it.
import { Readable } from "node:stream";

import { WORKER_SCOPE_REFUSED_CODE } from "@botiverse/raft-shared/src/agentCliSurface";
import { WORKERS_NOT_ON, workerVerbUnknownText } from "@botiverse/raft-shared/src/agentText/workerCli";

import type { ApiResponse } from "../../client";
import type { CommandContext } from "../../core/context";
import { CliError } from "../../core/errors";
import { createDaemonApiSurfaceClient } from "../../daemonApiPath";

export type WorkerApi = ReturnType<typeof createDaemonApiSurfaceClient>["worker"];

export function openWorkerApi(ctx: CommandContext): WorkerApi {
  const agentContext = ctx.loadAgentContext();
  if (agentContext.clientMode !== "managed-runner") throw new CliError({ message: WORKERS_NOT_ON });
  return createDaemonApiSurfaceClient(ctx.createApiClient(agentContext)).worker;
}

/** The answer's data, or the refusal to print. */
export function workerAnswer<T>(res: ApiResponse<T>): T {
  if (res.ok && res.data) return res.data;
  if (!res.ok && res.errorCode === WORKER_SCOPE_REFUSED_CODE && res.error) throw new CliError({ message: res.error });
  // No worker routes on this daemon (an older one forwards the path to the Server).
  // refusal-ok: the local daemon's API, not the Raft Server; an older daemon has no code to send, its status is the signal.
  if (!res.ok && (res.status === 404 || res.status === 405 || res.status === 501)) throw new CliError({ message: WORKERS_NOT_ON });
  throw new CliError({ message: res.error ?? `HTTP ${res.status}` });
}

/**
 * This daemon has Worker routes but not `verb` (an older one): its own 404.
 * Any other 404 is a daemon with no Worker routes (the Server answers), which
 * `workerAnswer` says as Workers not being on.
 */
export function daemonLacksWorkerVerb(res: ApiResponse<unknown>, verb: string): boolean {
  // refusal-ok: the local daemon's API, not the Raft Server; an older daemon has no code to send, its own text is the signal.
  return !res.ok && res.status === 404 && res.error === workerVerbUnknownText(verb);
}

/** Everything on stdin; "" for a terminal (nothing piped). */
export async function readWorkerStdin(ctx: CommandContext): Promise<string> {
  const stream = (ctx.io.stdin ?? process.stdin) as NodeJS.ReadableStream & { isTTY?: boolean };
  if (stream.isTTY) return "";
  let content = "";
  stream.setEncoding("utf8");
  for await (const chunk of stream as Readable) content += String(chunk);
  return content;
}

/** `list`, `send` and `stop` take the object or Worker positionally or as `--target`. */
export function whichWorker(positional: string | undefined, target: string | undefined): string | undefined {
  return (positional ?? target)?.trim() || undefined;
}
