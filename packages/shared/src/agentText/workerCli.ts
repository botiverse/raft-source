// Worker v1, phase 2c: what the `raft worker` commands print (results and
// refusals; their --help is the CLI's own, commands/worker/_help.ts), the items a Worker's report and end write to its
// parent's inbox, the Worker's first input (the frame), and the parent's
// system prompt section. Verbatim from the reviewed surfaces page
// (drafts/worker-v1-surfaces, page v16, Sage's review) with only the
// object, the handles, the Worker's name, counts and times substituted. Sage
// diffs these strings against the page: change them only with the page.
//
// Every command in them is built with RAFT_HINTS and formatHint
// (agentOps/hint.ts; hint.test.ts forbids hand-written ones), printing the
// same bytes the page has.
//
// Text the page does not give (marked "not on the page") is the smallest
// wording that fits beside it, and is listed for Sage in the phase report.

import { foldAgentOneLineText, indentAgentBodyContinuationLines } from "../agentMessageText";
import { formatHint, RAFT_HINTS } from "../agentOps/hint";
import type { DaemonApiResponseByRoute } from "../daemonApiContract";
import { parseRaftRefTarget } from "../raftRefs";

/** A `raft worker` (or other) command as the texts print it (agentOps/hint.ts). */
const cmd = formatHint;
const H = RAFT_HINTS;
import { workerHandedBackClause, workerStopHandBackText, type WorkerHandBackRead, type WorkerInboxItemText } from "./workers";

// ── raft worker start ──

/**
 * What a Worker runs on, as the receipt and `raft worker list` say it (not on
 * the page): `claude / claude-opus-5-5 (same as yours)`, `claude /
 * claude-sonnet-5-5, effort low`. `model` null: the runtime's own default.
 */
export interface WorkerRunsOn {
  runtime: string;
  model: string | null;
  /** Shown when the start chose it. */
  effort?: string | null;
  sameAsYours?: boolean;
}

export function formatWorkerRunsOn(on: WorkerRunsOn): string {
  return `${on.runtime} / ${on.model ?? "its default model"}${on.effort ? `, effort ${on.effort}` : ""}${on.sameAsYours ? " (same as yours)" : ""}`;
}

/** Another Worker of the same parent on a task from the same message (they share its source thread). */
export interface WorkerSharingSource {
  worker: string;
  object: string;
}

/** `w1 (#eng:#7)`, `w1 (#eng:#7) and w2 (#eng:#9)`, `w1 (#eng:#7), w2 (#eng:#9) and w3 (#eng:#10)`. */
export function formatWorkerSharers(sharers: readonly WorkerSharingSource[]): string {
  const each = sharers.map((sharer) => `${sharer.worker} (${sharer.object})`);
  return each.length <= 1 ? (each[0] ?? "") : `${each.slice(0, -1).join(", ")} and ${each[each.length - 1]}`;
}

/**
 * `sourceThread`: a task's thread it was asked in, which stays the parent's.
 * `runsOn` (not on the page): what it runs on; absent from an older daemon.
 * `sharedWith`: the parent's other Workers on tasks from the same message (Tenny's review): both may post in that thread.
 */
export function formatWorkerStarted(object: string, worker: string, sourceThread?: string | null, runsOn?: WorkerRunsOn | null, sharedWith?: readonly WorkerSharingSource[] | null): string {
  return `${object} is with ${worker} now${runsOn ? `, on ${formatWorkerRunsOn(runsOn)}` : ""}. Its messages go to ${worker}, not to you, until ${worker} ends or you stop it.`
    + (sourceThread ? ` ${sourceThread}, where it was asked, stays with you: its new messages come to you.` : "")
    + (sourceThread && sharedWith && sharedWith.length > 0
      ? ` ${formatWorkerSharers(sharedWith)} may post there too, on ${sharedWith.length === 1 ? "a task" : "tasks"} from the same message.`
      : "");
}

/** `raft worker start --also`: the line after the start's, naming where else it may post. */
export function formatWorkerAlsoGranted(also: readonly string[]): string {
  return `It may also post in ${also.join(", ")}: posting only; they stay yours, and its posts there are listed when it ends.`;
}

/** `--also` on a daemon that ignored it: the Worker it started was stopped. */
export function workerAlsoDaemonTooOldRefusal(input: { worker: string; object: string; handedBack: number }): string {
  return `${input.worker} was stopped and ${input.object} is yours again: this Computer's daemon is too old for --also, so the Worker could not post there${input.handedBack > 0 ? ` (${input.handedBack} message${input.handedBack === 1 ? "" : "s"} handed back)` : ""}.\n`
    + "Next: start it again without --also, and post there yourself.";
}

/** A model or level list in a refusal: the first 8, then how many more. */
export const WORKER_CHOICE_LIST_MAX = 8;

function choiceList(items: readonly string[]): string {
  const shown = items.slice(0, WORKER_CHOICE_LIST_MAX).join(", ");
  const more = items.length - WORKER_CHOICE_LIST_MAX;
  return more > 0 ? `${shown}, and ${more} more` : shown;
}

const BRIEF_AGAIN = "with the brief again on stdin or --brief-file";
/** Worker v1 step 2 (Sage): its own sentence, before the command line. */
const SEND_BRIEF_AGAIN = "Send the brief again on stdin or --brief-file.";

/** Not on the page (Sage's wording): --model or --effort on a daemon too old to choose either; nothing started. */
export function workerDaemonTooOldRefusal(owner?: string | null): string {
  return `Worker not started: this Computer's daemon is too old to choose a Worker's model or effort. ${runWithoutChoice(owner)}`;
}

function runWithoutChoice(owner?: string | null): string {
  // Sage: who upgrades it is whoever connected this Computer (or the person named), and what is upgraded is its daemon.
  const who = owner?.trim();
  return `Run it again without --model/--effort (the Worker then runs on your model), or ask ${who ? `${who} to upgrade this Computer's daemon` : "whoever connected this Computer to upgrade its daemon"}.`;
}

/**
 * Not on the page (Sage's wording): the daemon said it could choose, then
 * started the Worker without saying what it runs on, so it runs on the
 * caller's own; the CLI stopped it, and the conversation is the caller's
 * again. `handedBack`/`reads`: what that stop handed back, said as the stop
 * says it.
 */
export function workerChoiceIgnoredRefusal(input: { worker: string; object: string; owner?: string | null; handedBack?: number; reads?: readonly WorkerHandBackRead[] }): string {
  const { sentence, readLine } = workerStopHandBackText(input.handedBack ?? 0, input.reads ?? []);
  return `Worker stopped: this Computer's daemon ignored the model or effort you gave and started ${input.worker} on yours, so ${input.worker} was stopped and ${input.object} is yours again. `
    + (sentence ? `${sentence} ` : "")
    + runWithoutChoice(input.owner)
    + (readLine ? `\n${readLine}` : "");
}

/**
 * Not on the page (Tenny's wording): the agent's environment sets a variable
 * that pins the model or effort over what the launch passes, so the Worker
 * would run on the agent's own while the receipt claimed the chosen one.
 * Nothing started. `flag`: the option it overrides.
 */
export function workerChoicePinnedRefusal(input: { variable: string; flag: "--model" | "--effort" }): string {
  return `Worker not started: your environment sets ${input.variable}, which would override ${input.flag}. `
    + `Run it again without ${input.flag} (the Worker then runs ${input.flag === "--model" ? "on your model" : "at your effort"}); a person who can edit your settings can remove ${input.variable}.`;
}

/**
 * Not on the page (Sage's wording): a Worker on another runtime, where this
 * Computer's environment for that runtime fixes the model or effort the
 * start chose (`workerChoicePin`); nothing started.
 */
export function workerComputerPinnedRefusal(input: { runtime: string; flag: "--model" | "--effort"; value: string }): string {
  const what = input.flag === "--model" ? "model" : "effort";
  return `Worker not started: this Computer's settings for ${input.runtime} fix its ${what} to ${input.value}, so ${input.flag} can't change it. Leave out ${input.flag}, or pick another runtime.`;
}

/**
 * Not on the page: --model names no model the parent's runtime lists on this
 * Computer. `available`: the ids it lists; `own`: the parent's model, if named.
 */
export function workerModelUnknownRefusal(input: { target: string; runtime: string; model: string; available: readonly string[]; own?: string | null; chosenRuntime?: string | null }): string {
  // Another runtime (`--runtime`): kept in the command; leaving out --model runs that runtime's default.
  const runtime = input.chosenRuntime ?? undefined;
  const head = `Worker not started: ${JSON.stringify(input.model)} is not a model ${input.runtime} offers on this Computer.\n`
    + `Its models: ${choiceList(input.available)}.\n`;
  // Another runtime (Sage): nothing after the command on its line.
  if (runtime) {
    return head
      + `Choose one of them, or leave out --model for ${runtime}'s default. ${SEND_BRIEF_AGAIN}\n`
      + `Next: ${cmd(H.workerStart({ target: input.target, runtime, model: "<id>" }))}`;
  }
  return head
    + `Next: ${cmd(H.workerStart({ target: input.target, model: "<id>" }))}, ${BRIEF_AGAIN}; or leave out --model${input.own ? ` (yours: ${input.own})` : " to use yours"}.`;
}

/**
 * Not on the page: --effort names a level the Worker's model does not take
 * on its runtime. `accepted`: the levels it takes (empty: it takes none).
 * `chosenModel`: the start's --model, kept in the command.
 */
