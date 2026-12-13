// `raft worker start [--target <conversation>] [--brief-file <file>] [--rule <text>] [--expires-in <dur>] [--no-output-after <dur>] [--model <id>] [--effort <level>] [--also <conversation>]... [--cwd <dir>]`
// -> (--model or --effort: GET /internal/agent-api/worker/runtimes, the probe that this daemon can choose them)
// -> (a task: GET /internal/agent-api/tasks/view for its source message and title)
// -> POST /internal/agent-api/worker/start

import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";

import type { Command } from "commander";
import { parseRaftRefTarget } from "@botiverse/raft-shared/src/agentCliSurface";
import {
  parseWorkerExpiresIn,
  parseWorkerNoOutputAfter,
  workerNoOutputAfterRefusal,
  WORKER_BRIEF_MAX_BYTES,
  WORKER_RULE_MAX_BYTES,
  workerTextTooLong,
  workerTooLongRefusal,
  WORKER_BRIEF_EMPTY,
  WORKER_TARGET_MISSING,
  workerExpiresInRefusal,
  workerChoiceIgnoredRefusal,
  workerDaemonTooOldRefusal,
  workerRuntimeDaemonTooOldRefusal,
  workerRuntimeIgnoredRefusal,
  workerAlsoDaemonTooOldRefusal,
  workerCwdDaemonTooOldRefusal,
  workerLabelRefusal,
  parseWorkerLabel,
  workerHoldingsUpgradeRefusal,
} from "@botiverse/raft-shared/src/agentText/workerCli";

import { createAgentApiSurfaceClient } from "../../agentApiPath";
import { apiFailureError } from "../../core/apiFailure";
import { defineCommand, registerCliCommand } from "../../core/command";
import type { CommandContext, CommandRuntimeOptions } from "../../core/context";
import { CliError } from "../../core/errors";
import { NL, writeText } from "../../core/renderer";
import { daemonLacksWorkerVerb, openWorkerApi, readWorkerStdin, workerAnswer } from "./_client";
import { formatWorkerLabelIgnored, formatWorkerNoOutputAfterIgnored, formatWorkerStarted, formatWorkerStartedWithoutConversation } from "./_format";
import { WORKER_START_DESCRIPTION, WORKER_START_HELP } from "./_help";

/** The daemon's answer to a task's start without its record (worker/workerApi.ts): read it and start again. */
const TASK_RECORD_NEEDED = "worker_task_record_needed";

interface StartOptions {
  target?: string;
  briefFile?: string;
  rule?: string;
  expiresIn?: string;
  /** `--no-output-after <dur>`: Commander reads a `--no-` flag as the negation of `output-after`, so it lands here, and is `true` when not given. */
  outputAfter?: string | boolean;
  model?: string;
  effort?: string;
  runtime?: string;
  also?: string[];
  cwd?: string;
  name?: string;
}

const collect = (value: string, previous: string[] = []): string[] => [...previous, value];

/** A task target's source message and title, from its record (the Server's usual answer when there is no such task). */
export async function taskRecord(ctx: CommandContext, target: string): Promise<{ taskSourceMessageId: string | null; taskTitle: string | null } | null> {
  const ref = parseRaftRefTarget(target);
  if (ref?.kind !== "task") return null;
  const channel = ref.channelName !== undefined ? `#${ref.channelName}` : ref.peerName !== undefined ? `dm:@${ref.peerName}` : null;
  if (!channel) return null;
  const agentApi = createAgentApiSurfaceClient(ctx.createApiClient(ctx.loadAgentContext()));
  const res = await agentApi.tasks.view({ channel, task_number: ref.taskNumber, limit: "1" });
  if (!res.ok || !res.data) throw apiFailureError(res, undefined);
  const task = res.data.task as { sourceMessageId?: string | null; title?: string | null };
  return { taskSourceMessageId: task.sourceMessageId ?? null, taskTitle: task.title ?? null };
}

