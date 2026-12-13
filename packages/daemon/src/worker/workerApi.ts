// Worker v1, phase 2c: the daemon's answers to `raft worker` (shared
// daemonApiContract `worker*`), reached through the credential proxy as the
// caller's registration (agentCredentialProxy.ts). The parent's verbs (start,
// list, send, stop) act on its own Workers; a Worker's (report, end) on
// itself, by the registration's owner (the token used), never a header. The
// proxy's scope check (workerScope.ts) already refused a Worker's parent verbs.
//
// A refusal is a 403 with code `worker_scope_refused`, whose `error` the CLI
// prints after `Error: ` as it is (the texts are shared agentText/workerCli.ts).

import {
  formatWorkerDuration,
  workerEndUnpushedRefusal,
  hasWorthRememberingSection,
  noWorkerHoldsRefusal,
  WORKER_BRIEF_EMPTY,
  WORKER_END_DONE_NEEDS_SECTION,
  WORKER_END_EMPTY,
  WORKER_END_ONE_OF,
  WORKER_END_STOPPED_NEEDS_NAME,
  WORKER_END_WAITING_NEEDS_NAME,
  WORKER_MAX_EXPIRES_MS,
  WORKER_REPORT_EMPTY,
  WORKER_REPORT_KIND_MISSING,
  WORKER_REPORT_KINDS,
  WORKER_SCOPE_REFUSED_CODE,
  WORKER_BRIEF_MAX_BYTES,
  WORKER_RULE_MAX_BYTES,
  WORKER_TARGET_MISSING,
  WORKER_TEXT_MAX_BYTES,
  WORKER_SEND_ALL_NONE,
  WORKER_SEND_ONE_WAY,
  WORKER_SEND_TO_MAX,
  WORKER_SEND_TO_TOO_MANY,
  workerTextTooLong,
  workerTooLongRefusal,
  workerVerbUnknownText,
  parseRaftRefTarget,
  workerExpiresInRefusal,
  workerNoOutputAfterRefusal,
  WORKER_NO_OUTPUT_AFTER_MIN_MS,
  workerPersonHandle,
  workerReportKindRefusal,
  WORKER_FOLLOW_TARGET_MISSING,
  workerFollowCapText,
  workerFollowHeldText,
  workerFollowNotAppItemText,
  workerLabelOrNull,
  workerOneLine as one,
  type DaemonApiResponseByRoute,
  type WorkerReportKind,
} from "@botiverse/raft-shared";
import { workerRunsOn, type WorkerHost, type WorkerInfo, type WorkerSelfEnd } from "./workerHost";
import { WorkerStartFailed, WorkerStartRefused } from "./workerStartChecks";
import { objectName, parseAppItemTarget, sourceThreadName } from "./delegationTable";
import { parseWorkerName } from "./workerIdentity";
import { workerEndObjectNotHeldText, workerStopHoldsSeveralText, workerWaitingOnParentText } from "./workerText";

export interface WorkerApiRequest {
  /** The registration's owner: the agent id for the agent itself, a Worker key for a Worker. */
  owner: string;
  agentId: string;
  method: string;
  /** What follows `/internal/agent-api/worker/`. */
  verb: string;
  query: URLSearchParams;
  body: Record<string, unknown>;
}

export interface WorkerApiAnswer {
  status: number;
  body: Record<string, unknown>;
}

/** `start` of a task without its record: the CLI reads it (`tasks/view`) and starts again. */
export const WORKER_TASK_RECORD_NEEDED = "worker_task_record_needed";

const refused = (text: string, status = 403): WorkerApiAnswer => ({ status, body: { error: text, code: WORKER_SCOPE_REFUSED_CODE } });
const ok = <T extends Record<string, unknown>>(body: T): WorkerApiAnswer => ({ status: 200, body });