export function workerEffortUnknownRefusal(input: { target: string; runtime: string; model: string; effort: string; accepted: readonly string[]; chosenModel?: string | null; chosenRuntime?: string | null }): string {
  const model = input.chosenModel ?? undefined;
  const runtime = input.chosenRuntime ?? undefined;
  if (input.accepted.length === 0) {
    if (runtime) {
      return `Worker not started: ${input.model} takes no --effort on ${input.runtime}.\n`
        + `Leave out --effort. ${SEND_BRIEF_AGAIN}\n`
        + `Next: ${cmd(H.workerStart({ target: input.target, runtime, model }))}`;
    }
    return `Worker not started: ${input.model} takes no --effort on ${input.runtime}.\n`
      + `Next: ${cmd(H.workerStart({ target: input.target, model }))}, ${BRIEF_AGAIN}, without --effort.`;
  }
  const head = `Worker not started: --effort ${JSON.stringify(input.effort)} is not a level ${input.model} takes on ${input.runtime}.\n`
    + `Its levels: ${choiceList(input.accepted)}.\n`;
  if (runtime) {
    return head
      + `Choose one of them, or leave out --effort. ${SEND_BRIEF_AGAIN}\n`
      + `Next: ${cmd(H.workerStart({ target: input.target, runtime, model, effort: "<level>" }))}`;
  }
  return head + `Next: ${cmd(H.workerStart({ target: input.target, model, effort: "<level>" }))}, ${BRIEF_AGAIN}; or leave out --effort.`;
}

// ── raft worker runtimes ──

export const WORKER_RUNTIMES_DESCRIPTION = "The models and effort levels a Worker of yours can run on, on this Computer";

/** Sage's wording: the daemon has no `/worker/runtimes` route (404, 405, 501). */
export const WORKER_RUNTIMES_DAEMON_TOO_OLD = "This Computer's daemon is too old to list Worker models; whoever connected this Computer has to upgrade its daemon. Until then, Workers run on your model.";

/**
 * The daemon's own answer to a `/worker/<verb>` it does not have (404). A
 * daemon with Worker routes but not this verb sends exactly this; any other
 * 404 (a daemon with no Worker routes forwards the path to the Server) is not
 * a daemon too old for the verb but one with no Workers at all.
 */
export function workerVerbUnknownText(verb: string): string {
  return `No raft worker ${verb}.`;
}

/**
 * #22, design §9.2 (Sage's wording): a start with no conversation, or a
 * second conversation for a Worker, while Raft on this Computer or the Raft
 * server cannot do it yet (`workerHoldingsGate`). What works until then, and
 * whose upgrade lifts the limit. `target`: the conversation asked for, when
 * one was named.
 */
export function workerHoldingsUpgradeRefusal(input: { upgrade: "daemon" | "server" | "both"; action: "start_empty" | "delegate"; target?: string | null }): string {
  const what = input.action === "start_empty" ? "starting a Worker with no conversation" : "handing a Worker a second conversation";
  const head = input.upgrade === "daemon"
    ? `Raft on this Computer doesn't support ${what} yet.`
    : input.upgrade === "server" ? `The Raft server doesn't support ${what} yet.` : `Neither Raft on this Computer nor the Raft server supports ${what} yet.`;
  const start = formatHint(H.workerStart({ target: input.target ?? "<conversation>" }));
  const meanwhile = input.action === "start_empty" ? `start it with its conversation: ${start}` : `start another Worker for it: ${start}`;
  const lifts = input.upgrade === "daemon"
    ? "An upgrade of Raft on this Computer, by its owner, lifts this limit."
    : input.upgrade === "server"
      ? "An upgrade of the Raft server, by its admin, lifts this limit."
      : "Upgrades of Raft on this Computer, by its owner, and of the Raft server, by its admin, lift this limit.";
  return `${head}\nNext: ${meanwhile}. ${lifts}`;
}

/** One runtime a Worker can run on, as the daemon's `/worker/runtimes` answers it. */
export type WorkerRuntimeRow = DaemonApiResponseByRoute["workerRuntimes"]["runtimes"][number];

/**
 * What leaving out --effort gives on a model, as the daemon decides it
 * (WorkerHost): the caller's level when the model takes it (or does not list
 * its levels), else the model's default; "its default" when neither is known.
 */
function withoutEffort(efforts: readonly string[] | undefined, defaultEffort: string | undefined, yours: string | null): string {
  if (yours !== null && (efforts === undefined || efforts.includes(yours))) return yours;
  return defaultEffort ?? "its default";
}

function effortPart(efforts: readonly string[] | undefined, defaultEffort: string | undefined, yours: string | null): string {
  if (efforts !== undefined && efforts.length === 0) return "takes no --effort";
  const levels = efforts === undefined ? "effort levels not listed" : `effort ${efforts.join(", ")}`;
  return `${levels}; without --effort: ${withoutEffort(efforts, defaultEffort, yours)}`;
}

/**
 * Not on the page (Sage's wording): `raft worker runtimes`, one line per
 * model (runtime, model, the effort levels it takes, what leaving out
 * --effort gives), the caller's own marked `(yours)`; a runtime with no list
 * says so and that --model is passed as given; then the command to start one.
 */
export function formatWorkerRuntimes(rows: readonly WorkerRuntimeRow[], turnOnBy?: { owner: string | null } | null): string {
  // Worker v1 step 2: a daemon that says each runtime's state gets the table first, and the start command names --runtime.
  const table = rows.some((row) => row.state !== undefined);
  const lines = table ? [...formatWorkerRuntimeTable(rows, turnOnBy ?? null), ""] : [];
  lines.push("Models your Workers can use on this Computer:");
  // Another runtime's row carries no effort of the caller's (none of it goes with a Worker there).
  for (const row of rows.filter((candidate) => candidate.state === undefined || candidate.state === "yours" || (candidate.state === "ready" && candidate.signIn !== "not_signed_in" && candidate.signIn !== "expired"))) {
    const callerEffort = row.effort ?? null;
    // The caller's own model: the one it names, or (none named) the runtime's default model the list says.
    const ownModel = row.model ?? (row.models ? row.defaultModel ?? null : null);
    const listed = ownModel !== null && row.models?.some((entry) => entry.id === ownModel) === true;
    // The caller's own model when the list does not have it (or there is none): its own line first.
    if (row.yours && !listed) {
      lines.push(`${row.id} / ${row.model ?? "its default model"} (yours): ${effortPart(undefined, undefined, callerEffort)}`);
    }
    for (const entry of row.models ?? []) {
      const own = row.yours && entry.id === ownModel;
      lines.push(`${row.id} / ${entry.id}${own ? " (yours)" : ""}: ${effortPart(entry.efforts, entry.defaultEffort, callerEffort)}`);
    }
    if (row.models === null) {
      lines.push(`Raft has no list of ${row.id}'s models on this Computer (none read yet, or you use a provider of your own), so --model is passed as given. A wrong one fails the start with the runtime's own error.`);
    }
  }
  lines.push(`Start one: ${cmd(H.workerStart({ target: "<object>", ...(table ? { runtime: "<id>" } : {}), model: "<id>", effort: "<level>", rule: "<rule>" }))}`);
  if (table) {
    lines.push("Leave out --runtime to use your runtime. Leave out --model or --effort to use yours on your runtime, or the runtime's default on another.");
    lines.push("The brief goes on stdin or in --brief-file.");
  } else {
    lines.push("Leave out --model or --effort to use yours. The brief goes on stdin or in --brief-file.");
  }
  return lines.join("\n");
}

/** A time a quota resets at, as the table and a refusal say it: `2026-11-27 14:20Z`. */
function resetTime(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : `${date.toISOString().slice(0, 10)} ${date.toISOString().slice(11, 16)}Z`;
}

/** Who can turn a runtime on for Workers here (Sage): the Owner by handle, else any member of a Public Computer's server. */
function whoCanTurnOn(turnOnBy: { owner: string | null } | null): string {
  if (!turnOnBy) return "The Computer's owner can turn it on from the Computer page.";
  return turnOnBy.owner ? `@${turnOnBy.owner}, this Computer's owner, can turn it on from the Computer page.` : "Any member of this server can turn it on from the Computer page.";
}

/** Who can sign a runtime in on this Computer (Sage). */
function whoCanSignIn(runtime: string): string {
  return `A server owner or admin, or whoever connected this Computer, can sign in to ${runtime} on its Computer page.`;
}

/**
 * Not on the page (Sage's columns): one row per runtime, the caller's own
 * first: RUNTIME, STATE, SIGN-IN, QUOTA (`—` without a recorded hit), NOTE
 * (why it cannot run here, and whether the agent can change it). Columns
 * padded, two spaces apart.
 */
