// Worker v1: what reaches a parent agent about its Workers: the end items of
// its `worker:<name>` inbox target, their row in `raft inbox check`, their
// page in `raft inbox read`, the note a Worker leaves for the next message
// of its object, and what `raft worker stop` prints. Verbatim from the
// reviewed surfaces page (drafts/worker-v1-surfaces, Sage's review), with
// only the Worker, the object, the counts and the seqs substituted. The
// daemon writes the items and the note; the CLI prints them.

import { foldAgentOneLineText, indentAgentBodyContinuationLines, replaceAgentLineBreaks } from "../agentMessageText";
import { formatHint, RAFT_HINTS } from "../agentOps/hint";
import { formatUtcTimestamp } from "../utcTimestamp";
import { raftHoldsLineBreak, raftOneLineValue } from "./attachedFramesWrite";
import { parseTaskStatusLine } from "./taskStatusLine";
import type { WorkerEndReport, WorkerEventEndReason } from "../workerEvents";

/** Why a Worker ended, as its end item says it (the reasons phase 2a writes; `end --done/--waiting-on/--stopped-by` come with phase 2c). */
export type WorkerEndItemReason =
  | { kind: "exited"; code: number | null }
  /**
   * Ended by a signal: its name (`SIGKILL`) only when the runtime reported it;
   * otherwise the shell's 128+n exit code it was inferred from (`137`); neither
   * when the daemon could not tell.
   */
  | { kind: "killed"; signal: string | null; exitCode?: number | null }
  | { kind: "parent_restarted" }
  | { kind: "daemon_restarted" }
  /** Its `--expires-in` ran out: the lifetime it was given, as `8h`, `90m` (formatWorkerDuration). */
  | { kind: "expired"; duration: string }
  /** A turn failed: OAR's failure class (`quota`, `auth`, ...), and for a usage limit when it resets, where the runtime said. */
  | { kind: "turn_failed"; failure: string; resetsAt?: string; reason?: string }
  /** Its parent moved to another Computer: the move stopped it there (its files moved with the workspace). */
  | { kind: "parent_moved" }
  /** S-8: its parent's Codex access changed to one it ran outside of (another runtime, or another Codex access). */
  | { kind: "codex_access_changed" }
  /** #40: the directory it started in (`--cwd`) was gone when it was to take its next input; `path` as the start resolved it. */
  | { kind: "cwd_gone"; path: string }
  /** #45 (Tenny ecf3fa74): the directory it started in is still there but leads elsewhere (`now`: its real path, or the repository outside the workspace). */
  | { kind: "cwd_moved"; path: string; now: string };

function endPhrase(reason: WorkerEndItemReason): string {
  switch (reason.kind) {
    case "exited":
      return reason.code === null ? "its process exited" : `its process exited (code ${reason.code})`;
    case "killed":
      return reason.signal
        ? `its process was killed (${reason.signal})`
        : typeof reason.exitCode === "number" ? `its process was killed (exit code ${reason.exitCode})` : "its process was killed";
    case "parent_restarted":
      return "your process restarted";
    case "daemon_restarted":
      return "this Computer's daemon restarted";
    case "expired":
      return `its ${reason.duration} ran out`;
    case "turn_failed":
      return turnFailedPhrase(reason);
    case "parent_moved":
      return "you moved to another Computer";
    case "codex_access_changed":
      return "your Codex access changed, and it ran outside the new access";
    case "cwd_gone":
      // Sage (f998a997).
      return `the directory it started in is gone (${workerOneLine(reason.path)})`;
    case "cwd_moved":
      // Sage (a4ff5955).
      return `the directory it started in now leads somewhere else (${workerOneLine(reason.path)} is now ${workerOneLine(reason.now)})`;
  }
}

/**
 * `its turn failed: usage limit reached (resets 2026-11-25 14:00Z). A Worker on the same login hits the same limit until then`;
 * a refused login names who fixes it; any other class with OAR's reason, folded to one line and capped (the bare class without one).
 */