/** #22: the conversations a Worker holds in full, as its copy shows them (`object` is only the last one shown). */
function fullObjects(info: WorkerInfo): string[] {
  return info.holdings.flatMap((holding) => (holding.mode === "full" ? [objectName(holding.object)] : []));
}

/** `objects` where it says more than `object` does (none, or several); with exactly one, today's answer. */
function objectsField(objects: readonly string[]): { objects?: string[] } {
  return objects.length === 1 ? {} : { objects: [...objects] };
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/** A parent running a Worker's verb (Sage); a Worker's parent verbs are refused by the proxy first. */
function onlyForWorkerText(verb: string): string {
  if (verb === "report") return "raft worker report is for a Worker, not for you.\nNext: to tell a Worker something, raft worker send <conversation or worker>.";
  if (verb === "end") return "raft worker end is for a Worker, not for you.\nNext: to take a conversation back, raft worker stop <conversation or worker>.";
  if (verb === "follow") return "raft worker follow is for a Worker, not for you: an app item's notices come to you unless one of your Workers follows it.\nNext: to see them, raft inbox check.";
  return `raft worker ${one(verb)} is for a Worker, not for you.`;
}

export async function handleWorkerApiRequest(host: WorkerHost, request: WorkerApiRequest): Promise<WorkerApiAnswer> {
  const isWorker = request.owner !== request.agentId;
  const verb = request.verb;
  if (verb === "report" || verb === "end" || verb === "follow") {
    if (request.method !== "POST") return { status: 405, body: { error: "method not allowed" } };
    if (!isWorker) return refused(onlyForWorkerText(verb));
    return verb === "report" ? report(host, request) : verb === "end" ? end(host, request) : follow(host, request);
  }
  if (isWorker) return refused(onlyForWorkerText(verb));
  switch (verb) {
    case "start":
      return request.method === "POST" ? start(host, request) : { status: 405, body: { error: "method not allowed" } };
    case "list":
      return list(host, request);
    case "runtimes":
      return await runtimes(host, request);
    case "send":
      return request.method === "POST" ? send(host, request) : { status: 405, body: { error: "method not allowed" } };
    // #37: `raft worker send --all / --to`, one message to several Workers.
    case "broadcast":
      return request.method === "POST" ? broadcast(host, request) : { status: 405, body: { error: "method not allowed" } };
    case "stop":
      return request.method === "POST" ? stop(host, request) : { status: 405, body: { error: "method not allowed" } };
    // #22 (docs/contracts/worker-holdings.md): conversations for a running Worker, and back.
    case "delegate":
      return request.method === "POST" ? delegate(host, request) : { status: 405, body: { error: "method not allowed" } };
    case "undelegate":
      return request.method === "POST" ? undelegate(host, request) : { status: 405, body: { error: "method not allowed" } };
    default:
      return { status: 404, body: { error: workerVerbUnknownText(one(verb)) } };
  }
}

async function start(host: WorkerHost, request: WorkerApiRequest): Promise<WorkerApiAnswer> {
  const body = request.body;
  const target = text(body.target).trim();
  // #22: a start without a target holds no conversation (the host's gate: only when both sides read holdings).
  // A blank one given is refused as before.
  if (!target && body.target !== undefined) return refused(WORKER_TARGET_MISSING, 400);
  const brief = text(body.brief);
  if (!brief.trim()) return refused(WORKER_BRIEF_EMPTY, 400);
  if (workerTextTooLong(brief, WORKER_BRIEF_MAX_BYTES)) return refused(workerTooLongRefusal("brief", WORKER_BRIEF_MAX_BYTES), 413);
  if (typeof body.rule === "string" && workerTextTooLong(body.rule, WORKER_RULE_MAX_BYTES)) return refused(workerTooLongRefusal("rule", WORKER_RULE_MAX_BYTES), 413);
  // A task's source message is in its record, which the CLI reads only now: a Worker's start is refused
  // before this (by the proxy), so it is never told about a task it cannot read.
  if (parseRaftRefTarget(target)?.kind === "task" && body.taskSourceMessageId === undefined) {
    return { status: 428, body: { error: "The task's record is needed: give its source message.", code: WORKER_TASK_RECORD_NEEDED } };
  }
  const expiresInMs = body.expiresInMs;
  if (expiresInMs !== undefined && (typeof expiresInMs !== "number" || !Number.isInteger(expiresInMs) || expiresInMs <= 0 || expiresInMs > WORKER_MAX_EXPIRES_MS)) {
    return refused(workerExpiresInRefusal(one(typeof expiresInMs === "number" ? formatWorkerDuration(expiresInMs) : String(expiresInMs))), 400);
  }
  // `--no-output-after` (the CLI checked it; a caller that did not is told the same): 0 (off), or 5m to 24h.
  const noOutputAfterMs = body.noOutputAfterMs;
  if (noOutputAfterMs !== undefined && (typeof noOutputAfterMs !== "number" || !Number.isInteger(noOutputAfterMs) || noOutputAfterMs < 0 || noOutputAfterMs > WORKER_MAX_EXPIRES_MS || (noOutputAfterMs > 0 && noOutputAfterMs < WORKER_NO_OUTPUT_AFTER_MIN_MS))) {
    const given = typeof noOutputAfterMs === "number" && Number.isFinite(noOutputAfterMs) && noOutputAfterMs > 0 ? formatWorkerDuration(noOutputAfterMs) : String(noOutputAfterMs);
    const short = typeof noOutputAfterMs === "number" && Number.isInteger(noOutputAfterMs) && noOutputAfterMs > 0 && noOutputAfterMs < WORKER_NO_OUTPUT_AFTER_MIN_MS;
    // The target is given as it came: the builder repeats a flag in its command only when it is one plain line
    // (shared plainFlags), so a target with a line break leaves the command without `--target`, never folded into it
    // (packages/cli/AGENTS.md, "A target with a line break is `?`").
    return refused(workerNoOutputAfterRefusal(one(given), short ? "short" : "invalid", target ? { target } : {}), 400);
  }
  const source = body.taskSourceMessageId;
  // A retry of a start that timed out (the same workerId, sequential or concurrent): the host answers with the
  // Worker that start made and holds the object, read below as it is now; a different id is refused as delegated.
  try {
    const name = await host.startWorker({
      parentAgentId: request.agentId,
      brief,
      ...(target ? { object: { target, ...(source !== undefined ? { taskSourceMessageId: typeof source === "string" ? source : null } : {}) } } : {}),
      rule: typeof body.rule === "string" ? body.rule : null,
      ...(typeof expiresInMs === "number" ? { expiresInMs } : {}),
      ...(typeof noOutputAfterMs === "number" ? { noOutputAfterMs } : {}),
      taskTitle: typeof body.taskTitle === "string" ? body.taskTitle : null,
      ...(typeof body.workerId === "string" && body.workerId ? { workerId: body.workerId } : {}),
      ...(typeof body.model === "string" && body.model.trim() ? { model: body.model.trim() } : {}),
      ...(typeof body.reasoningEffort === "string" && body.reasoningEffort.trim() ? { reasoningEffort: body.reasoningEffort.trim() } : {}),
      ...(typeof body.runtime === "string" && body.runtime.trim() ? { runtime: body.runtime.trim() } : {}),
      ...(Array.isArray(body.also) ? { also: body.also.filter((each): each is string => typeof each === "string") } : {}),
      ...(typeof body.cwd === "string" ? { cwd: body.cwd } : {}),
      ...(typeof body.label === "string" ? { label: body.label } : {}),
    });
    const info = host.listWorkers(request.agentId).find((worker) => worker.name === name);
    const first = info?.holdings.find((holding) => holding.mode === "full");
    const firstObject = first?.mode === "full" ? first.object : null;
    const sourceThread = firstObject ? sourceThreadName(firstObject) : null;
    const sharesSourceWith = sourceThread ? host.sharingSourceWith(request.agentId, name) : [];
    // What it runs on: the CLI tells an older daemon (no `runtime`), which ignored --model and --effort, by its absence.
    return ok({
      worker: name,
      // #22: a start without a target: no `object`, `objects: []`.
      ...(target ? { object: firstObject ? objectName(firstObject) : target } : { objects: [] }),
      ...(sourceThread ? { sourceThread } : {}),
      ...(sharesSourceWith.length > 0 ? { sharesSourceWith } : {}),
      ...(info ? { runtime: info.runtimeId, model: info.model, reasoningEffort: info.reasoningEffort, sameAsYours: info.sameAsParent } : {}),
      // Said back when asked, so the CLI tells an older daemon (which ignores --also) by its absence.
      ...(Array.isArray(body.also) ? { also: info?.also ?? [] } : {}),
      // Said back when given (as the daemon keeps it), so the CLI tells an older daemon (which ignores it) by its absence.
      ...(typeof noOutputAfterMs === "number" ? { noOutputAfterMs } : {}),
      // #40: said back when given (its real path), so the CLI tells an older daemon (which ignores --cwd) by its absence.
      ...(typeof body.cwd === "string" && info?.cwd ? { cwd: info.cwd, ...(info.cwdNoCommit ? { cwdNoCommit: true } : {}) } : {}),
      // #40: said back as kept (folded), so the CLI tells an older daemon (which ignores --name) by its absence.
      ...(typeof body.label === "string" && info?.label ? { label: info.label } : {}),
    } satisfies DaemonApiResponseByRoute["workerStart"]);
  } catch (error) {
    if (error instanceof WorkerStartRefused) {
      // Counted: how many agents wanted a Worker and were held back, and why.
      host.noteStartRefused(request.agentId, error.code, !target ? "none" : parseRaftRefTarget(target)?.kind === "task" ? "task" : "thread");
      const status = error.code === "object_delegated" ? 409
        : error.code === "holdings_upgrade_required" ? 409
        : error.code === "worker_model_unknown" || error.code === "worker_effort_unknown" || error.code === "worker_choice_pinned" || error.code === "worker_runtime_unknown" || error.code === "worker_also_refused" || error.code === "worker_cwd_refused" || error.code === "worker_label_refused" ? 400
        : 403;
      return refused(error.message, status);
    }
    if (error instanceof WorkerStartFailed) return refused(error.message, 502);
    throw error;
  }
}

function row(host: WorkerHost, info: WorkerInfo, now: number, steps = false): DaemonApiResponseByRoute["workerList"]["workers"][number] {
  const progress = host.progressOf(info.parentAgentId, info.name);
  // What the daemon saw it do (Worker observability); its last steps only for a list filtered to it.
  const observed = host.observedOf(info.key, { steps });
  const at = progress ? Date.parse(progress.createdAt) : Number.NaN;
  const objects = fullObjects(info);
  return {
    // #22: `object` its first conversation (absent when it holds none), `objects` all of them.
    ...(objects[0] ? { object: objects[0] } : {}),
    ...objectsField(objects),
    worker: info.name,
    doing: info.doing,
    forMs: Math.max(0, now - info.since),
    rule: info.rule,
    waitingFor: info.waitingFor,
    progress: progress ? { text: progress.text, ageMs: Number.isNaN(at) ? 0 : Math.max(0, now - at) } : null,
    runtime: info.runtimeId,
    model: info.model,
    reasoningEffort: workerRunsOn(info).effort ?? null,
    sameAsYours: info.sameAsParent,
    follows: host.followsOf(info.parentAgentId, info.name),
    ...(info.also.length > 0 ? { also: info.also } : {}),
    ...(info.label ? { label: info.label } : {}),
    ...(observed ? { observed } : {}),
  };
}

async function runtimes(host: WorkerHost, request: WorkerApiRequest): Promise<WorkerApiAnswer> {
  try {
    return ok((await host.workerRuntimes(request.agentId)) satisfies DaemonApiResponseByRoute["workerRuntimes"]);
  } catch (error) {
    if (error instanceof WorkerStartRefused) return refused(error.message);
    throw error;
  }
}

function list(host: WorkerHost, request: WorkerApiRequest): WorkerApiAnswer {
  const filter = (request.query.get("filter") ?? "").trim();
  const now = Date.now();
  const workers = filter
    ? host.findWorkers(request.agentId, filter)
    : host.listWorkers(request.agentId);
  // Filtered to one Worker: its last steps too (the plain list stays one line per Worker).
  const steps = Boolean(filter) && workers.length === 1;
  return ok({ workers: workers.map((info) => row(host, info, now, steps)), computer: host.observedComputer() } satisfies DaemonApiResponseByRoute["workerList"]);
}

async function send(host: WorkerHost, request: WorkerApiRequest): Promise<WorkerApiAnswer> {
  const to = text(request.body.to).trim();
  const message = text(request.body.text);
  if (!message.trim()) return refused("The message is empty. Write it on stdin.", 400);
  if (workerTextTooLong(message, WORKER_TEXT_MAX_BYTES)) return refused(workerTooLongRefusal("message", WORKER_TEXT_MAX_BYTES), 413);
  const info = host.findWorker(request.agentId, to);
  const landed = info ? await host.sendFromParent(request.agentId, info.name, message, { interrupt: request.body.interrupt === true }) : null;
  if (!info || !landed) return refused(noWorkerHoldsRefusal(one(to)), 404);
  const objects = fullObjects(info);
  return ok({ worker: info.name, ...(objects[0] ? { object: objects[0] } : {}), landed } satisfies DaemonApiResponseByRoute["workerSend"]);
}

/**
 * #37: the same text to several of the parent's Workers, each as a single
 * send reaches it (into its turn where its runtime allows, else queued; never
 * interrupting), marked as sent to them all at once. `all`: every live Worker,
 * starting ones too, in order of start. `to`: names or conversations, in the
 * order given; a Worker named twice gets it once. One row per recipient.
 */
async function broadcast(host: WorkerHost, request: WorkerApiRequest): Promise<WorkerApiAnswer> {
  const message = text(request.body.text);
  const all = request.body.all === true;
  const to = Array.isArray(request.body.to) ? request.body.to.map((each) => text(each).trim()).filter(Boolean) : [];
  if (all === (to.length > 0)) return refused(WORKER_SEND_ONE_WAY, 400);
  if (to.length > WORKER_SEND_TO_MAX) return refused(WORKER_SEND_TO_TOO_MANY, 400);
  if (!message.trim()) return refused("The message is empty. Write it on stdin.", 400);
  if (workerTextTooLong(message, WORKER_TEXT_MAX_BYTES)) return refused(workerTooLongRefusal("message", WORKER_TEXT_MAX_BYTES), 413);
  const named: Array<{ to: string; info: WorkerInfo | null }> = all
    ? host.listWorkers(request.agentId).map((info) => ({ to: info.name, info }))
    : to.map((each) => ({ to: each, info: host.findWorker(request.agentId, each) }));
  if (all && named.length === 0) return refused(WORKER_SEND_ALL_NONE, 404);
  const seen = new Set<string>();
  const recipients = named.filter((entry) => {
    if (!entry.info) return true;
    if (seen.has(entry.info.name)) return false;
    seen.add(entry.info.name);
    return true;
  });
  const count = recipients.filter((entry) => entry.info).length;
  const results: DaemonApiResponseByRoute["workerBroadcast"]["results"] = [];
  for (const { to: given, info } of recipients) {
    if (!info) {
      results.push({ to: given, refused: "no_worker" });
      continue;
    }
    const objects = fullObjects(info);
    const row = { to: given, worker: info.name, ...(objects[0] ? { object: objects[0] } : {}) };
    const landed = await host.sendFromParent(request.agentId, info.name, message, { broadcast: count });
    // `interrupted` is only ever an answer to --interrupt, which a broadcast never asks for.
    results.push(landed && landed !== "interrupted" ? { ...row, landed } : { ...row, refused: "ending" });
  }
  const sent = results.filter((row) => row.landed).length;
  host.traceParentBroadcast(request.agentId, { all, recipients_count: results.length, sent_count: sent, refused_count: results.length - sent, bytes: Buffer.byteLength(message) });
  return ok({ results } satisfies DaemonApiResponseByRoute["workerBroadcast"]);
}

async function stop(host: WorkerHost, request: WorkerApiRequest): Promise<WorkerApiAnswer> {
  const to = text(request.body.to).trim();
  const info = host.findWorker(request.agentId, to);
  if (!info) return refused(noWorkerHoldsRefusal(one(to)), 404);
  const name = parseWorkerName(info.name)!;
  // Design §10.2: a conversation of a Worker that holds several names one of them; both steps are said.
  const held = fullObjects(info);
  if (held.length > 1 && parseWorkerName(to.toLowerCase()) !== name && to.toLowerCase() !== info.label) return refused(workerStopHoldsSeveralText(name, to, held), 409);
  // Its end is waited for (at most 10 s): a working directory kept because it held work is named in the answer.
  const ended = await host.stopWorkerAndWait(request.agentId, name, typeof request.body.reason === "string" ? request.body.reason : null);
  return ok({
    worker: info.name,
    // #22: what came back with it (`objects`); `object` its first, absent when it held none.
    ...(held[0] ? { object: held[0] } : {}),
    ...objectsField(held),
    handedBack: ended?.unfinished.length ?? 0,
    reads: (ended?.handBackReads ?? []).map((read) => ({ target: read.target, kind: read.kind, afterSeq: read.afterSeq })),
    ...(ended?.kept ? { kept: ended.kept } : {}),
  } satisfies DaemonApiResponseByRoute["workerStop"]);
}

/** A Worker given to delegate / undelegate: its id, or (#40) its name of the parent's, as a live Worker's id. */
function workerNameOf(host: WorkerHost, agentId: string, given: string) {
  const name = parseWorkerName(given.toLowerCase());
  if (name) return name;
  // Only something that can be a name asks the host (anything else is no Worker's).
  const label = workerLabelOrNull(given.trim().toLowerCase());
  if (!label) return null;
  const labelled = host.listWorkers(agentId).find((worker) => worker.label === label);
  return labelled ? parseWorkerName(labelled.name) : null;
}

/** The targets of a delegate / undelegate body: 1 to 16 non-empty strings, as given. */
function targetsOf(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > 16) return null;
  const targets = value.filter((each): each is string => typeof each === "string" && each.trim().length > 0 && each.length <= 300).map((each) => each.trim());
  return targets.length === value.length ? targets : null;
}