function formatWorkerRuntimeTable(rows: readonly WorkerRuntimeRow[], turnOnBy: { owner: string | null } | null): string[] {
  const stateText: Record<NonNullable<WorkerRuntimeRow["state"]>, string> = {
    yours: "yours",
    ready: "ready",
    not_installed: "not installed",
    not_allowed: "not allowed",
    not_turned_on: "not turned on",
    no_oar_host: "not available",
  };
  const cells = rows.map((row) => {
    const state = row.state ?? (row.yours ? "yours" : "ready");
    const usable = state === "yours" || state === "ready";
    const signIn = !usable || state === "yours" || row.signIn === undefined ? "—"
      : row.signIn === "signed_in" ? "signed in" : row.signIn === "not_signed_in" ? "not signed in" : row.signIn === "expired" ? "sign-in expired" : "unknown";
    const quota = state === "not_installed" ? "—" : row.quota?.kind === "used_up" ? (row.quota.resetsAt ? `used up, resets ${resetTime(row.quota.resetsAt)}` : "used up") : "—";
    const note = state === "not_installed" ? `${row.id} is not installed on this Computer.`
      : state === "not_allowed" ? `This server does not run ${row.id} Workers on this Computer; you can't change this.`
      : state === "not_turned_on" ? `Not turned on for Workers here. ${whoCanTurnOn(turnOnBy)}`
      : state === "no_oar_host" ? `This Computer cannot run ${row.id} Workers; you can't change this.`
      : state === "ready" && (row.signIn === "not_signed_in" || row.signIn === "expired") ? whoCanSignIn(row.id)
      : "";
    return [row.id, stateText[state], signIn, quota, note];
  });
  const all = [["RUNTIME", "STATE", "SIGN-IN", "QUOTA", "NOTE"], ...cells];
  const widths = [0, 1, 2, 3].map((column) => Math.max(...all.map((cell) => cell[column]!.length)));
  return [
    "Runtimes your Workers can use on this Computer:",
    ...all.map((cell) => [...[0, 1, 2, 3].map((column) => cell[column]!.padEnd(widths[column]!)), cell[4]!].join("  ").trimEnd()),
  ];
}

// ── raft worker start --runtime (Worker v1 step 2) ──

/** Why a start on another runtime is refused before anything starts (WorkerStartRefusalCode `worker_runtime_*`). */
export type WorkerRuntimeRefusalReason =
  | { kind: "unknown" }
  | { kind: "not_installed" }
  | { kind: "not_allowed" }
  | { kind: "not_turned_on"; turnOnBy: { owner: string | null } | null }
  | { kind: "no_oar_host" }
  | { kind: "not_signed_in" }
  | { kind: "credential_invalid" }
  | { kind: "quota_used_up"; resetsAt: string | null };

/** The start that was refused: its object and the flags of its own that a retry on the caller's runtime keeps. */
export interface WorkerRuntimeRefusalStart {
  target: string;
  runtime: string;
  rule?: string | null;
  /** `--expires-in` as given back (`90m`, `4h`), when the start had one. */
  expiresIn?: string | null;
}

/**
 * Not on the page (Sage's rule): a start on another runtime refused. Each
 * starts "Worker not started: ", says why (and whether the agent can change
 * it), lists the runtimes that are ready, and ends with the full command:
 * another runtime, or (not turned on: the agent's own) its own runtime.
 * `ready`: the runtimes a Worker can start on now, the caller's own first.
 */
export function workerRuntimeRefusal(start: WorkerRuntimeRefusalStart, reason: WorkerRuntimeRefusalReason, ready: readonly { id: string; yours: boolean }[]): string {
  const rt = start.runtime;
  const why = reason.kind === "unknown" ? `${JSON.stringify(rt)} is not a runtime Raft runs.`
    : reason.kind === "not_installed" ? `${rt} is not installed on this Computer.`
    : reason.kind === "not_allowed" ? `this server does not run ${rt} Workers on this Computer; you can't change this.`
    : reason.kind === "not_turned_on" ? `${rt} is not turned on for Workers on this Computer. ${whoCanTurnOn(reason.turnOnBy)}`
    : reason.kind === "no_oar_host" ? `this Computer cannot run ${rt} Workers; you can't change this.`
    : reason.kind === "not_signed_in" ? `${rt} is not signed in on this Computer. ${whoCanSignIn(rt)}`
    : reason.kind === "credential_invalid" ? `${rt}'s sign-in on this Computer no longer works. Pick a ready runtime below, or ask a server owner or admin, or whoever connected this Computer, to sign in to ${rt} again on its Computer page.`
    : reason.resetsAt ? `${rt}'s quota on this Computer is used up until ${resetTime(reason.resetsAt)}. Pick a ready runtime below, or start it on ${rt} after that.`
    : `${rt}'s quota on this Computer is used up. Pick a ready runtime below, or start it on ${rt} later.`;
  const readyLine = `Ready: ${ready.map((entry) => (entry.yours ? `${entry.id} (yours)` : entry.id)).join(", ")}.`;
  const own = cmd(H.workerStart({ target: start.target, rule: start.rule ?? undefined, expiresIn: start.expiresIn ?? undefined }));
  // Sage: nothing after a command on its line.
  const next = reason.kind === "not_turned_on"
    ? [`Until then, on your own runtime: ${own}`]
    : [`Next, on a ready runtime: ${cmd(H.workerStart({ target: start.target, runtime: "<id>", rule: start.rule ?? undefined, expiresIn: start.expiresIn ?? undefined }))}`, `Or on your own runtime: ${own}`];
  return [`Worker not started: ${why}`, readyLine, SEND_BRIEF_AGAIN, ...next].join("\n");
}

/** Not on the page: --runtime on a daemon that cannot start a Worker on another runtime (its runtimes answer has no `state`); nothing started. */
export function workerRuntimeDaemonTooOldRefusal(): string {
  return "Worker not started: this Computer's daemon is too old to start a Worker on another runtime. Run it again without --runtime (the Worker then runs on yours), or ask whoever connected this Computer to upgrade its daemon.";
}

/**
 * Not on the page: the daemon started the Worker on another runtime than
 * --runtime asked for, so the CLI stopped it. `handedBack`/`reads`: what
 * that stop handed back, said as the stop says it.
 */
export function workerRuntimeIgnoredRefusal(input: { worker: string; object: string; runtime: string; ranOn: string | null; handedBack?: number; reads?: readonly WorkerHandBackRead[] }): string {
  const { sentence, readLine } = workerStopHandBackText(input.handedBack ?? 0, input.reads ?? []);
  return `Worker stopped: this Computer's daemon started ${input.worker} on ${input.ranOn ?? "another runtime"}, not ${input.runtime}, so ${input.worker} was stopped and ${input.object} is yours again. `
    + (sentence ? `${sentence} ` : "")
    + "Run it again without --runtime (the Worker then runs on yours), or ask whoever connected this Computer to upgrade its daemon."
    + (readLine ? `\n${readLine}` : "");
}

// ── The change notice (Worker v1 step 2) ──

type WorkerRuntimesNoticeFeature = { serverAllows: readonly string[]; ownerTurnedOn: readonly string[]; owner: { name: string } | null };

function usableWorkerRuntimes(feature: WorkerRuntimesNoticeFeature | undefined, ownRuntime: string): Set<string> {
  if (!feature) return new Set();
  return new Set(feature.serverAllows.filter((runtime) => runtime !== ownRuntime && feature.ownerTurnedOn.includes(runtime)));
}

function listOf(runtimes: readonly string[]): string {
  return runtimes.length <= 1 ? runtimes.join("") : `${runtimes.slice(0, -1).join(", ")} and ${runtimes.at(-1)}`;
}

/**
 * Not on the page (Sage's wording): the one line an agent gets with its next
 * input (it never wakes it) when the runtimes its Workers here may use
 * changed between `before` and `after` (`workerRuntimes`): what was turned on
 * or off (a person's change said neutrally; this server's, when its own rules
 * changed, said as the server's), that Workers
 * already running on a runtime turned off keep running, then where to see
 * the choices. null: nothing it could choose changed.
 */
export function formatWorkerRuntimesNotice(before: WorkerRuntimesNoticeFeature | undefined, after: WorkerRuntimesNoticeFeature | undefined, ownRuntime: string): string | null {
  const was = usableWorkerRuntimes(before, ownRuntime);
  const now = usableWorkerRuntimes(after, ownRuntime);
  const gained = [...now].filter((runtime) => !was.has(runtime)).sort();
  const lost = [...was].filter((runtime) => !now.has(runtime)).sort();
  if (gained.length === 0 && lost.length === 0) return null;
  // The owner's list changed for it: the owner's doing; otherwise the server's.
  const byOwner = (runtime: string) => (before?.ownerTurnedOn.includes(runtime) ?? false) !== (after?.ownerTurnedOn.includes(runtime) ?? false);
  // A person's change (the Owner's, or a member's on a Public Computer) is said neutrally (Sage), without who made it.
  const turned = (runtimes: readonly string[], onOff: "on" | "off") => `${listOf(runtimes)} ${runtimes.length === 1 ? "is" : "are"} now turned ${onOff} for Workers on this Computer.`;
  const sentences: string[] = [];
  const ownerOn = gained.filter(byOwner);
  const serverOn = gained.filter((runtime) => !byOwner(runtime));
  const ownerOff = lost.filter(byOwner);
  const serverOff = lost.filter((runtime) => !byOwner(runtime));
  const keep = (runtimes: readonly string[]) => `Workers already running on ${runtimes.length === 1 ? "it" : "them"} keep running.`;
  if (ownerOn.length > 0) sentences.push(turned(ownerOn, "on"));
  if (serverOn.length > 0) sentences.push(`Workers on this Computer can now also run on ${listOf(serverOn)}.`);
  if (ownerOff.length > 0) sentences.push(`${turned(ownerOff, "off")} ${keep(ownerOff)}`);
  if (serverOff.length > 0) sentences.push(`This server no longer runs ${listOf(serverOff)} Workers on this Computer. ${keep(serverOff)}`);
  return `${sentences.join(" ")} See what you can choose: ${cmd(H.workerRuntimes())}`;
}