function turnFailedPhrase(reason: { failure: string; resetsAt?: string; reason?: string }): string {
  if (reason.failure === "quota") {
    const at = reason.resetsAt ? new Date(reason.resetsAt) : null;
    const valid = at && !Number.isNaN(at.getTime());
    const resets = valid ? ` (resets ${at.toISOString().slice(0, 10)} ${at.toISOString().slice(11, 16)}Z)` : "";
    return `its turn failed: usage limit reached${resets}. A Worker on the same login hits the same limit ${valid ? "until then" : "until it resets"}`;
  }
  if (reason.failure === "auth") return "its turn failed: the runtime's login was refused; the Computer's owner has to sign it in again";
  // The runtime's own words: every line separator folded, not `\s` alone (it misses U+001C to U+001E and U+0085).
  const said = reason.reason === undefined ? undefined : foldAgentOneLineText(reason.reason).replace(/"/g, "'");
  if (!said) return `its turn failed (${reason.failure})`;
  return `its turn failed: ${reason.failure} error: "${said.length > 120 ? `${said.slice(0, 119)}…` : said}"`;
}

/** `2 messages it had not handled come to you next, as messages`, singular for one; empty for none. */
export function workerHandedBackClause(count: number): string {
  if (count <= 0) return "";
  return count === 1
    ? "1 message it had not handled comes to you next, as a message"
    : `${count} messages it had not handled come to you next, as messages`;
}

/**
 * One end item's text: `w1 (#eng:#7) ended: its process exited (code 1). #eng:#7 is yours again; 2 messages it had not handled come to you next, as messages.`
 * The hand-back clause is left out when nothing is handed back. `olderNotHandedBack`:
 * a restart handed back only the newest of what the Worker held; the rest is
 * read from just before the first of them.
 */
export function formatWorkerEndItem(input: {
  worker: string;
  object: string;
  reason: WorkerEndItemReason;
  handedBack: number;
  olderNotHandedBack?: { count: number; read: WorkerHandBackRead } | null;
}): string {
  const clause = workerHandedBackClause(input.handedBack);
  const older = input.olderNotHandedBack && input.olderNotHandedBack.count > 0
    ? ` ${input.olderNotHandedBack.count === 1 ? "1 older one is not handed back: read it with" : `${input.olderNotHandedBack.count} older ones are not handed back: read them with`} ${readCommand(input.olderNotHandedBack.read)}`
    : "";
  return `${input.worker} (${input.object}) ended: ${endPhrase(input.reason)}. ${input.object} is yours again${clause ? `; ${clause}` : ""}.${older}`;
}

/** `{ kind: "stopped" }`: the parent's `raft worker stop` (the head is `w1 was stopped.`). */
export type WorkerEndWithoutConversationReason = WorkerEndItemReason | { kind: "stopped" };

/**
 * #22: the end item's head for a Worker that ended holding no conversation:
 * `w1 ended: its process exited (code 1).`; stopped by the parent, `w1 was
 * stopped.` (#30: no "none comes back" sentence: a Worker with only a brief
 * never held one, so it said nothing on every notice.)
 */
export function formatWorkerEndItemWithoutConversation(input: { worker: string; reason: WorkerEndWithoutConversationReason }): string {
  const what = input.reason.kind === "stopped" ? `${input.worker} was stopped.` : `${input.worker} ended: ${endPhrase(input.reason)}.`;
  return what;
}

/** One repo a Worker worked in, as its end read it (workerWorkState.ts). Paths are relative to the parent's workspace. */
export interface WorkerRepoState {
  path: string;
  /** Null: a detached HEAD. */
  branch: string | null;
  /** Null: none set, or gone. */
  upstream: string | null;
  /** HEAD's short sha (`3f9c2ab`), to find what its pushes started (CI runs); absent: unborn, or not read. */
  head?: string;
  /** Commits not on its upstream (without one: on no remote); null when that could not be read. */
  unpushed: { count: number; shas: string[] } | null;
  changed: number;
  untracked: number;
  /** Git could not read it (it failed, timed out, or refused the repo). */
  error?: true;
  /** A config names filters, which were not run: some of `changed` may be files only a filter would have cleaned. */
  filtered?: true;
}

/** What a Worker left in git when it ended. */
export interface WorkerWorkState {
  /** Read, at most 5: the ones under its working directory first, then where it ran git, newest first. */
  repos: WorkerRepoState[];
  /** Repos found and not read (past the five). */
  more: number;
  /** The time for reading ran out: `repos` is what was read before. */
  incomplete?: "timeout";
  /** The time it had (5 s; less in a move), for the text. */
  budgetMs?: number;
  /** Its working directory was kept (it held work): where, relative to the parent's workspace (`workers-ended/w1`). */
  keptAt?: string;
  /** Where it last ran git (or its first repo), for the `Next:` line when nothing could be read. */
  lastGitDir?: string | null;
}

/** Where a Worker got to: its last progress line (`report --kind progress`), and what it was doing when it ended. */
export interface WorkerLastStep {
  progress: { text: string; at: string } | null;
  /** `raft worker list`'s "doing": `running <command>` or a few words it was saying; null when unknown. */
  doing: string | null;
}

/** Days a kept working directory stays (`workers-ended/<name>`). */
export const WORKER_KEPT_DIR_DAYS = 7;

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

/**
 * ` @ 3f9c2ab`: HEAD's sha when it is pushed (no unpushed commit), what a CI
 * run of its push names; empty otherwise (an unpushed HEAD is named with its
 * unpushed commits) or when it does not read as a sha.
 */
function headText(repo: WorkerRepoState): string {
  return repo.unpushed?.count === 0 && typeof repo.head === "string" && /^[0-9a-f]{7,40}$/u.test(repo.head) ? ` @ ${repo.head}` : "";
}

function repoLine(repo: WorkerRepoState): string {
  const where = `${foldAgentOneLineText(repo.path)}, ${repo.branch ? `branch ${foldAgentOneLineText(repo.branch)}` : "detached HEAD"}${headText(repo)}`;
  // `  repo `: a word of Raft's before the path, so a directory a Worker named never starts the line (the column-0 rule), and a path that itself looks like a row header never follows a list dash.
  if (repo.error) return `  repo ${where}: could not be read`;
  const parts: string[] = [];
  if (!repo.upstream) parts.push("no upstream");
  if (repo.unpushed === null) parts.push("unpushed commits could not be read");
  else if (repo.unpushed.count > 0) {
    const named = repo.unpushed.shas.join(", ");
    const rest = repo.unpushed.count - repo.unpushed.shas.length;
    parts.push(`${plural(repo.unpushed.count, "commit", "commits")} not pushed${named ? ` (${named}${rest > 0 ? ` and ${rest} more` : ""})` : ""}`);
  }
  if (repo.changed > 0) parts.push(`${plural(repo.changed, "changed file", "changed files")}${repo.filtered ? " (may include files changed only by a filter)" : ""}`);
  if (repo.untracked > 0) parts.push(plural(repo.untracked, "untracked file", "untracked files"));
  if (parts.length === 0) parts.push("committed and pushed");
  return `  repo ${where}: ${parts.join(", ")}`;
}

/** Work a repo holds: commits not pushed, changed or untracked files, or it (or its unpushed commits) could not be read (what it holds is unknown). */
export function workerRepoHoldsWork(repo: WorkerRepoState): boolean {
  return repo.error === true || repo.unpushed === null || repo.unpushed.count > 0 || repo.changed > 0 || repo.untracked > 0;
}

/**
 * The lines under an end item's head: where it got to, what it left in git,
 * and one `Next:` line. `Last step (10:42Z): "tests pass". It was running pnpm test.`
 * then `It left work in 2 repos:` with a line per repo, or `Its repos are
 * committed and pushed (...)`, `It ran git in no repo Raft could see.`, or
 * `Its repos could not be read (timed out after 5s).`
 */
export function formatWorkerEndReport(input: { object: string | null; workState: WorkerWorkState | null; lastStep: WorkerLastStep | null; filesMoved?: boolean; filesStayed?: boolean }): string {
  const lines: string[] = [];
  if (input.filesMoved) lines.push("Its files moved with you.");
  // A move's end that finished after the workspace was packed (docs/contracts/worker-migration.md, open item (a)):
  // what it kept is on the Computer the agent moved from, never here.
  else if (input.filesStayed && input.workState?.keptAt) {
    lines.push(`Its files did not move with you: its end finished after your workspace was packed, so its working directory is still on the Computer you moved from, at ${foldAgentOneLineText(input.workState.keptAt)}. It is removed there after ${WORKER_KEPT_DIR_DAYS} days.`);
  }
  const step = input.lastStep;
  const doing = step?.doing?.trim() && step.doing.trim() !== "starting" ? foldAgentOneLineText(step.doing) : null;
  const doingText = doing ? (doing.startsWith("running ") ? `it was ${doing}` : `it last said "${doing}"`) : null;
  if (step?.progress) {
    lines.push(`Last step (${formatUtcClock(step.progress.at)}): "${foldAgentOneLineText(step.progress.text)}".${doingText ? ` ${doingText.charAt(0).toUpperCase()}${doingText.slice(1)}.` : ""}`);
  } else if (doingText) {
    lines.push(`Last step: ${doingText}.`);
  }
  // Without a conversation (#22: it held none), there is nothing it posted to read: no such line.
  const readNext = input.object === null ? null : `Next: read what it posted: ${formatHint(RAFT_HINTS.messageRead({ target: input.object }))}`;
  const state = input.workState;
  if (!state) {
    if (readNext) lines.push(readNext);
    return lines.join("\n");
  }
  const dirty = state.repos.filter(workerRepoHoldsWork);
  const timedOut = state.incomplete === "timeout";
  const after = formatSeconds(state.budgetMs ?? 5_000);
  if (state.repos.length === 0) {
    if (timedOut) {
      lines.push(`Its repos could not be read (timed out after ${after}).`);
      const next = state.lastGitDir ? `Next: cd ${foldAgentOneLineText(state.lastGitDir)} && git status` : readNext;
      if (next) lines.push(next);
      return lines.join("\n");
    }
    lines.push("It ran git in no repo Raft could see.");
  } else if (dirty.length === 0) {
    const named = state.repos.map((repo) => `${foldAgentOneLineText(repo.path)}${repo.branch ? `, ${foldAgentOneLineText(repo.branch)}` : ""}${headText(repo)}`).join("; ");
    lines.push(`Its repos are committed and pushed (${named}).`);
  } else {
    lines.push(`It left work in ${plural(dirty.length, "repo", "repos")}:`);
    for (const repo of dirty) lines.push(repoLine(repo));
  }
  if (state.more > 0) lines.push(`${plural(state.more, "more repo was", "more repos were")} not read.`);
  if (timedOut) lines.push(`Some of its repos could not be read (timed out after ${after}).`);
  if (state.keptAt) lines.push(`Its working directory was kept at ${foldAgentOneLineText(state.keptAt)} (removed after ${WORKER_KEPT_DIR_DAYS} days).`);
  const first = dirty[0];
  if (first) {
    const branch = first.branch ? foldAgentOneLineText(first.branch) : "it";
    const how = first.error ? "then finish it yourself" : first.changed > 0 || first.untracked > 0 ? `then commit and push ${branch}, or finish it yourself` : `then push ${branch}, or finish it yourself`;
    lines.push(`Next: cd ${foldAgentOneLineText(first.path)} && git status, ${how}.`);
  } else if (readNext) {
    lines.push(readNext);
  }
  return lines.join("\n");
}

/** `5s`, `3s`, `0.8s`: how long the read had. */
function formatSeconds(ms: number): string {
  const seconds = Math.max(0, ms) / 1000;
  return seconds >= 1 ? `${Math.round(seconds)}s` : `${seconds.toFixed(1)}s`;
}

/**
 * An end the Worker chose (`raft worker end`) or the parent's `raft worker
 * stop`: its item or the stop's answer gets these lines only when its working
 * directory was kept: the repos that held work, and where it is. Null when it
 * was not kept.
 */
export function formatWorkerKeptLines(state: WorkerWorkState | null): string | null {
  if (!state?.keptAt) return null;
  return [
    ...state.repos.filter(workerRepoHoldsWork).map(repoLine),
    `Its working directory was kept at ${foldAgentOneLineText(state.keptAt)} (removed after ${WORKER_KEPT_DIR_DAYS} days).`,
  ].join("\n");
}

/** Why it ended, as an end report from the server without its text says it (privacy mode). */
function reasonPhrase(reason: WorkerEventEndReason | null): string {
  switch (reason) {
    case "done": return "done";
    case "waiting_on": return "waiting on someone";
    case "stopped_by": return "a person told it to stop";
    case "stopped_by_person": return "a person stopped it in Raft";
    case "stopped": return "it was stopped";
    case "expired": return "it ran out of time";
    case "turn_failed": return "its turn failed";
    case "exited": return "its process exited";
    case "parent_restarted": return "your process restarted";
    case "daemon_shutdown": return "its Computer's daemon stopped";
    case "start_failed": return "it could not start";
    default: return "it ended";
  }
}

/**
 * #40 `cwd_gone` (Sage, f998a997): the end item's next step. `readable`: the end report could still read the repository
 * (the worktree was moved, not deleted), so its report says what it changed and the second sentence is left out.
 */
export function workerCwdGoneNextLine(readable: boolean): string {
  return `Next: its own notes are kept as for any ended Worker${readable ? "." : "; what it changed in that directory went with it."} Start another with --cwd on a directory that exists.`;
}

/** #45 `cwd_moved` (Sage, a4ff5955): the end item's next step. */
export const WORKER_CWD_MOVED_NEXT_LINE = "Next: its own notes are kept as for any ended Worker. Start another with --cwd on the directory you mean.";

/** The row's summary of such a report: `ended: turn failed`. */
export function workerEndItemSummaryFromReason(reason: WorkerEventEndReason | null): string {
  return reason ? `ended: ${reasonPhrase(reason).replace(/^its? /u, "")}` : "ended";
}

/**
 * An end item from a report the server kept as counts only (privacy mode):
 * `w1 (#eng:#7) ended: its turn failed.` then what it left in git, and one
 * Next line. No path, branch or sha: the server has none.
 */
export function formatWorkerEndReportFromCounts(input: { worker: string; /** #22: null, it held no conversation at its end (no read line). */ object: string | null; reason: WorkerEventEndReason | null; counts: WorkerEndReport["counts"] }): WorkerInboxItemText {
  const { counts } = input;
  const lines: string[] = [];
  if (counts.reposWithWork > 0) {
    const parts = [
      counts.unpushed > 0 ? plural(counts.unpushed, "commit not pushed", "commits not pushed") : null,
      counts.changed > 0 ? plural(counts.changed, "changed file", "changed files") : null,
      counts.untracked > 0 ? plural(counts.untracked, "untracked file", "untracked files") : null,
    ].filter((part): part is string => part !== null);
    lines.push(`It left work in ${plural(counts.reposWithWork, "repo", "repos")}${parts.length ? `: ${parts.join(", ")}` : ""}.`);
  } else if (counts.repos > 0) {
    lines.push("Its repos are committed and pushed.");
  }
  if (counts.incomplete) lines.push("Some of its repos could not be read.");
  if (counts.kept) lines.push(`Its working directory was kept in workers-ended/ (removed after ${WORKER_KEPT_DIR_DAYS} days).`);
  if (counts.kept) lines.push(`Next: cd workers-ended/${input.worker} && git status`);
  else if (input.object !== null) lines.push(`Next: read what it posted: ${formatHint(RAFT_HINTS.messageRead({ target: input.object }))}`);
  if (input.object === null) {
    // #22 (as formatWorkerEndItemWithoutConversation's head says it): a draft for Sage.
    return { head: `${input.worker} ended: ${reasonPhrase(input.reason)}.`, tail: lines.length > 0 ? lines.join("\n") : null };
  }
  return { head: `${input.worker} (${input.object}) ended: ${reasonPhrase(input.reason)}. ${input.object} is yours again.`, tail: lines.join("\n") };
}

/**
 * #30 (Sage's wording): why `raft worker end --done` is refused (once: the daemon lets the same command through after), before
 * anything ends, when a repo it worked in has commits not pushed and its
 * ending note does not name that repo's branch (its path, on a detached HEAD).
 * With an upstream: `Not ended: 3 commits on agent/fix (repos/slock) are not
 * pushed. ...`; without one, no count (it would count all the history no
 * remote has): `Not ended: agent/fix (repos/slock) has no upstream, so its
 * commits are not pushed. ...`. Null: nothing to say (pushed, unread, or named).
 * The repos are what the end report reads (workerWorkState.ts): those under its
 * working directory and every repo it ran git in, a worktree elsewhere too
 * (at most five). The path and branch are folded to one line, after Raft's words.
 */
/** Whether `text` names `name` as a whole word (`main` in "on main", not in "remains"; a path or branch may hold `/`, `.`, `-`). */
function namesWhole(text: string, name: string): boolean {
  if (!name) return false;
  for (let at = text.indexOf(name); at !== -1; at = text.indexOf(name, at + 1)) {
    const before = at === 0 ? "" : text[at - 1]!;
    const after = text[at + name.length] ?? "";
    if (!/[\p{L}\p{N}_/-]/u.test(before) && !/[\p{L}\p{N}_/-]/u.test(after)) return true;
  }
  return false;
}

export function workerEndUnpushedRefusal(state: WorkerWorkState, note: string): string | null {
  const repo = state.repos.find((each) => {
    if (each.error || !each.unpushed || each.unpushed.count <= 0) return false;
    return !namesWhole(note, each.branch ?? each.path);
  });
  if (!repo) return null;
  const path = foldAgentOneLineText(repo.path);
  const where = repo.branch ? `${foldAgentOneLineText(repo.branch)} (${path})` : `a detached HEAD in ${path}`;
  const next = "Push them only if your brief says to; otherwise name the branch (on a detached HEAD, the path) in your ending note, or run the same command again to end as it is.";
  if (!repo.upstream) return `Not ended: ${where} has no upstream, so its commits are not pushed. ${next}`;
  const count = repo.unpushed!.count;
  return `Not ended: ${plural(count, "commit", "commits")} on ${where} ${count === 1 ? "is" : "are"} not pushed. ${next}`;
}

function formatUtcClock(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? "--:--Z" : `${date.toISOString().slice(11, 16)}Z`;
}

/** How an end item's row ends: `ended: process exited`, `ended: your process restarted`, `ended: daemon restarted` (phase 2c: `ended: done`, `ended: waiting for @alice`, `ended: stopped by @bob`). */
export function workerEndItemSummary(reason: WorkerEndItemReason | { kind: "done" } | { kind: "stopped" } | { kind: "waiting_on" | "stopped_by"; who: string }): string {
  const who = "who" in reason ? (reason.who.startsWith("@") ? reason.who : `@${reason.who}`) : "";
  switch (reason.kind) {
    case "exited": return "ended: process exited";
    case "killed": return "ended: process killed";
    case "parent_restarted": return "ended: your process restarted";
    case "daemon_restarted": return "ended: daemon restarted";
    case "expired": return "ended: ran out of time";
    case "turn_failed": return "ended: turn failed";
    case "parent_moved": return "ended: you moved to another Computer";
    case "codex_access_changed": return "ended: your Codex access changed";
    case "cwd_gone": return "ended: its directory is gone";
    case "cwd_moved": return "ended: its directory changed";
    case "done": return "ended: done";
    case "stopped": return "ended: stopped";
    case "waiting_on": return `ended: waiting for ${who}`;
    case "stopped_by": return `ended: stopped by ${who}`;
  }
}

/**
 * Phase 2c (`end --waiting-on @alice`): the end item, its note quoted; the
 * same note travels with @alice's answer (formatWorkerNoteLine). With what it
 * had not handled handed back, the count clause comes before the note's line.
 */
export function formatWorkerWaitingOnItem(input: { worker: string; object: string; who: string; note: string; handedBack?: number }): WorkerInboxItemText {
  const who = input.who.startsWith("@") ? input.who : `@${input.who}`;
  const clause = workerHandedBackClause(input.handedBack ?? 0);
  return {
    head: `${input.worker} (${input.object}) ended: waiting for ${who}.`,
    quote: input.note,
    tail: `${input.object} is yours again${clause ? `; ${clause}` : ""}. When ${who} answers, it comes to you with this note.`,
  };
}

/** A `worker:<name>` row in `raft inbox check`: `worker:w1 · 1 unread · #eng:#7 · ended` and its read command. */
export function formatWorkerInboxRow(row: { target: string; unread: number; object: string; summary: string }): string[] {
  // An empty object: the Worker ended holding no conversation (#22), so the row names none.
  // As the other inbox rows: a target or an object that holds a line break is `?` (raftOneLineValue), and a target that does names no read command.
  const head = `${raftOneLineValue(row.target)} · ${row.unread} unread · ${row.object ? `${raftOneLineValue(row.object)} · ` : ""}${row.summary}`;
  return raftHoldsLineBreak(row.target) ? [head] : [head, `  read: ${formatHint(RAFT_HINTS.inboxReadWorker(row.target))}`];
}

/** One item as `raft inbox read --target worker:<name>` prints it: its header, the line, and the Worker's own text indented under it. */
export interface WorkerInboxItemText {
  /** The daemon's line (`w1 (#eng:#7) ended: …`). */
  head: string;
  /** The Worker's own words (a report, an end note), printed under the head, never starting a line. */
  quote?: string | null;
  /** The daemon's closing line (`#eng:#7 is yours again.`). */
  tail?: string | null;
}

export function formatWorkerInboxReadEntry(input: { target: string; itemId: string; createdAt: string } & WorkerInboxItemText): string {
  const header = `[target=${raftOneLineValue(input.target)} msg=${input.itemId.slice(0, 8)} time=${formatUtcTimestamp(input.createdAt)} type=system] ${input.head}`;
  const quote = input.quote?.trim() ? `  │ ${indentAgentBodyContinuationLines(input.quote.trim())}` : null;
  return [header, quote, input.tail ?? null].filter((line): line is string => line !== null && line.length > 0).join("\n");
}

/** The line under the next message of an object that reaches the parent: `  (w1 left a note when it ended at 10:12Z: Asked @alice …)` (it lives beside the message line it goes under). */
export { formatWorkerNoteLine, formatWorkerSourceLine, formatWorkerHandedLine, formatWorkerUnansweredLine, formatWorkerHandedToParentText, type WorkerHandedNote } from "../agentMessageText";

/** Where the handed-back messages of one conversation start: the read command with `--after` the seq just before the first. */
export interface WorkerHandBackRead {
  /** The conversation (`#eng:#7`, a thread, the task's source thread). */
  target: string;
  /** `task`: `raft task read`; `thread`: `raft message read --target`. */
  kind: "task" | "thread";
  afterSeq: number;
}

/** A value the daemon's answer holds (a Worker's name, a conversation), on one line where a sentence of Raft's names it. */
export function workerOneLine(value: unknown): string {
  return replaceAgentLineBreaks(String(value), " ");
}

/**
 * `workerOneLine` for every string inside a value (an object's fields, a list's elements), for what the Computer hands
 * a text builder whole: the start a refusal repeats as a command, the models a refusal lists. Anything that is not a
 * string, a list or a plain object comes back as it is.
 */
export function workerOneLineValues<T>(value: T): T {
  if (typeof value === "string") return workerOneLine(value) as T;
  if (Array.isArray(value)) return value.map((each) => workerOneLineValues(each)) as T;
  if (value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.fromEntries(Object.entries(value).map(([key, each]) => [key, workerOneLineValues(each)])) as T;
  }
  return value;
}

/**
 * The daemon's `kept` lines under a stop's answer: a repo line each (indented), then where the directory was kept. The
 * text is the daemon's, so every line is folded, and a line that is neither a repo line (KEPT_REPO_LINE) nor that one
 * sentence of Raft's stands behind the gutter: nothing in it starts a line at the left.
 */
/** A repo line as repoLine writes it: indented, a path that starts like one, then its branch. */
const KEPT_REPO_LINE = /^ {2}[A-Za-z0-9._~/][^\n]*, (branch |detached HEAD)/u;

export function workerKeptLines(kept: string | null | undefined): string[] {
  if (!kept?.trim()) return [];
  return kept.split("\n")
    .map((line) => (KEPT_REPO_LINE.test(line)
      ? `  ${foldAgentOneLineText(line)}`
      : line.startsWith("Its working directory was kept at ") ? foldAgentOneLineText(line) : `  │ ${foldAgentOneLineText(line)}`))
    .filter((line) => line.trim());
}

function readCommand(read: WorkerHandBackRead): string {
  // The conversation is the daemon's: the command stays on its one line.
  return workerOneLine(formatHint(read.kind === "task"
    ? RAFT_HINTS.taskRead({ ref: read.target, after: read.afterSeq })
    : RAFT_HINTS.messageRead({ target: read.target, after: read.afterSeq })));
}

/** What `raft worker stop` prints: `Took #eng:#7 back from w1. 2 messages it had not handled come to you next, as messages.` and where to read them now. */
export function formatWorkerStopResult(input: { worker: string; object: string; handedBack: number; reads: readonly WorkerHandBackRead[]; kept?: string | null }): string {
  const { sentence, readLine } = workerStopHandBackText(input.handedBack, input.reads);
  // `kept`: the daemon's lines (formatWorkerKeptLines) when its working directory held work; each folded to its own line.
  const kept = workerKeptLines(input.kept);
  return [`Took ${workerOneLine(input.object)} back from ${workerOneLine(input.worker)}.${sentence ? ` ${sentence}` : ""}`, ...(readLine ? [readLine] : []), ...kept].join("\n");
}

/**
 * An item only for a kept working directory nothing else named: a stop's
 * (the agent was stopped, or the answer went before its end), `w1 (#eng:#7)
 * was stopped.`; an end the Worker chose whose item went before a repo was
 * under its directory, `w1 (#eng:#7) left work in its working directory.`;
 * then the kept lines.
 */
export function formatWorkerStoppedKeptItem(input: { worker: string; object: string; kept: string; stopped: boolean }): WorkerInboxItemText {
  return {
    head: input.stopped ? `${input.worker} (${input.object}) was stopped. ${input.object} is yours again.` : `${input.worker} (${input.object}) left work in its working directory.`,
    tail: input.kept,
  };
}

/**
 * A stop's hand-back, as `raft worker stop` says it: the sentence (empty when
 * nothing came back) and the line naming how to read them now (null without).
 */
export function workerStopHandBackText(handedBack: number, reads: readonly WorkerHandBackRead[]): { sentence: string; readLine: string | null } {
  const clause = workerHandedBackClause(handedBack);
  return {
    sentence: clause ? `${clause.charAt(0).toUpperCase()}${clause.slice(1)}.` : "",
    readLine: handedBack > 0 && reads.length > 0 ? `To read them now: ${reads.map(readCommand).join("; ")}` : null,
  };
}

/**
 * A Worker that ended because a person stopped it (`raft worker end
 * --stopped-by @bob`, phase 2c), as its end item says it: "@bob told it to
 * stop.", or "@bob closed the task." when the last lifecycle line it saw in
 * its task conversation was someone marking the task done or cancelling it.
 * Its own line on where it stopped is quoted under the head.
 */
export function formatWorkerStoppedByItem(input: { worker: string; object: string; who: string; closedTask: boolean; note: string; handedBack: number }): WorkerInboxItemText {
  const clause = workerHandedBackClause(input.handedBack);
  const who = input.who.startsWith("@") ? input.who : `@${input.who}`;
  return {
    head: `${input.worker} (${input.object}) ended: ${who} ${input.closedTask ? "closed the task" : "told it to stop"}.`,
    quote: input.note,
    tail: `${input.object} is yours again${clause ? `; ${clause}` : ""}.`,
  };
}

/**
 * Worker v1: a person stopped the Worker from the agent page's Workers panel
 * (`agent:worker:stop`). The parent did nothing itself, so its item says who
 * did, what comes back, and not to hand the conversation out again unasked
 * (Sage, round 1). `who`: a handle, or null when the Server had none to give.
 */
export function formatWorkerStoppedInRaftItem(input: { worker: string; object: string; who: string | null; handedBack: number }): WorkerInboxItemText {
  const who = input.who ? (input.who.startsWith("@") ? input.who : `@${input.who}`) : null;
  const back = input.handedBack <= 0
    ? `${input.object} is back with you; ${input.worker} left nothing unhandled.`
    : input.handedBack === 1
      ? `${input.object} is back with you: the 1 message ${input.worker} had not handled comes to you next.`
      : `${input.object} is back with you: the ${input.handedBack} messages ${input.worker} had not handled come to you next, in order.`;
  return {
    head: `${input.worker} (${input.object}) ended: ${who ?? "someone"} stopped it in Raft.`,
    tail: `${back}\nDo not hand ${input.object} to a new Worker unless ${who ? `${who} asks` : "they ask"} you to.`,
  };
}

/** Its `raft inbox check` row's end: `ended: @alice stopped it in Raft`. */
export function workerStoppedInRaftSummary(who: string | null): string {
  return who ? `ended: ${who.startsWith("@") ? who : `@${who}`} stopped it in Raft` : "ended: stopped in Raft";
}

/**
 * Whether a message is a task conversation's status line saying the task
 * was marked done or closed (cancelled), read with the Server's own wording
 * (taskStatusLine.ts: `✅ Bob moved #7 "…" to Done`, `🚫 … to Closed`); null
 * for a message that is no status line. The actor is the Server's display
 * name, not a handle.
 */
export function taskClosingLifecycleLine(message: { sender_type?: string; content?: string; task_conversation_number?: number }): { closed: boolean; actorName: string } | null {
  if (message.sender_type !== "system" || typeof message.content !== "string") return null;
  const line = parseTaskStatusLine(message.content);
  if (!line) return null;
  return { closed: line.status === "done" || line.status === "closed", actorName: line.actorName };
}

export const IDLE_WITH_WORKERS_PREFIX = "Idle · ";

/**
 * Worker v1: a parent's idle status line while its Workers run (the agent's
 * status in the web): `Idle · w1 working on #eng:#7 since 09:40Z`; several:
 * `Idle · 2 Workers working: #eng:#7, #ops:5be3e1aa`.
 */
export function formatIdleWithWorkers(running: ReadonlyArray<{ name: string; object: string; since: string }>): string {
  if (running.length === 1) {
    const only = running[0]!;
    const date = new Date(only.since);
    const since = Number.isNaN(date.getTime()) ? "" : ` since ${date.toISOString().slice(11, 16)}Z`;
    return `${IDLE_WITH_WORKERS_PREFIX}${only.name} working on ${only.object}${since}`;
  }
  return `${IDLE_WITH_WORKERS_PREFIX}${running.length} Workers working: ${running.map((each) => each.object).join(", ")}`;
}