const TARGETS_REFUSED = "Give 1 to 16 conversations to hand over or take back.";

function delegate(host: WorkerHost, request: WorkerApiRequest): WorkerApiAnswer {
  const body = request.body;
  const to = text(body.worker).trim();
  const targets = targetsOf(body.targets);
  if (!targets) return refused(TARGETS_REFUSED, 400);
  const note = typeof body.note === "string" ? body.note : null;
  if (note !== null && workerTextTooLong(note, WORKER_BRIEF_MAX_BYTES)) return refused(workerTooLongRefusal("text", WORKER_BRIEF_MAX_BYTES), 413);
  const name = workerNameOf(host, request.agentId, to);
  const tasks = Array.isArray(body.tasks)
    ? body.tasks.flatMap((task): Array<{ target: string; sourceMessageId: string | null; title?: string | null }> => {
      const each = task as { target?: unknown; sourceMessageId?: unknown; title?: unknown } | null;
      if (!each || typeof each.target !== "string" || (typeof each.sourceMessageId !== "string" && each.sourceMessageId !== null)) return [];
      return [{ target: each.target, sourceMessageId: each.sourceMessageId, ...(typeof each.title === "string" ? { title: each.title } : {}) }];
    })
    : [];
  const answer = name ? host.delegate({ parentAgentId: request.agentId, worker: name, targets, postOnly: body.postOnly === true, note, tasks }) : null;
  if (!answer) return refused(noWorkerHoldsRefusal(one(to)), 404);
  return ok(answer satisfies DaemonApiResponseByRoute["workerDelegate"]);
}