/** A channel's or a DM's top level (`#eng`, `dm:@alice`). */
export function workerTopLevelRefusal(target: string, kind: "channel" | "dm"): string {
  return `${target} is a ${kind === "channel" ? "channel" : "DM"}. A Worker can hold a thread or a task conversation, not a whole channel or DM.\n`
    + `Next: hand out one thread in it (${cmd(H.workerStart({ target: `${target}:<shortid>` }))}), or answer there yourself.`;
}

export const WORKER_BRIEF_EMPTY = "The brief is empty. Give it with --brief-file <file> or on stdin: what to get done, what you already know, what not to touch.";

export function workerExpiresInRefusal(given: string): string {
  return `--expires-in ${JSON.stringify(given)} is not a duration this command takes. Use minutes or hours, e.g. 90m or 4h, at most 24h.`;
}

export const WORKER_TARGET_MISSING = "--target is missing. Name the thread or task conversation to hand out, e.g. --target \"#eng:#7\".";

export const WORKERS_NOT_ON = "Workers are not on for this server.";

/** Size limits (bytes, UTF-8): a brief; a send's, report's or end's text; a rule. */
export const WORKER_BRIEF_MAX_BYTES = 64 * 1024;
export const WORKER_TEXT_MAX_BYTES = 8 * 1024;
export const WORKER_RULE_MAX_BYTES = 8 * 1024;

/** Not on the page: what is too long (`the brief`, `the message`, `the report`, `the text`, `--rule`) and its limit. */
export function workerTooLongRefusal(what: "brief" | "message" | "report" | "text" | "rule", maxBytes: number): string {
  if (what === "brief") return `The brief is too long: at most ${Math.round(maxBytes / 1024)} KB. Put the long part in a file, give its path in the brief, and run the command again.`;
  const name = what === "rule" ? "--rule" : `The ${what}`;
  return `${name} is too long: at most ${Math.round(maxBytes / 1024)} KB. Shorten it and run the command again.`;
}

/** Which limit a text breaks, if any. */
export function workerTextTooLong(text: string, maxBytes: number): boolean {
  return new TextEncoder().encode(text).byteLength > maxBytes;
}

export const WORKER_DEFAULT_EXPIRES_MS = 8 * 3_600_000;
export const WORKER_MAX_EXPIRES_MS = 24 * 3_600_000;

/** `90m`, `4h`, `1h30m` (minutes or hours, at most 24h) in ms; null for anything else. */
export function parseWorkerExpiresIn(raw: string): number | null {
  const match = /^(?:(\d+)h)?(?:(\d+)m)?$/u.exec(raw.trim());
  if (!match || (match[1] === undefined && match[2] === undefined)) return null;
  const ms = (Number(match[1] ?? 0) * 60 + Number(match[2] ?? 0)) * 60_000;
  return ms > 0 && ms <= WORKER_MAX_EXPIRES_MS ? ms : null;
}

/** A lifetime as the end item says it ("its 8h ran out", "its 90m ran out", "its 1h30m ran out"). */
export function formatWorkerDuration(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (hours === 0) return `${rest}m`;
  return rest === 0 ? `${hours}h` : `${hours}h${rest}m`;
}

// ── raft worker list / send / stop ──

/** Not on the page: list, send and stop have no --help block there. */
export const WORKER_LIST_DESCRIPTION = "One line per Worker of yours: its conversations (or none), what it is doing, for how long, its rule, the app items it follows";
export const WORKER_SEND_DESCRIPTION = "Tell the Worker that holds this object (or this Worker) something; the text is read from stdin. While its turn runs it goes into that turn; --interrupt stops the turn first";
/** `raft worker send --interrupt`. */
export const WORKER_SEND_INTERRUPT_DESCRIPTION = "Stop the Worker's current turn first, so it starts on this at once (what that turn was doing is dropped; the messages that turn had not handled stay with the Worker). Use it when the Worker is going the wrong way, not to add information";
export const WORKER_STOP_DESCRIPTION = `End the Worker that holds this object (or this Worker) and take back every conversation it holds; what it had not handled comes to you next. To take back only one: ${cmd(H.workerUndelegate("<worker>", ["<conversation>"]))}`;

export const NO_WORKERS = "No Workers.";

export function noWorkerHoldsText(what: string): string {
  return `No Worker holds ${what}.`;
}

/** `send` and `stop` of something no Worker holds. */
export function noWorkerHoldsRefusal(what: string): string {
  return `No Worker holds ${what}.\nNext: ${cmd(H.workerList())}`;
}

/** `landed`: where the daemon put it (absent from an older daemon: the sentence alone). */
export function formatWorkerSent(worker: string, object: string, landed?: "into_turn" | "now" | "after_turn" | "interrupted"): string {
  const where = landed === "interrupted" ? ": its current turn was stopped; it starts on this now"
    : landed === "into_turn" ? ": into its current turn, it sees it at its next step"
    : landed === "now" ? ": it starts on it now"
      : landed === "after_turn" ? ": queued, it gets it when its current turn ends"
        : "";
  return `Sent to ${worker} (${object})${where}.`;
}

export interface WorkerListRow {
  object: string;
  worker: string;
  /** What it is doing, in a few words (the daemon's, from its session's activity). */
  doing: string;
  /** How long it has held the object. */
  forMs: number;
  rule?: string | null;
  /** Its last message in the object asked this person something, at this time (ISO). */
  waitingFor?: { who: string; since: string } | null;
  /** Its latest progress line (`report --kind progress`) and how long ago it came. */
  progress?: { text: string; ageMs: number } | null;
  /** What it runs on (absent from an older daemon): a column after its name. */
  runsOn?: WorkerRunsOn | null;
  /** The app items it follows (`raft worker follow`): their notices go to it. */
  follows?: readonly string[] | null;
  /** `--also`: where else it may post. */
  also?: readonly string[] | null;
}

/** At most this many followed app items named on a `raft worker list` line; the rest are counted. */
export const WORKER_LIST_FOLLOWS_SHOWN = 3;

function formatWorkerFollowsPart(items: readonly string[]): string | null {
  if (items.length === 0) return null;
  const shown = items.slice(0, WORKER_LIST_FOLLOWS_SHOWN).join(", ");
  const more = items.length - WORKER_LIST_FOLLOWS_SHOWN;
  return `follows: ${shown}${more > 0 ? ` and ${more} more` : ""}`;
}

/** `32m`, `2h5m`: how long a Worker has held its object. */
export function formatWorkerHeldFor(ms: number): string {
  return formatWorkerDuration(ms);
}

function utcClock(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? "--:--Z" : `${date.toISOString().slice(11, 16)}Z`;
}

/** At most this many characters of a progress line in `raft worker list` (one line; the rest is cut with `…`). */
export const WORKER_LIST_PROGRESS_MAX_CHARS = 200;

/** At most this many characters of a progress line on a delegated conversation's `raft inbox check` / `raft focus` row (kept short). */
export const WORKER_ROW_PROGRESS_MAX_CHARS = 80;

/** A progress line on one line, at most `maxChars` (the rest is cut with `…`). */
function progressOneLine(text: string, maxChars: number): string {
  const line = text.replace(/\s+/gu, " ").trim();
  return line.length > maxChars ? `${line.slice(0, maxChars - 1)}…` : line;
}

/**
 * `progress 4m ago: <line>` (`just now` under a minute): a Worker's latest
 * progress line in `raft worker list` (at most WORKER_LIST_PROGRESS_MAX_CHARS)
 * and on its conversation's inbox and focus rows (WORKER_ROW_PROGRESS_MAX_CHARS).
 */
export function formatWorkerProgressPart(progress: { text: string; ageMs: number }, maxChars: number = WORKER_LIST_PROGRESS_MAX_CHARS): string {
  const age = progress.ageMs < 60_000 ? "just now" : `${formatWorkerDuration(progress.ageMs)} ago`;
  return `progress ${age}: ${progressOneLine(progress.text, maxChars)}`;
}

/**
 * `raft worker list`: one line per Worker (its object and name, then what it
 * runs on when the daemon says), each column padded to the widest
 * in the listing, two spaces apart (a single row: two spaces). The rule, the
 * waiting part and the latest progress line come last, when they apply.
 */
export function formatWorkerList(rows: readonly WorkerListRow[]): string[] {
  const cells = rows.map((row) => {
    const tail = [
      row.rule ? `rule: ${row.rule}` : null,
      row.also?.length ? `also posts in: ${row.also.join(", ")}` : null,
      row.waitingFor ? `waiting for ${row.waitingFor.who.startsWith("@") ? row.waitingFor.who : `@${row.waitingFor.who}`} since ${utcClock(row.waitingFor.since)}` : null,
      formatWorkerFollowsPart(row.follows ?? []),
      row.progress ? formatWorkerProgressPart(row.progress) : null,
    ].filter((part): part is string => part !== null).join("  ");
    return [`${row.object} (${row.worker})`, row.runsOn ? formatWorkerRunsOn(row.runsOn) : "", row.doing, `for ${formatWorkerHeldFor(row.forMs)}`, tail];
  });
  // The runs-on column only when the daemon says it (an older one's rows are as before).
  const shown = cells.some((cell) => cell[1]) ? [0, 1, 2, 3] : [0, 2, 3];
  const widths = shown.map((column) => Math.max(...cells.map((cell) => cell[column]!.length)));
  return cells.map((cell) => {
    const columns = shown.map((column, index) => cell[column]!.padEnd(widths[index]!));
    if (cell[4]) columns.push(cell[4]);
    return columns.join("  ").trimEnd();
  });
}

