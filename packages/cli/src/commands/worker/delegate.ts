// `raft worker delegate <worker> <conversation...> [--post-only] [--note <text>]` (#22)
// -> POST /internal/agent-api/worker/delegate
// -> (a task the daemon needs the record of: GET /internal/agent-api/tasks/view, then the delegate again for those)
// -> (a thread handed over: GET /internal/agent-api/messages/<its root>/resolve, for its tasks nobody holds)
//
// The daemon knows only the tasks some Worker holds (design §2's `linked`). The tasks of a thread that
// nobody holds are on the Server: the CLI reads them from the thread's root message (`source_tasks`, the
// same list a read of the thread shows) and adds the open ones as `holder: null`. A read that fails says so;
// it never claims there are none.

import type { Command } from "commander";
import { asMessageId, parseRaftRefTarget } from "@botiverse/raft-shared/src/agentCliSurface";
import { WORKER_BRIEF_MAX_BYTES, workerDelegateDaemonTooOldRefusal, workerDelegateTargetsMissing, workerTextTooLong, workerTooLongRefusal, type WorkerDelegateRow, type WorkerLinkedRow } from "@botiverse/raft-shared/src/agentText/workerCli";

import { createAgentApiSurfaceClient } from "../../agentApiPath";
import { defineCommand, registerCliCommand } from "../../core/command";
import type { CommandContext, CommandRuntimeOptions } from "../../core/context";
import { CliError } from "../../core/errors";
import { NL, writeText } from "../../core/renderer";
import { daemonLacksWorkerVerb, openWorkerApi, workerAnswer } from "./_client";
import { formatWorkerDelegateAnswer } from "./_format";
import { WORKER_DELEGATE_DESCRIPTION, WORKER_DELEGATE_HELP } from "./_help";
import { taskRecord } from "./start";

/** The daemon's answer to a task target without its record (part 6, `WORKER_DELEGATE_REFUSAL_CODES`). */
const TASK_RECORD_NEEDED = "task_record_needed";

/** Statuses of a task that is over: not offered to hand over. */
const TASK_OVER = new Set(["done", "closed"]);

interface DelegateOptions {
  postOnly?: boolean;
  note?: string;
}

/** The task ref prefix of a thread (`#eng`, `dm:@alice`, `lounge:@x`) and its root's short id; null: not a thread. */
function threadParts(thread: string): { prefix: string; root: string } | null {
  const ref = parseRaftRefTarget(thread);
  if (ref?.kind === "channel-thread") return { prefix: `#${ref.channelName}`, root: ref.threadShortId };
  if (ref?.kind === "dm-thread") return { prefix: `dm:@${ref.peerName}`, root: ref.threadShortId };
  if (ref?.kind === "lounge-thread") return { prefix: `lounge:@${ref.agentName}`, root: ref.threadShortId };
  return null;
}

/** The open tasks created from a thread's root message, as refs (`#eng:#7`); null: they could not be read. */
async function openTasksOfThread(ctx: CommandContext, thread: string): Promise<string[] | null> {
  const parts = threadParts(thread);
  if (!parts) return null;
  const agentApi = createAgentApiSurfaceClient(ctx.createApiClient(ctx.loadAgentContext()));
  const res = await agentApi.messages.resolve({ msgId: asMessageId(parts.root) }, { from: "0" });
  if (!res.ok || !res.data?.message) return null;
  const tasks = (res.data.message as { source_tasks?: Array<{ number?: unknown; status?: unknown }> }).source_tasks ?? [];
  return tasks.flatMap((task) => (typeof task.number === "number" && !TASK_OVER.has(String(task.status)) ? [`${parts.prefix}:#${task.number}`] : []));
}

/** The daemon's `linked` for a thread, plus its open tasks nobody holds (`holder: null`), in task order. */
function withUnheldTasks(linked: readonly WorkerLinkedRow[], open: readonly string[]): WorkerLinkedRow[] {
  const known = new Set(linked.filter((row) => row.relation === "task_of_thread").map((row) => row.target.toLowerCase()));
  return [...linked, ...open.filter((task) => !known.has(task.toLowerCase())).map((task) => ({ target: task, relation: "task_of_thread" as const, holder: null }))];
}

export const workerDelegateCommand = defineCommand(
  {
    name: "delegate",
    description: WORKER_DELEGATE_DESCRIPTION,
    help: WORKER_DELEGATE_HELP,
    arguments: ["[worker]", "[conversations...]"],
    options: [
      { flags: "--post-only", description: "It may only send messages there; the conversations stay yours" },
      { flags: "--note <text>", mayHoldLines: true, description: "What to tell the Worker about these conversations" },
    ],
  },
  async (ctx, worker: string | undefined, given: string[] | undefined, opts: DelegateOptions = {}) => {
    const name = worker?.trim();
    const targets = (given ?? []).map((each) => each.trim()).filter(Boolean);
    if (!name || targets.length === 0) throw new CliError({ message: workerDelegateTargetsMissing("delegate") });
    const note = opts.note?.trim() || undefined;
    if (note && workerTextTooLong(note, WORKER_BRIEF_MAX_BYTES)) throw new CliError({ message: workerTooLongRefusal("text", WORKER_BRIEF_MAX_BYTES) });
    const api = openWorkerApi(ctx);
    const body = { worker: name, targets, ...(opts.postOnly ? { postOnly: true } : {}), ...(note ? { note } : {}) };
    // Delegate first: a Worker is refused here (its proxy), before it reads a task it may not; a task's record only when asked.
    const res = await api.delegate(body);
    if (daemonLacksWorkerVerb(res, "delegate")) throw new CliError({ message: workerDelegateDaemonTooOldRefusal("delegate", name) });
    const answer = workerAnswer(res);
    const results = [...answer.results];
    const needed = results.flatMap((result, index) => (result.outcome === "refused" && result.code === TASK_RECORD_NEEDED ? [index] : []));
    if (needed.length > 0) {
      const tasks = [];
      for (const index of needed) {
        const target = results[index]!.target;
        const record = await taskRecord(ctx, target);
        tasks.push({ target, sourceMessageId: record?.taskSourceMessageId ?? null, ...(record?.taskTitle ? { title: record.taskTitle } : {}) });
      }
      const again = workerAnswer(await api.delegate({ ...body, targets: tasks.map((task) => task.target), tasks }));
      needed.forEach((index, at) => {
        if (again.results[at]) results[index] = again.results[at]!;
      });
    }
    const rows: WorkerDelegateRow[] = [];
    for (const result of results) {
      const row: WorkerDelegateRow = { ...result, ...(result.linked ? { linked: result.linked } : {}) };
      const object = result.object ?? result.target;
      if ((result.outcome === "delegated" || result.outcome === "already") && result.mode === "full" && threadParts(object)) {
        const open = await openTasksOfThread(ctx, object);
        if (open === null) row.threadTasksUnread = true;
        else row.linked = withUnheldTasks(result.linked ?? [], open);
      }
      rows.push(row);
    }
    const text = formatWorkerDelegateAnswer(answer.worker, rows);
    // Nothing handed over (each refused): an error, the daemon's lines as they are.
    if (rows.every((row) => row.outcome === "refused")) {
      throw new CliError({ message: rows.length === 1 && rows[0]!.error?.trim() ? rows[0]!.error.trim() : text });
    }
    writeText(ctx.io, text, NL);
  },
);

export function registerWorkerDelegateCommand(parent: Command, runtimeOptions?: CommandRuntimeOptions): void {
  registerCliCommand(parent, workerDelegateCommand, runtimeOptions);
}