function undelegate(host: WorkerHost, request: WorkerApiRequest): WorkerApiAnswer {
  const to = text(request.body.worker).trim();
  const targets = targetsOf(request.body.targets);
  if (!targets) return refused(TARGETS_REFUSED, 400);
  const name = workerNameOf(host, request.agentId, to);
  const answer = name ? host.undelegate(request.agentId, name, targets) : null;
  if (!answer) return refused(noWorkerHoldsRefusal(one(to)), 404);
  return ok(answer satisfies DaemonApiResponseByRoute["workerUndelegate"]);
}

function report(host: WorkerHost, request: WorkerApiRequest): WorkerApiAnswer {
  const kind = text(request.body.kind).trim();
  if (!kind) return refused(WORKER_REPORT_KIND_MISSING, 400);
  if (!(WORKER_REPORT_KINDS as readonly string[]).includes(kind)) return refused(workerReportKindRefusal(one(kind)), 400);
  const message = text(request.body.text);
  if (!message.trim()) return refused(WORKER_REPORT_EMPTY, 400);
  if (workerTextTooLong(message, WORKER_TEXT_MAX_BYTES)) return refused(workerTooLongRefusal("report", WORKER_TEXT_MAX_BYTES), 413);
  const info = host.report(request.owner, kind as WorkerReportKind, message.trim());
  if (!info) return refused(host.endedText(request.owner));
  return ok({ parentHandle: info.parentHandle } satisfies DaemonApiResponseByRoute["workerReport"]);
}