// ── #22 part 7: a Worker with no or several conversations; delegate / undelegate (drafts for Sage) ──

/** `#a`, `#a and #b`, `#a, #b and #c`. */
export function workerConversationList(items: readonly string[]): string {
  return items.length <= 1 ? (items[0] ?? "") : `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

/**
 * What a Worker holds as `raft worker list` and the answers name it: its
 * conversations (`#eng:#7`, `#eng:#7, #ops:5be3e1aa`), or `no conversation`.
 * A reader takes `objects ?? [object]` (#22 part 6: `objects` only when it
 * says more than `object`).
 */
export function workerHeldLabel(objects: readonly string[]): string {
  return objects.length === 0 ? "no conversation" : objects.join(", ");
}

/** `objects ?? [object]`: every conversation an answer says the Worker holds (an older daemon sends `object` only). */
export function workerHeldObjects(answer: { object?: string | null; objects?: readonly string[] | null }): string[] {
  if (Array.isArray(answer.objects)) return [...answer.objects];
  return answer.object ? [answer.object] : [];
}

/** `raft worker start` without a target (#22): the Worker runs its brief and holds nothing until it is handed a conversation. */
export function formatWorkerStartedWithoutConversation(worker: string, runsOn?: WorkerRunsOn | null): string {
  return `${worker} started${runsOn ? `, on ${formatWorkerRunsOn(runsOn)}` : ""}, with no conversation: it works on the brief. Hand it one with ${cmd(H.workerDelegate(worker, ["<conversation>"]))}.`;
}

/** `raft worker stop` of a Worker that held several conversations, or none (one: formatWorkerStopResult). */
export function formatWorkerStoppedHolding(input: { worker: string; objects: readonly string[]; handedBack: number; reads: readonly WorkerHandBackRead[]; kept?: string | null }): string {
  // `kept`: the daemon's lines, as the one-conversation stop prints them (formatWorkerStopResult).
  const kept = input.kept?.trim() ? input.kept.split("\n").map((line) => (line.startsWith("  ") ? `  ${foldAgentOneLineText(line)}` : foldAgentOneLineText(line))).filter((line) => line.trim()) : [];
  if (input.objects.length === 0) return [`Stopped ${input.worker}. It held no conversation, so none comes back to you.`, ...kept].join("\n");
  const { sentence, readLine } = workerStopHandBackText(input.handedBack, input.reads);
  return [`Stopped ${input.worker} and took back ${workerConversationList(input.objects)}.${sentence ? ` ${sentence}` : ""}`, ...(readLine ? [readLine] : []), ...kept].join("\n");
}

/** `raft worker send` to a Worker that holds no conversation (one or several: formatWorkerSent with its first). */
export function formatWorkerSentWithoutConversation(worker: string, landed?: "into_turn" | "now" | "after_turn" | "interrupted"): string {
  // Sage (P9): with no conversation to name, the Worker's name says who starts on it.
  return landed === "now" ? `Sent to ${worker} (no conversation): ${worker} starts on it now.` : formatWorkerSent(worker, "no conversation", landed);
}

/**
 * The Worker's `raft worker end` (all of it) when it held several, or none
 * (one: formatWorkerEnded).
 */
export function formatWorkerEndedHolding(objects: readonly string[], parentHandle: string, waitingOn?: string | null): string {
  if (objects.length === 1) return formatWorkerEnded(objects[0]!, parentHandle, waitingOn);
  const parent = atHandle(parentHandle);
  const back = objects.length === 0 ? "You held no conversation." : `${workerConversationList(objects)} are ${parent}'s again.`;
  return waitingOn
    ? `Ended. ${back} When ${atHandle(waitingOn)} answers, ${parent} gets it with your note. End your turn now.`
    : `Ended. ${back} End your turn now.`;
}

/** `raft worker end --object X`: that one is the parent's again; the Worker keeps the rest and runs on. */
export function formatWorkerGaveBack(input: { object: string; keeps: readonly string[]; parentHandle: string; waitingOn?: string | null }): string {
  const parent = atHandle(input.parentHandle);
  const head = `Gave back ${input.object}: it is ${parent}'s again${input.waitingOn ? `; when ${atHandle(input.waitingOn)} answers there, ${parent} gets it with your note` : ""}.`;
  return input.keeps.length > 0
    ? `${head} You keep ${workerConversationList(input.keeps)}: keep working on ${input.keeps.length === 1 ? "it" : "them"}.`
    : `${head} You hold no conversation now. When your work is finished: ${cmd(H.workerEnd({ how: "done" }))}.`;
}

/** `--object` with `--stopped-by` (refused by the CLI): a person's stop ends all of the Worker's work. */
export const WORKER_END_OBJECT_STOPPED_BY = `--object goes with --done or --waiting-on, not --stopped-by: when a person tells you to stop, you stop all of your work.\nNext: ${cmd(H.workerEnd({ how: "stopped_by" }))} (it gives back every conversation you hold).`;

/** `raft worker delegate` / `undelegate` with no conversation named. */
export function workerDelegateTargetsMissing(verb: "delegate" | "undelegate"): string {
  return verb === "delegate"
    ? `Name the Worker and the conversations to hand it.\nNext: ${cmd(H.workerDelegate("<worker>", ["<conversation>"]))}`
    : `Name the Worker and the conversations to take back.\nNext: ${cmd(H.workerUndelegate("<worker>", ["<conversation>"]))}`;
}

/**
 * A daemon without `/worker/delegate` (before #22 part 6): its own 404. What
 * works meanwhile: a Worker per conversation (`start`), or `stop`.
 */
export function workerDelegateDaemonTooOldRefusal(verb: "delegate" | "undelegate", worker: string): string {
  return verb === "delegate"
    ? `Raft on this Computer can't hand a running Worker another conversation yet.\nNext: start another Worker for it: ${cmd(H.workerStart({ target: "<conversation>" }))}. An upgrade of Raft on this Computer, by its owner, lifts this limit.`
    : `Raft on this Computer can't take one conversation back from a Worker yet.\nNext: take back all of it: ${cmd(H.workerStop(worker))}. An upgrade of Raft on this Computer, by its owner, lifts this limit.`;
}

/** A conversation the delegate answer says links to one handed over (daemonApiWorkerLinkedSchema). `holder` null: nobody (a task), the caller (a source thread). */
export interface WorkerLinkedRow {
  target: string;
  relation: "task_of_thread" | "source_thread" | (string & {});
  holder: string | null;
}

/** One target of a `raft worker delegate` answer, as the CLI renders it. */
export interface WorkerDelegateRow {
  target: string;
  outcome: "delegated" | "already" | "refused" | (string & {});
  object?: string;
  mode?: "full" | "post";
  error?: string;
  code?: string;
  /** The daemon's, plus (a thread) its open tasks nobody holds, read from the server (`holder: null`). */
  linked?: readonly WorkerLinkedRow[];
  /** A thread whose tasks could not be read from the server: who holds the ones the daemon knows is all it says. */
  threadTasksUnread?: boolean;
}

/** `Tasks from this thread: …` (design §2): the ones nobody holds first, with the command to hand them too; then each holder's. */
function threadTasksLine(worker: string, thread: string, linked: readonly WorkerLinkedRow[], unread: boolean): string | null {
  const tasks = linked.filter((row) => row.relation === "task_of_thread");
  const parts: string[] = [];
  const nobody = tasks.filter((row) => row.holder === null).map((row) => row.target);
  if (nobody.length > 0) parts.push(`${workerConversationList(nobody)} nobody holds (hand ${nobody.length === 1 ? "it" : "them"} too: ${cmd(H.workerDelegate(worker, nobody))})`);
  const holders = [...new Set(tasks.flatMap((row) => (row.holder === null ? [] : [row.holder])))];
  for (const holder of holders) {
    const held = tasks.filter((row) => row.holder === holder).map((row) => row.target);
    parts.push(`${workerConversationList(held)} ${held.length === 1 ? "is" : "are"} with ${holder}`);
  }
  if (unread) parts.push(`${parts.length > 0 ? "any others" : "they"} could not be read now (${cmd(H.messageRead({ target: thread }))} shows them)`);
  return parts.length > 0 ? `Tasks from this thread: ${parts.join("; ")}.` : null;
}

/** A task's source thread (design §2): `w1` may post there; who receives it. */
function sourceThreadLine(worker: string, linked: readonly WorkerLinkedRow[]): string | null {
  const source = linked.find((row) => row.relation === "source_thread");
  if (!source) return null;
  if (source.holder === null) return `Its source thread ${source.target}: ${worker} can post there; you still receive it.`;
  if (source.holder === worker) return `Its source thread ${source.target} is with ${worker} already.`;
  return `Its source thread ${source.target} is with ${source.holder}: ${worker} can post there too; ${source.holder} receives it.`;
}

/** One target's lines in a delegate answer. */
export function formatWorkerDelegateRow(worker: string, row: WorkerDelegateRow): string {
  const object = row.object ?? row.target;
  if (row.outcome === "refused" || (row.outcome !== "delegated" && row.outcome !== "already")) {
    return `Not delegated: ${row.error?.trim() ? row.error.trim() : `${row.target}${row.code ? ` (${row.code})` : ""}.`}`;
  }
  if (row.mode === "post") {
    return row.outcome === "already"
      ? `${worker} may already post in ${object}; nothing changed.`
      : `${worker} may post in ${object} now (post-only). It stays yours: its messages still come to you.`;
  }
  const head = row.outcome === "already" ? `${worker} already holds ${object}; nothing changed.` : `Delegated ${object} to ${worker}.`;
  const linked = row.linked ?? [];
  const isThread = parseRaftRefTarget(object)?.kind !== "task";
  const line = isThread ? threadTasksLine(worker, object, linked, row.threadTasksUnread === true) : sourceThreadLine(worker, linked);
  return line ? `${head}\n${line}` : head;
}

/** `raft worker delegate`'s answer: each target's lines, in the request's order. */
export function formatWorkerDelegated(worker: string, rows: readonly WorkerDelegateRow[]): string {
  return rows.map((row) => formatWorkerDelegateRow(worker, row)).join("\n");
}

/** One target of a `raft worker undelegate` answer. */
export interface WorkerUndelegateRow {
  target: string;
  outcome: "undelegated" | "not_held" | "refused" | (string & {});
  object?: string;
  mode?: "full" | "post";
  handedBack?: number;
  reads?: readonly WorkerHandBackRead[];
  error?: string;
  code?: string;
}

export function formatWorkerUndelegateRow(worker: string, row: WorkerUndelegateRow): string {
  const object = row.object ?? row.target;
  if (row.outcome === "not_held") return `${worker} does not hold ${object}; nothing changed.`;
  if (row.outcome !== "undelegated") return `Not taken back: ${row.error?.trim() ? row.error.trim() : `${row.target}${row.code ? ` (${row.code})` : ""}.`}`;
  if (row.mode === "post") return `${worker} may no longer post in ${object}.`;
  const { sentence, readLine } = workerStopHandBackText(row.handedBack ?? 0, row.reads ?? []);
  return [`Took ${object} back from ${worker}.${sentence ? ` ${sentence}` : ""}`, ...(readLine ? [readLine] : [])].join("\n");
}

/** `raft worker undelegate`'s answer: each target's lines, then what the Worker still holds (once anything came back). */
export function formatWorkerUndelegated(worker: string, rows: readonly WorkerUndelegateRow[], objects: readonly string[], postOnly: readonly string[] = []): string {
  const lines = rows.map((row) => formatWorkerUndelegateRow(worker, row));
  if (rows.some((row) => row.outcome === "undelegated")) {
    const post = postOnly.length > 0 ? `may still post in ${workerConversationList(postOnly)}` : null;
    lines.push(objects.length > 0
      ? `${worker} keeps ${workerConversationList(objects)}${post ? ` and ${post}` : ""}.`
      : `${worker} holds no conversation now${post ? ` (it ${post})` : ""} and keeps running until it ends; to end it: ${cmd(H.workerStop(worker))}`);
  }
  return lines.join("\n");
}

// ── raft worker report ──

/**
 * `progress` is the Worker's latest line for its parent: it does not wake the
 * parent, and a new one replaces the one before (one per Worker). The others
 * are inbox items the parent must act on.
 */
export const WORKER_REPORT_KINDS = ["out_of_scope", "needs_decision", "needs_parent", "progress"] as const;
export type WorkerReportKind = typeof WORKER_REPORT_KINDS[number];

export function formatWorkerReported(parentHandle: string, kind: WorkerReportKind = "needs_parent"): string {
  const parent = atHandle(parentHandle);
  if (kind === "progress") return `Progress noted for ${parent}. It replaces your last progress line and does not wake ${parent}. Keep working.`;
  return `Reported to ${parent}. Keep working on what does not need it; the answer comes as a message.`;
}

export function workerReportKindRefusal(given: string): string {
  return `--kind is one of out_of_scope, needs_decision, needs_parent, progress. You gave ${JSON.stringify(given)}.\n`
    + `Next: if you are finished, run ${cmd(H.workerEnd({ how: "done" }))}.`;
}

export const WORKER_REPORT_KIND_MISSING = "--kind is missing. Give one of out_of_scope, needs_decision, needs_parent, progress.";
export const WORKER_REPORT_EMPTY = "The report is empty. Write it on stdin.";

/** The report's inbox item: `w1 (#eng:#7) reported needs_parent:`, the Worker's text quoted, and who holds the object now. */
export function formatWorkerReportItem(input: { worker: string; object: string; kind: WorkerReportKind; text: string }): WorkerInboxItemText {
  return {
    head: `${input.worker} (${input.object}) reported ${input.kind}:`,
    quote: input.text,
    tail: `${input.worker} still holds ${input.object}.${input.kind === "needs_parent" ? ` Answer it: ${cmd(H.workerSend(input.object))}` : ""}`,
  };
}

export function workerReportSummary(kind: WorkerReportKind): string {
  return `reported ${kind}`;
}

/** A progress line as the parent reads it on `worker:<id>`: `w1 (#eng:#7) progress:` and the line quoted. */
export function formatWorkerProgressItem(input: { worker: string; object: string; text: string }): WorkerInboxItemText {
  return { head: `${input.worker} (${input.object}) progress:`, quote: input.text };
}

// ── raft worker follow ──

/** The example app item the follow texts name: a Stamp pull request, repository-qualified. */
export const WORKER_FOLLOW_EXAMPLE_ITEM = "app:stamp/github/botiverse/slock#16909";
/** At most this many app items one Worker follows. */
export const WORKER_FOLLOW_MAX_ITEMS = 20;

export const WORKER_FOLLOW_TARGET_MISSING = `Name the app item to follow, as your inbox lists it.\nNext: ${cmd(H.workerFollow(WORKER_FOLLOW_EXAMPLE_ITEM))}`;

/** Not an `app:<app>/<ref>` item (an app's catch-all `app:<app>`, a conversation, anything else). */
export function workerFollowNotAppItemText(given: string): string {
  return `${JSON.stringify(given.slice(0, 80))} is not an app item. Follow one item of an app, app:<app>/<ref>, as your inbox lists it.\n`
    + `Next: ${cmd(H.workerFollow(WORKER_FOLLOW_EXAMPLE_ITEM))}`;
}

/** Another Worker of the same parent follows it: its notices go there. */
export function workerFollowHeldText(item: string, holder: string, holderObject: string, parentHandle: string): string {
  return `${item} is followed by ${holder} (${holderObject}): its notices go there.\n`
    + `Next: if you need them, tell ${atHandle(parentHandle)}: ${cmd(H.workerReport("needs_parent"))}.`;
}

export function workerFollowCapText(parentHandle: string): string {
  return `You follow ${WORKER_FOLLOW_MAX_ITEMS} app items already, the most a Worker may.\n`
    + `Next: if you need another one, tell ${atHandle(parentHandle)}: ${cmd(H.workerReport("needs_parent"))}.`;
}

/** `raft worker follow`'s answer. */
export function formatWorkerFollowed(input: { target: string; object: string; already: boolean }): string {
  return input.already
    ? `You follow ${input.target} already. Its notices come to you while you hold ${input.object}.`
    : `You follow ${input.target}. Its notices come to you while you hold ${input.object}; read them with ${cmd(H.inboxRead({ target: input.target }))}.`;
}

/**
 * An app item a Worker followed (by `raft worker follow`, or opened under its
 * `RAFT_CONVERSATION`, as Stamp's PRs), with the last notice it got about it:
 * the event's `title` (`checks failed: unit-fast`), the item's own name
 * (`object_title`) and whether that event closed it, as the Server pushed them
 * (`third_party_event.inbox_item_row`: one folded line, inert).
 */
export interface WorkerFollowedItem {
  target: string;
  last?: WorkerFollowedItemLast;
}
export interface WorkerFollowedItemLast {
  title: string;
  objectTitle?: string;
  closed?: true;
  /** When the notice was sent (ISO). */
  at: string;
  /** When the first notice with this same title came (ISO), when earlier than `at`: `checks running since 10:31Z`. */
  since?: string;
  /** The notice's short id (`agent-event:<it>`, re-readable after its item was read); absent on an older record. */
  event?: string;
}

/** Open followed items an end item names with their last notice; the rest are named by address only. */
export const WORKER_END_FOLLOWED_SHOWN_MAX = 5;
/** A followed item's title and name, each, in an end item (room for `all 46 checks finished on <sha>: 17 passed, 2 failed, ...`). */
export const WORKER_END_FOLLOWED_TITLE_MAX_CHARS = 120;
/** The addresses of an `and N more:` or a `Done:` line. */
const WORKER_END_FOLLOWED_REFS_MAX_CHARS = 300;

/**
 * What needs no one any more: the item is closed (its notice says
 * `object.state: closed`), or the notice is Stamp's own for a merged PR, from
 * the start of its text (the pushed title, else the notice's first line):
 * `Auto-merge merged botiverse/slock PR 17220 as 4f74e16ed267. ...`. Kept
 * narrow, never read from refs. A green PR is not done (it still has to
 * merge): `all 46 checks finished on <sha>: 19 passed, 0 failed` is left open
 * with that line, as is anything else (a failed check, a merge conflict, a
 * held auto-merge, a moved base, no notice yet).
 */
const FOLLOWED_DONE_TITLES = [
  /^Auto-merge merged\b/u,
];
/** A notice that says something is still under way: `checks running since 10:31Z`. */
const FOLLOWED_RUNNING_TITLE = /\b(?:running|pending|queued|in progress)\b/iu;

/**
 * A notice's lead naming the PR its line's ref names already
 * (`…/botiverse/slock#17118`): `GitHub botiverse/slock PR 17118: `,
 * `botiverse/slock PR 17118 `, `botiverse/slock PR 17118's `; null for a ref
 * that names no `<owner>/<repo>#<n>`. A lead naming another PR is kept.
 */
function samePrLead(target: string): RegExp | null {
  const match = /\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d+)$/u.exec(target);
  if (!match) return null;
  const pr = `${match[1]!.replace(/[.]/gu, "\\.")} PR ${match[2]}`;
  return new RegExp(`^(?:GitHub ${pr}: |${pr}(?:'s)? )(?=\\S)`, "u");
}