export const workerStartCommand = defineCommand(
  {
    name: "start",
    description: WORKER_START_DESCRIPTION,
    help: WORKER_START_HELP,
    options: [
      { flags: "--target <conversation>", description: "A thread or a task conversation; without it, the Worker starts with none" },
      { flags: "--brief-file <file>", description: "The brief (else stdin)" },
      { flags: "--rule <text>", description: "Which of your dispatch rules you followed" },
      { flags: "--expires-in <duration>", description: "When to take it back, e.g. 90m or 4h" },
      { flags: "--no-output-after <dur>", description: "Tell you once when its running turn goes this long without output, e.g. 30m; off: never" },
      { flags: "--model <id>", description: "Another model of your own runtime; without it, yours" },
      { flags: "--effort <level>", description: "Another reasoning effort; without it, yours" },
      { flags: "--runtime <id>", description: "Another runtime this Computer has turned on for Workers (raft worker runtimes); without it, yours" },
      { flags: "--also <conversation>", description: "Another conversation the Worker may post in (repeat, at most 5); it stays yours", parse: collect },
      { flags: "--cwd <dir>", description: "Start the Worker's runtime and shell in this directory; it must exist" },
      { flags: "--name <label>", description: "A name of yours shown next to its id, e.g. reviewer" },
    ],
  },
  async (ctx, opts: StartOptions = {}) => {
    // #22: no --target starts a Worker with no conversation (handed some later with `raft worker delegate`); a blank one is refused.
    const target = opts.target?.trim() || undefined;
    if (opts.target !== undefined && !target) throw new CliError({ message: WORKER_TARGET_MISSING });
    let expiresInMs: number | undefined;
    if (opts.expiresIn !== undefined) {
      const parsed = parseWorkerExpiresIn(opts.expiresIn);
      if (parsed === null) throw new CliError({ message: workerExpiresInRefusal(opts.expiresIn) });
      expiresInMs = parsed;
    }
    // --no-output-after: refused before anything starts (under 5m, or not a duration), with the start to run instead.
    let noOutputAfterMs: number | undefined;
    const noOutputAfter = typeof opts.outputAfter === "string" ? opts.outputAfter : undefined;
    if (noOutputAfter !== undefined) {
      const parsed = parseWorkerNoOutputAfter(noOutputAfter);
      if ("refused" in parsed) {
        throw new CliError({ message: workerNoOutputAfterRefusal(noOutputAfter, parsed.refused, { target, briefFile: opts.briefFile, runtime: opts.runtime, model: opts.model, effort: opts.effort, rule: opts.rule, expiresIn: opts.expiresIn }) });
      }
      noOutputAfterMs = parsed.ms;
    }
    const rule = opts.rule?.trim();
    if (rule && workerTextTooLong(rule, WORKER_RULE_MAX_BYTES)) throw new CliError({ message: workerTooLongRefusal("rule", WORKER_RULE_MAX_BYTES) });
    const brief = opts.briefFile !== undefined ? await readFile(opts.briefFile, "utf8") : await readWorkerStdin(ctx);
    if (!brief.trim()) throw new CliError({ message: WORKER_BRIEF_EMPTY });
    if (workerTextTooLong(brief, WORKER_BRIEF_MAX_BYTES)) throw new CliError({ message: workerTooLongRefusal("brief", WORKER_BRIEF_MAX_BYTES) });
    // `--model default` (any case) is Raft's name for no model: as without --model (the daemon reads it so too).
    const model = opts.model?.trim() && opts.model.trim().toLowerCase() !== "default" ? opts.model.trim() : undefined;
    const effort = opts.effort?.trim() || undefined;
    const runtime = opts.runtime?.trim() || undefined;
    const also = (opts.also ?? []).map((each) => each.trim()).filter(Boolean);
    // #40 --cwd: a relative path is the caller's, resolved against its own shell; the daemon checks it and says back its real path.
    const cwd = opts.cwd !== undefined && opts.cwd.trim() ? path.resolve(opts.cwd.trim()) : undefined;
    // #40 --name: upper case folded; refused before anything starts (the daemon checks it again, and that it is free).
    let label: string | undefined;
    if (opts.name !== undefined) {
      const parsed = parseWorkerLabel(opts.name);
      if (!parsed.ok) throw new CliError({ message: workerLabelRefusal(parsed.reason) });
      label = parsed.label;
    }
    const api = openWorkerApi(ctx);
    if (model !== undefined || effort !== undefined || runtime !== undefined) {
      // Asked before anything starts: an older daemon has no such route and would start the Worker on the caller's own model.
      // Any other 404 is a daemon with no Worker routes at all: workerAnswer says Workers are not on.
      const probe = await api.runtimes();
      if (daemonLacksWorkerVerb(probe, "runtimes")) throw new CliError({ message: runtime !== undefined ? workerRuntimeDaemonTooOldRefusal() : workerDaemonTooOldRefusal() });
      const listing = workerAnswer(probe);
      // --runtime: a daemon that cannot start a Worker on another runtime says no runtime's state; it would ignore --runtime.
      if (runtime !== undefined && !listing.runtimes.some((row) => row.state !== undefined)) throw new CliError({ message: workerRuntimeDaemonTooOldRefusal() });
    }
    // The same target, brief, runtime, model and effort again (a retry after a timeout) is the same Worker, not a second delegation.
    const idParts = [target ?? "", brief, ...(model !== undefined || effort !== undefined ? [model ?? "", effort ?? ""] : []), ...(runtime !== undefined ? [`runtime:${runtime}`] : []), ...also.map((each) => `also:${each}`), ...(cwd !== undefined ? [`cwd:${cwd}`] : []), ...(label !== undefined ? [`name:${label}`] : [])];
    const body = {
      ...(target !== undefined ? { target } : {}),
      brief,
      ...(rule ? { rule } : {}),
      ...(expiresInMs !== undefined ? { expiresInMs } : {}),
      ...(noOutputAfterMs !== undefined ? { noOutputAfterMs } : {}),
      ...(model !== undefined ? { model } : {}),
      ...(effort !== undefined ? { reasoningEffort: effort } : {}),
      ...(runtime !== undefined ? { runtime } : {}),
      ...(also.length > 0 ? { also } : {}),
      ...(cwd !== undefined ? { cwd } : {}),
      ...(label !== undefined ? { label } : {}),
      workerId: createHash("sha256").update(idParts.join("\0")).digest("hex").slice(0, 32),
    };
    // Start first: a Worker is refused here, before it reads a task it may not; a task's record only when asked.
    let res = await api.start(body);
    // A daemon before #22 part 6 needs a target, and says so with today's text: it can't start one with none.
    // refusal-ok: the local daemon's API, not the Raft Server; an older daemon has no code to send, its own text is the signal.
    if (target === undefined && !res.ok && res.status === 400 && res.error === WORKER_TARGET_MISSING) {
      throw new CliError({ message: workerHoldingsUpgradeRefusal({ upgrade: "daemon", action: "start_empty" }) });
    }
    if (target !== undefined && !res.ok && res.errorCode === TASK_RECORD_NEEDED) {
      const task = await taskRecord(ctx, target);
      res = await api.start({ ...body, ...(task ?? { taskSourceMessageId: null }) });
    }
    const started = workerAnswer(res);
    // --runtime: a start that runs on another runtime than asked is stopped, and nothing is claimed.
    if (runtime !== undefined && started.runtime !== runtime) {
      const stopped = workerAnswer(await api.stop({ to: started.worker }));
      throw new CliError({ message: workerRuntimeIgnoredRefusal({ worker: started.worker, object: started.object ?? "", runtime, ranOn: started.runtime ?? null, handedBack: stopped.handedBack, reads: stopped.reads }) });
    }
    // --also: a daemon that does not say it back ignored it; that Worker could not post there, so it is stopped.
    if (also.length > 0 && started.also === undefined) {
      const stopped = workerAnswer(await api.stop({ to: started.worker }));
      throw new CliError({ message: workerAlsoDaemonTooOldRefusal({ worker: started.worker, object: started.object ?? "", handedBack: stopped.handedBack }) });
    }
    // --cwd: a daemon that does not say it back ignored it; that Worker started in the wrong place, so it is stopped.
    if (cwd !== undefined && started.cwd === undefined) {
      workerAnswer(await api.stop({ to: started.worker }));
      throw new CliError({ message: workerCwdDaemonTooOldRefusal({ worker: started.worker, object: started.object ?? "" }) });
    }
    // The second guard: a start that does not say what it runs on did not choose; that Worker is stopped, and nothing is claimed.
    if ((model !== undefined || effort !== undefined) && (started.runtime === undefined || (model !== undefined && started.model !== model))) {
      // A stop that failed is said as it is: the Worker may still hold the conversation.
      const stopped = workerAnswer(await api.stop({ to: started.worker }));
      throw new CliError({ message: workerChoiceIgnoredRefusal({ worker: started.worker, object: started.object ?? "", handedBack: stopped.handedBack, reads: stopped.reads }) });
    }
    const runsOn = started.runtime !== undefined
      ? { runtime: started.runtime, model: started.model ?? null, effort: effort !== undefined ? (started.reasoningEffort ?? null) : null, sameAsYours: started.sameAsYours === true }
      : null;
    if (!started.object) writeText(ctx.io, formatWorkerStartedWithoutConversation(started.worker, runsOn, started.also, started.cwd, started.cwdNoCommit, started.label), NL);
    else writeText(ctx.io, formatWorkerStarted(started.object, started.worker, started.sourceThread, runsOn, started.sharesSourceWith, started.also, started.cwd, started.cwdNoCommit, started.label), NL);
    // --no-output-after: a daemon that does not say it back ignored it; the Worker runs, and the caller is told it will hear nothing.
    if (noOutputAfterMs !== undefined && started.noOutputAfterMs === undefined) writeText(ctx.io, formatWorkerNoOutputAfterIgnored(), NL);
    // --name: a daemon that does not say it back ignored it; the Worker runs without one, and the caller is told so.
    if (label !== undefined && started.label === undefined) writeText(ctx.io, formatWorkerLabelIgnored(started.worker), NL);
  },
);

export function registerWorkerStartCommand(parent: Command, runtimeOptions?: CommandRuntimeOptions): void {
  registerCliCommand(parent, workerStartCommand, runtimeOptions);
}