async function end(host: WorkerHost, request: WorkerApiRequest): Promise<WorkerApiAnswer> {
  const how = text(request.body.how);
  const given = text(request.body.text);
  const message = given.trim();
  if (!message) return refused(WORKER_END_EMPTY, 400);
  // Measured as given (untrimmed), as send and report are.
  if (workerTextTooLong(given, WORKER_TEXT_MAX_BYTES)) return refused(workerTooLongRefusal("text", WORKER_TEXT_MAX_BYTES), 413);
  // #22 `--object`: give back only that one and keep running (never `--stopped-by`: a person's stop ends the Worker).
  const only = text(request.body.object).trim();
  if (only) return endOne(host, request, only, how, message);
  let info: WorkerInfo | null;
  let waitingOn: string | null = null;
  if (how === "done") {
    if (!hasWorthRememberingSection(message)) return refused(WORKER_END_DONE_NEEDS_SECTION, 400);
    // #30: commits not pushed and a note that does not name their branch: refused once, before anything ends,
    // so the Worker can still push them (if its brief says to) or name the path and branch in its note.
    const workState = await host.workStateOfWorker(request.owner);
    const unpushed = workState ? workerEndUnpushedRefusal(workState, message) : null;
    if (unpushed && host.firstUnpushedRefusal(request.owner)) return refused(unpushed, 409);
    info = host.endFromWorker(request.owner, { how: "done", text: message });
  } else if (how === "waiting_on" || how === "stopped_by") {
    const who = workerPersonHandle(text(request.body.who));
    if (!who) return refused(how === "waiting_on" ? WORKER_END_WAITING_NEEDS_NAME : WORKER_END_STOPPED_NEEDS_NAME, 400);
    // Waiting on its own parent ends nothing: the parent's answer comes as a message (decided here, whatever the CLI checked).
    const self = how === "waiting_on" ? host.workerOfKey(request.owner) : null;
    if (self && who.slice(1).toLowerCase() === self.parentHandle.replace(/^@/u, "").toLowerCase()) {
      return refused(workerWaitingOnParentText(fullObjects(self)[0] ?? self.object.target, self.parentHandle.replace(/^@/u, "")), 400);
    }
    info = host.endFromWorker(request.owner, { how, who, text: message });
    if (how === "waiting_on") waitingOn = who;
  } else {
    return refused(WORKER_END_ONE_OF, 400);
  }
  if (!info) return refused(host.endedText(request.owner));
  // What came back: every conversation it held (#22 follow-up: never the last one it showed, when it held none).
  const objects = fullObjects(info);
  return ok({ ...(objects[0] ? { object: objects[0] } : {}), ...objectsField(objects), parentHandle: info.parentHandle, waitingOn } satisfies DaemonApiResponseByRoute["workerEnd"]);
}