function followedText(text: string, target?: string): string {
  const lead = target ? samePrLead(target) : null;
  const folded = (lead ? foldAgentOneLineText(text).replace(lead, "") : foldAgentOneLineText(text)).replace(/"/g, "'");
  return folded.length > WORKER_END_FOLLOWED_TITLE_MAX_CHARS ? `${folded.slice(0, WORKER_END_FOLLOWED_TITLE_MAX_CHARS - 1).replace(/[\uD800-\uDBFF]$/u, "")}…` : folded;
}

function followedClock(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? "--:--Z" : `${date.toISOString().slice(11, 16)}Z`;
}

/** `app:a, app:b`, cut at WORKER_END_FOLLOWED_REFS_MAX_CHARS (`, …`). */
function followedRefs(items: readonly WorkerFollowedItem[]): string {
  let refs = "";
  for (const [index, item] of items.entries()) {
    const next = `${index > 0 ? ", " : ""}${item.target}`;
    if (refs.length + next.length > WORKER_END_FOLLOWED_REFS_MAX_CHARS) return `${refs}, …`;
    refs += next;
  }
  return refs;
}

/** Whether a followed item needs no one any more (FOLLOWED_DONE_TITLES). */
export function workerFollowedItemDone(item: WorkerFollowedItem): boolean {
  const last = item.last;
  return Boolean(last && (last.closed || FOLLOWED_DONE_TITLES.some((title) => title.test(foldAgentOneLineText(last.title)))));
}

/**
 * #22: an end item's line for the other conversations the Worker held (its
 * head names its first), with what each hands back as the head says it
 * (Sage's wording): `w1 also held #ops:#9 (2 messages it had not handled
 * come to you next, as messages) and #eng:abcd1234: they are yours again
 * too.`; null for none.
 */
export function workerEndOtherHeldLine(worker: string, others: ReadonlyArray<{ object: string; handedBack: number }>): string | null {
  if (others.length === 0) return null;
  const named = others.map(({ object, handedBack }) => {
    const clause = workerHandedBackClause(handedBack);
    return clause ? `${object} (${clause})` : object;
  });
  const list = named.length === 1 ? named[0]! : `${named.slice(0, -1).join(", ")} and ${named.at(-1)}`;
  return `${worker} also held ${list}: ${others.length === 1 ? "it is" : "they are"} yours again too.`;
}

/**
 * An end item's lines for the app items the Worker followed; null for none.
 * Without a notice on any: one line naming them. With one: what still needs
 * someone first, under `Left open:` (the WORKER_END_FOLLOWED_SHOWN_MAX newest
 * notices, then ones with none; each notice with the step that reads it
 * again, `raft message read --target "agent-event:<id>"`), the rest by address;
 * then the closed or green ones by address (`Done:`).
 */
export function workerFollowedEndLine(worker: string, items: readonly (string | WorkerFollowedItem)[]): string | null {
  if (items.length === 0) return null;
  const all = items.map((item) => (typeof item === "string" ? { target: item } : item));
  if (!all.some((item) => item.last)) {
    const named = all.map((item) => item.target);
    return named.length === 1
      ? `${worker} followed ${named[0]}: its notices come to you again.`
      : `${worker} followed ${named.join(", ")}: their notices come to you again.`;
  }
  const time = (item: WorkerFollowedItem) => (item.last ? Date.parse(item.last.at) || 0 : -1);
  const ordered = all.map((item, index) => ({ item, index }))
    .sort((a, b) => time(b.item) - time(a.item) || a.index - b.index)
    .map(({ item }) => item);
  const open = ordered.filter((item) => !workerFollowedItemDone(item));
  const done = ordered.filter(workerFollowedItemDone);
  const lines = [all.length === 1
    ? `${worker} opened or followed this app item; its notices come to you again.`
    : `${worker} opened or followed these app items; their notices come to you again.`];
  if (open.length > 0) {
    lines.push("Left open:");
    for (const item of open.slice(0, WORKER_END_FOLLOWED_SHOWN_MAX)) {
      const last = item.last;
      if (!last) {
        lines.push(`  ${item.target}: no notice yet.`);
        continue;
      }
      // The notice this line sums up, as it can be read again (an item's own read says only "Nothing unread" once read).
      const see = last.event && /^[0-9a-f]{8}$/u.test(last.event) ? ` See: ${cmd(H.messageRead({ target: `agent-event:${last.event}` }))}` : "";
      const name = last.objectTitle ? ` "${followedText(last.objectTitle)}"` : "";
      const state = FOLLOWED_RUNNING_TITLE.test(last.title)
        ? `${followedText(last.title, item.target)} since ${followedClock(last.since ?? last.at)}`
        : `${followedText(last.title, item.target)} (${followedClock(last.at)})`;
      lines.push(`  ${item.target}${name}: ${state}.${see}`);
    }
    const rest = open.slice(WORKER_END_FOLLOWED_SHOWN_MAX);
    if (rest.length > 0) lines.push(`  and ${rest.length} more: ${followedRefs(rest)}`);
  }
  if (done.length > 0) lines.push(`Done: ${followedRefs(done)}`);
  return lines.join("\n");
}

// ── raft worker end ──

export function formatWorkerEnded(object: string, parentHandle: string, waitingOn?: string | null): string {
  const parent = atHandle(parentHandle);
  return waitingOn
    ? `Ended. ${object} is ${parent}'s again; when ${atHandle(waitingOn)} answers, ${parent} gets it with your note. End your turn now.`
    : `Ended. ${object} is ${parent}'s again. End your turn now.`;
}

export const WORKER_END_ONE_OF = "Give exactly one of --done, --waiting-on @<name>, --stopped-by @<name>.";
export const WORKER_END_EMPTY = "The text is empty. Write on stdin what came of it, or where you stopped.";
export const WORKER_END_DONE_NEEDS_SECTION = "--done needs a \"Worth remembering:\" section, even if it only says \"nothing\".";
export const WORKER_END_WAITING_NEEDS_NAME = "--waiting-on needs a name, e.g. --waiting-on @alice.";
/** Not on the page: `--stopped-by` with no name (the page has the --waiting-on one only). */
export const WORKER_END_STOPPED_NEEDS_NAME = "--stopped-by needs a name, e.g. --stopped-by @bob.";

/** Whether an `end --done` text has its "Worth remembering:" section (a line that starts with it). */
export function hasWorthRememberingSection(text: string): boolean {
  return /^\s*Worth remembering:/imu.test(text);
}

/** `end --done`'s item: its text quoted (what came of it, then "Worth remembering:"). */
export function formatWorkerDoneItem(input: { worker: string; object: string; text: string; handedBack: number }): WorkerInboxItemText {
  return {
    head: `${input.worker} (${input.object}) ended: done.`,
    quote: input.text,
    tail: `${input.object} is yours again${handedBackClause(input.handedBack)}.`,
  };
}

/** The same clause as an end item's (agentText/workers.ts), after a semicolon; empty for none. */
function handedBackClause(count: number): string {
  if (count <= 0) return "";
  return count === 1
    ? "; 1 message it had not handled comes to you next, as a message"
    : `; ${count} messages it had not handled come to you next, as messages`;
}

/** `@alice` from `alice` or `@alice`, as the texts name a person; null for no name. */
export function workerPersonHandle(raw: string | undefined | null): string | null {
  const name = (raw ?? "").trim().replace(/^@+/u, "");
  return /^[\p{L}\p{N}_.-]+$/u.test(name) ? `@${name}` : null;
}

function atHandle(handle: string): string {
  return handle.startsWith("@") ? handle : `@${handle}`;
}

// ── The Worker's first input ──

/**
 * The daemon's frame, then the brief: the Worker's first input. `taskTitle`: the task's, for a task conversation.
 * #22 part 7: the standing prompt names no conversation (what a Worker holds changes while it runs), so
 * what it said about the start's own moved here: a task's source thread (`sourceThread`, and the Workers
 * sharing it, `sharedWith`), that Stamp records this conversation, and where else it may post (`also`).
 */
export function formatWorkerFrame(input: { parentHandle: string; object: string; kind: "task" | "thread"; taskTitle?: string | null; brief: string; sourceThread?: string | null; sharedWith?: readonly WorkerSharingSource[] | null; also?: readonly string[] | null }): string {
  const parent = atHandle(input.parentHandle);
  const object = input.object;
  const head = input.kind === "task"
    ? [
        `You are working for ${parent} on one task conversation: ${object}${input.taskTitle ? ` (task ${JSON.stringify(input.taskTitle)})` : ""}.`,
        `People there see your messages as ${parent}'s. Do not say you are a Worker unless someone asks you directly.`,
        `You hold ${object}, and you can read and write only in what you hold. Read it first: ${cmd(H.taskRead({ ref: object }))} (the latest page; to go further back, use the command it prints). Reply with ${cmd(H.taskReply(object))}.`,
        ...(input.sourceThread ? [workerFrameSourceThreadLine(parent, input.sourceThread, input.sharedWith ?? [])] : []),
        `If someone else marks the task done or cancels it (a system line in the conversation says so), stop and end at once: ${cmd(H.workerEnd({ how: "stopped_by", who: "@<who did it>" }))}, one line on where you stopped.`,
      ]
    : [
        // Not on the page: the thread variant's first line (the page replaces only the reading line).
        `You are working for ${parent} on one thread: ${object}.`,
        `People there see your messages as ${parent}'s. Do not say you are a Worker unless someone asks you directly.`,
        `You hold ${object}, and you can read and write only in what you hold. Read it first: ${cmd(H.messageRead({ target: object }))} (the latest page; to go further back, use the command it prints). Reply with ${cmd(H.messageSend({ target: object }))}.`,
      ];
  // Sage's wording: Stamp 0.59+ reads the Worker's RAFT_CONVERSATION_FILE (#22 part 6b), its one full conversation;
  // 0.55 to 0.58 read RAFT_CONVERSATION, fixed at launch to the start's. The notice that makes it two says how to name one.
  head.push(`A pull request you open with Stamp (stamp pr create, Stamp 0.59 or later) is recorded for ${object} while it is the only conversation you hold: its notices (CI, reviews, merge) come to you, not to ${parent}, until you end. Stamp 0.55 to 0.58 records ${object} for every pull request you open.`);
  if (input.also?.length) head.push(workerFrameAlsoLine(parent, input.also));
  const brief = `Brief from ${parent}:\n  │ ${indentAgentBodyContinuationLines(input.brief.trim())}`;
  return [head.join("\n"), brief, workerFrameCommon(parent, object).join("\n")].join("\n\n");
}

/** A task's source thread, as the frame says it (moved from the standing prompt, #22 part 7). */
function workerFrameSourceThreadLine(parent: string, sourceThread: string, sharedWith: readonly WorkerSharingSource[]): string {
  return `The thread the task was created from, ${sourceThread}, is where it was asked: you may read and post there too (${cmd(H.messageRead({ target: sourceThread }))}, ${cmd(H.messageSend({ target: sourceThread }))}). Its new messages go to ${parent}, not to you: read it before you post your result there, so you see what was added meanwhile.`
    + (sharedWith.length > 0 ? ` It is shared with ${formatWorkerSharers(sharedWith)}, on a task from the same message: read it before you post there.` : "");
}

/** `--also` at the start, as the frame says it (moved from the standing prompt, #22 part 7). */
function workerFrameAlsoLine(parent: string, also: readonly string[]): string {
  return `${parent} also lets you post in ${also.join(", ")}: ${cmd(H.messageSend({ target: "<it>" }))} (${cmd(H.taskReplyName())} for a task). Posting only: you cannot read there, its new messages go to ${parent}, and each post is listed for ${parent} when you end.`;
}

/** The frame's lines after the brief (`waitingIn`: where `--waiting-on` is for: its conversation). */
function workerFrameCommon(parent: string, waitingIn: string): string[] {
  return [
    "New messages there come to you as messages usually do. Handle them yourself.",
    "Do not ask whether to do something: do it.",
    `Do not write memory files. Put what is worth remembering in ${cmd(H.workerEnd({ how: "done" }))}.`,
    "Put any file that must outlive you where the brief says, never only in your working directory: it is deleted when you end.",
    `Reach ${parent} in these cases, with the text on stdin:`,
    `  ${cmd(H.workerReport("out_of_scope"))}    someone wants something outside your conversation: quote them`,
    `  ${cmd(H.workerReport("needs_decision"))}  it needs someone who is not in your conversation, or ${parent}'s own say`,
    `  ${cmd(H.workerReport("needs_parent"))}    you need something only ${parent} has: its memory, an agreement made elsewhere, a credential`,
    `Besides those cases, keep ${parent} current with ${cmd(H.workerReport("progress"))}: one short line. It does not wake ${parent}; each one replaces the one before.`,
    `The test: if ${parent} were asked about this work elsewhere right now, would it answer wrong? Then send one. Yes: a person changed their mind, something was decided, the direction changed, you are stuck. No: the ordinary back-and-forth.`,
    "If the brief says how often to report progress, do that.",
    `After a report, keep working on what you can. If nothing is left until ${parent} answers, finish your turn and do not run ${cmd(H.workerEnd())}: the answer comes to you as a message. --waiting-on is only for someone you asked in ${waitingIn}, never ${parent}.`,
    "End with one of these, the text on stdin:",
    `  ${cmd(H.workerEnd({ how: "done" }))}               the work is finished: what came of it, then a "Worth remembering:" section`,
    `  ${cmd(H.workerEnd({ how: "waiting_on" }))} you asked someone there and are waiting: where you stopped, what to do once they answer`,
    `  ${cmd(H.workerEnd({ how: "stopped_by" }))} a person told you to stop: end at once, one line on where you stopped. Do not decide what they meant`,
    `Messages from ${parent} about this work come from worker:parent; answer them with ${cmd(H.workerReport())}, not in the conversation.`,
    "When a send is held because new messages arrived, read them first, as usual.",
  ];
}

/**
 * #22: the first input of a Worker that starts holding no conversation: the
 * brief, and that its parent hands it conversations later (each a
 * `worker:parent` line naming it); then the frame's usual lines. A draft for
 * Sage's review.
 */
export function formatWorkerFrameWithoutConversation(input: { parentHandle: string; brief: string; also?: readonly string[] | null }): string {
  const parent = atHandle(input.parentHandle);
  const head = [
    `You are working for ${parent}. You hold no conversation yet: work on the brief. When ${parent} hands you a conversation, a line from worker:parent names it and how to read it; read it first.`,
    `People there see your messages as ${parent}'s. Do not say you are a Worker unless someone asks you directly.`,
    `When you are finished with one conversation and not with the rest: ${cmd(H.workerEnd({ how: "done", object: "<conversation>" }))} gives back that one.`,
    ...(input.also?.length ? [workerFrameAlsoLine(parent, input.also)] : []),
  ];
  const brief = `Brief from ${parent}:\n  │ ${indentAgentBodyContinuationLines(input.brief.trim())}`;
  return [head.join("\n"), brief, workerFrameCommon(parent, "a conversation you hold").join("\n")].join("\n\n");
}

// ── The parent's system prompt ──

/** The parent's "## Workers" section, word for word for local and hosted agents. */
export const PARENT_WORKERS_PROMPT_SECTION = `## Workers
You can hand a thread or a task conversation to a Worker on this Computer: ${cmd(H.workerStart())}.
Decide each time. Defaults (your owner may change them):
1. You took on a task: hand out its task conversation.
2. A thread needs work done (looking things up, changing, running something), or will take more than one round: hand it out.
3. Do it yourself instead when one or two sentences answer it, it takes only a few minutes, it is a review or judgement someone asked of you, or you are in a back-and-forth with someone there right now (finish that first).
Pass --rule with the rule you used.
Choose its model each time (--model, --effort): work with clear bounds that follows rules (checking, summarising, collecting) on a cheaper or faster model or a lower effort; judgement, design, or something important said to people on your own model (leave out --model). If its result falls short, stop it and start it again on your own model. ${cmd(H.workerRuntimes())} lists what this Computer offers.
Once handed out, the conversation is the Worker's: you get none of its messages and cannot write there until it ends or you stop it.
To have a Worker say or do something: ${cmd(H.workerSend("<worker>"))}. To hand it another conversation or take one back: ${cmd(H.workerDelegate("<worker>", ["<conversation>"]))}, ${cmd(H.workerUndelegate("<worker>", ["<conversation>"]))}. To end it and take back everything it holds: ${cmd(H.workerStop("<worker>"))}.
While it is out, the conversation shows in your inbox as 'with w1', not as unread; to know what happened, read its reports (worker:<id> in your inbox) or run ${cmd(H.workerList())}.
A Worker's progress lines do not wake you; the latest shows in ${cmd(H.workerList())} and on its conversation's row in ${cmd(H.inboxList())}. Say in the brief how often you want them ("each step", "only at the end").
Details: ${cmd(H.manualGetTopic("worker"))}`;

// ── When a person says stop ──

/** The stop list (page v16): a person's message that is one of these, or starts with one followed by punctuation, stops the Worker's turn at once. */
export const WORKER_STOP_WORDS = ["stop", "cancel", "never mind", "停", "停下", "先停", "别做了", "不用了", "算了", "取消"] as const;

const EDGE_PUNCTUATION = /^[\p{P}\p{S}\s]+|[\p{P}\p{S}\s]+$/gu;

/**
 * Whether a person's message is an explicit stop: after trimming punctuation
 * at both ends the whole message is a stop word, or the message starts with
 * one directly followed by punctuation. "stop the build?" does not match;
 * "停，先别发" does. Case-insensitive for the English words.
 */
export function isWorkerStopMessage(content: string): boolean {
  const text = content.trim().toLowerCase();
  const whole = text.replace(EDGE_PUNCTUATION, "");
  for (const word of WORKER_STOP_WORDS) {
    if (whole === word) return true;
    if (text.startsWith(word) && /^[\p{P}]/u.test(text.slice(word.length))) return true;
  }
  return false;
}