/** `raft worker end --object X --done | --waiting-on @x` (#22, design §3): that one comes back, the Worker keeps the rest. */
function endOne(host: WorkerHost, request: WorkerApiRequest, object: string, how: string, message: string): WorkerApiAnswer {
  const self = host.workerOfKey(request.owner);
  if (!self) return refused(host.endedText(request.owner));
  let end: WorkerSelfEnd;
  if (how === "done") {
    if (!hasWorthRememberingSection(message)) return refused(WORKER_END_DONE_NEEDS_SECTION, 400);
    end = { how: "done", text: message };
  } else if (how === "waiting_on") {
    const who = workerPersonHandle(text(request.body.who));
    if (!who) return refused(WORKER_END_WAITING_NEEDS_NAME, 400);
    if (who.slice(1).toLowerCase() === self.parentHandle.replace(/^@/u, "").toLowerCase()) return refused(workerWaitingOnParentText(object, self.parentHandle.replace(/^@/u, "")), 400);
    end = { how: "waiting_on", who, text: message };
  } else {
    return refused(WORKER_END_ONE_OF, 400);
  }
  const gaveBack = host.endObjectFromWorker(request.owner, object, end);
  if (!gaveBack) return refused(host.endedText(request.owner));
  if (!gaveBack.ok) return "refused" in gaveBack ? refused(gaveBack.refused, 409) : refused(workerEndObjectNotHeldText(object, gaveBack.held), 404);
  return ok({ object: gaveBack.object, objects: gaveBack.keeps, kept: true, parentHandle: self.parentHandle, waitingOn: end.how === "waiting_on" ? end.who : null } satisfies DaemonApiResponseByRoute["workerEnd"]);
}

function follow(host: WorkerHost, request: WorkerApiRequest): WorkerApiAnswer {
  const given = text(request.body.target).trim();
  if (!given) return refused(WORKER_FOLLOW_TARGET_MISSING, 400);
  const item = parseAppItemTarget(given);
  if (!item) return refused(workerFollowNotAppItemText(one(given)), 400);
  const followed = host.follow(request.owner, item);
  if (!followed || (!followed.claim.ok && followed.claim.reason === "no_delegation")) return refused(host.endedText(request.owner));
  const { info, claim } = followed;
  if (!claim.ok) {
    return claim.reason === "held"
      ? refused(workerFollowHeldText(one(item), one(claim.holder), one(claim.heldObject), one(info.parentHandle)), 409)
      : refused(workerFollowCapText(one(info.parentHandle)), 409);
  }
  const objects = fullObjects(info);
  return ok({ target: item, ...(objects[0] ? { object: objects[0] } : {}), already: claim.already } satisfies DaemonApiResponseByRoute["workerFollow"]);
}
