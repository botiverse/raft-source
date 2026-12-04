// `raft worker` output: the shared texts (agentText/workerCli.ts and
// workers.ts, verbatim from the reviewed page) registered as AX surfaces.
import type { WorkerDelegateRow, WorkerListRow, WorkerReportKind, WorkerRunsOn, WorkerRuntimeRow, WorkerSharingSource, WorkerUndelegateRow } from "@botiverse/raft-shared/src/agentText/workerCli";
import type { WorkerHandBackRead } from "@botiverse/raft-shared/src/agentText/workers";
import {
  formatWorkerAlsoGranted,
  formatWorkerDelegated as sharedDelegated,
  formatWorkerEndedHolding,
  formatWorkerGaveBack as sharedGaveBack,
  formatWorkerSentWithoutConversation,
  formatWorkerStartedWithoutConversation as sharedStartedEmpty,
  formatWorkerStoppedHolding,
  formatWorkerUndelegated as sharedUndelegated,
  formatWorkerEnded as sharedEnded,
  formatWorkerFollowed as sharedFollowed,
  formatWorkerList,
  formatWorkerRuntimes,
  formatWorkerReported as sharedReported,
  formatWorkerSent as sharedSent,
  formatWorkerStarted as sharedStarted,
  NO_WORKERS,
  noWorkerHoldsText,
  WORKER_RUNTIMES_DAEMON_TOO_OLD,
} from "@botiverse/raft-shared/src/agentText/workerCli";
import { formatWorkerStopResult } from "@botiverse/raft-shared/src/agentText/workers";
import { foldAgentOneLineText } from "@botiverse/raft-shared/src/agentCliSurface";

import { axSurface } from "../../core/renderer";

export const formatWorkerStarted = axSurface(
  "`raft worker start` success: the object is with the new Worker now, on this runtime and model, and its messages go to it; a task's thread it was asked in stays with the caller, and which other Workers share that thread; the conversations it may also post in (--also).",
  (object: string, worker: string, sourceThread?: string | null, runsOn?: WorkerRunsOn | null, sharedWith?: readonly WorkerSharingSource[] | null, also?: readonly string[]): string =>
    `${sharedStarted(object, worker, sourceThread, runsOn, sharedWith)}${also?.length ? ` ${formatWorkerAlsoGranted(also)}` : ""}`,
  {
    examples: [
      { title: "task conversation", args: ["#eng:#7", "w1", "#eng:aaaa1111", { runtime: "claude", model: "claude-opus-5-5", sameAsYours: true }] },
      { title: "second task from the same message", args: ["#eng:#8", "w2", "#eng:aaaa1111", { runtime: "claude", model: "claude-opus-5-5", sameAsYours: true }, [{ worker: "w1", object: "#eng:#7" }]] },
      { title: "thread", args: ["#eng:bbbb2222", "w1"] },
      { title: "another model and effort", args: ["#eng:bbbb2222", "w1", null, { runtime: "claude", model: "claude-sonnet-5-5", effort: "low" }] },
      { title: "may also post elsewhere (--also)", args: ["#eng:bbbb2222", "w1", null, null, null, ["#eng", "#ops:5be3e1aa"]] },
    ],
  },
);

export const formatWorkerStartedWithoutConversation = axSurface(
  "`raft worker start` without a target (#22) success: the new Worker runs its brief, on this runtime and model, and holds no conversation until it is handed one (the command); the conversations it may also post in (--also).",
  (worker: string, runsOn?: WorkerRunsOn | null, also?: readonly string[]): string =>
    `${sharedStartedEmpty(worker, runsOn)}${also?.length ? ` ${formatWorkerAlsoGranted(also)}` : ""}`,
  {
    examples: [
      { title: "no conversation", args: ["w1", { runtime: "claude", model: "claude-opus-5-5", sameAsYours: true }] },
      { title: "with --also", args: ["w1", null, ["#announcements"]] },
    ],
  },
);

export const formatWorkerDelegateAnswer = axSurface(
  "`raft worker delegate` (#22): per conversation, in the order given: handed over (and what links to it: a thread's tasks, nobody's with the command to hand them too, or another Worker's; a task's source thread and who receives it), post-only, already held, or not delegated with the daemon's reason.",
  (worker: string, rows: readonly WorkerDelegateRow[]): string => sharedDelegated(worker, rows),
  {
    examples: [
      {
        title: "a thread, its tasks",
        args: ["w1", [{ target: "#eng:5be3e1aa", outcome: "delegated", object: "#eng:5be3e1aa", mode: "full", linked: [{ target: "#eng:#7", relation: "task_of_thread", holder: null }, { target: "#eng:#8", relation: "task_of_thread", holder: null }, { target: "#eng:#9", relation: "task_of_thread", holder: "w2" }] }]],
      },
      { title: "a task, its source thread", args: ["w1", [{ target: "#eng:#7", outcome: "delegated", object: "#eng:#7", mode: "full", linked: [{ target: "#eng:5be3e1aa", relation: "source_thread", holder: null }] }]] },
      { title: "post-only", args: ["w1", [{ target: "#announcements", outcome: "delegated", object: "#announcements", mode: "post" }]] },
      {
        title: "one held elsewhere, one handed over",
        args: ["w1", [
          { target: "#eng:#7", outcome: "refused", code: "held", error: "#eng:#7 is with w2.\nNext: take it back there first: raft worker undelegate w2 \"#eng:#7\"" },
          { target: "#ops:5be3e1aa", outcome: "delegated", object: "#ops:5be3e1aa", mode: "full" },
        ]],
      },
      { title: "a thread whose tasks could not be read", args: ["w1", [{ target: "#eng:5be3e1aa", outcome: "delegated", object: "#eng:5be3e1aa", mode: "full", threadTasksUnread: true }]] },
      { title: "already held", args: ["w1", [{ target: "#eng:#7", outcome: "already", object: "#eng:#7", mode: "full" }]] },
    ],
  },
);

export const formatWorkerUndelegateAnswer = axSurface(
  "`raft worker undelegate` (#22): per conversation: taken back (how many messages it had not handled come next, and where to read them), post-only taken back, not held, or not taken back with the daemon's reason; then what the Worker keeps, or that it holds none and runs on.",
  (worker: string, rows: readonly WorkerUndelegateRow[], objects: readonly string[], postOnly?: readonly string[]): string => sharedUndelegated(worker, rows, objects, postOnly ?? []),
  {
    examples: [
      { title: "one back, it keeps the other", args: ["w1", [{ target: "#eng:#7", outcome: "undelegated", object: "#eng:#7", mode: "full", handedBack: 1, reads: [{ target: "#eng:#7", kind: "task", afterSeq: 2290114 }] }], ["#ops:5be3e1aa"]] },
      { title: "its last one", args: ["w1", [{ target: "#eng:#7", outcome: "undelegated", object: "#eng:#7", mode: "full", handedBack: 0 }], []] },
      { title: "post-only, and one it does not hold", args: ["w1", [{ target: "#announcements", outcome: "undelegated", object: "#announcements", mode: "post" }, { target: "#eng:#9", outcome: "not_held" }], ["#eng:#7"]] },
    ],
  },
);

export const formatWorkerListing = axSurface(
  "`raft worker list`: one line per Worker (object, what it is doing, for how long, its rule, whom it waits for, the app items it follows, its latest progress line), or that there is none.",
  (rows: readonly WorkerListRow[], filter: string | null): string => (rows.length > 0 ? formatWorkerList(rows).join("\n") : filter ? noWorkerHoldsText(filter) : NO_WORKERS),
  {
    examples: [
      {
        title: "two Workers",
        args: [[
          { object: "#eng:#7", worker: "w1", doing: "drafting the migration plan", forMs: 32 * 60_000, rule: "task conversations always go out", runsOn: { runtime: "claude", model: "claude-opus-5-5", sameAsYours: true } },
          { object: "#ops:5be3e1aa", worker: "w2", doing: "asked about the maintenance window", forMs: 7 * 60_000, waitingFor: { who: "@alice", since: "2026-11-21T10:12:00.000Z" } },
        ], null],
      },
      {
        title: "with a progress line",
        args: [[
          { object: "#eng:#7", worker: "w1", doing: "drafting the migration plan", forMs: 32 * 60_000, rule: "task conversations always go out", progress: { text: "@bob moved the window to Sunday; replanning around it.", ageMs: 4 * 60_000 } },
        ], null],
      },
      {
        title: "following an app item",
        args: [[
          { object: "#eng:#7", worker: "w1", doing: "waiting for CI", forMs: 12 * 60_000, follows: ["app:stamp/github/botiverse/slock#16909"] },
        ], null],
      },
      {
        title: "several conversations, and none (#22)",
        args: [[
          { object: "#eng:#7, #ops:5be3e1aa", worker: "w1", doing: "drafting the migration plan", forMs: 32 * 60_000 },
          { object: "no conversation", worker: "w2", doing: "running the benchmark", forMs: 7 * 60_000 },
        ], null],
      },
      { title: "none", args: [[], null] },
      { title: "none holds it", args: [[], "#eng:#7"] },
    ],
  },
);

export const formatWorkerRuntimesListing = axSurface(
  "`raft worker runtimes`: (a daemon that says each runtime's state) a table of the runtimes a Worker can run on here, with state, sign-in, quota and why not; then one line per model a Worker can use here (runtime, model, the caller's own marked, the effort levels it takes and what leaving out --effort gives), or that there is no list to check a model against; then the start command and what leaving out --model/--effort does. null: the daemon is too old to list them.",
  (rows: readonly WorkerRuntimeRow[] | null, turnOnBy?: { owner: string | null } | null): string => (rows === null ? WORKER_RUNTIMES_DAEMON_TOO_OLD : formatWorkerRuntimes(rows, turnOnBy ?? null)),
  {
    examples: [
      {
        title: "a listed runtime",
        args: [[{
          id: "claude",
          yours: true,
          model: "claude-opus-5-5",
          effort: "high",
          models: [
            { id: "claude-opus-5-5", efforts: ["low", "medium", "high", "max"], defaultEffort: "high" },
            { id: "claude-sonnet-5-5", efforts: ["low", "medium", "high"], defaultEffort: "medium" },
            { id: "claude-haiku-5-5", efforts: [] },
          ],
        }]],
      },
      {
        title: "on the runtime's default model",
        args: [[{ id: "grok", yours: true, model: null, effort: "low", defaultModel: "grok-4", models: [{ id: "grok-4", efforts: ["low", "high"] }, { id: "grok-4-fast", efforts: ["low"] }] }]],
      },
      { title: "no list to check against", args: [[{ id: "claude", yours: true, model: "claude-opus-5-5", effort: null, models: null }]] },
      { title: "an older daemon", args: [null] },
      {
        title: "other runtimes (Worker v1 step 2)",
        args: [[
          { id: "claude", yours: true, state: "yours", quota: { kind: "not_checked" }, model: "claude-opus-5-5", effort: "high", models: [{ id: "claude-opus-5-5", efforts: ["low", "high"], defaultEffort: "high" }] },
          { id: "codex", yours: false, state: "ready", signIn: "signed_in", quota: { kind: "used_up", resetsAt: "2026-11-27T14:20:00.000Z" }, model: null, effort: null, defaultModel: "gpt-5.5", models: [{ id: "gpt-5.5", efforts: ["low", "medium", "high"], defaultEffort: "medium" }] },
          { id: "pi", yours: false, state: "ready", signIn: "not_signed_in", quota: { kind: "not_checked" }, model: null, effort: null, models: null },
          { id: "grok", yours: false, state: "not_turned_on", quota: { kind: "not_checked" }, model: null, effort: null, models: null },
          { id: "kimi-sdk", yours: false, state: "not_allowed", quota: { kind: "not_checked" }, model: null, effort: null, models: null },
          { id: "qwen", yours: false, state: "not_installed", model: null, effort: null, models: null },
        ], { owner: "alice" }],
      },
    ],
  },
);

export const formatWorkerSent = axSurface(
  "`raft worker send` success: which Worker it reached, and whether it went into its running turn, starts it now, or waits for the turn's end.",
  // `object` null (#22): the Worker holds no conversation.
  (worker: string, object: string | null, landed?: "into_turn" | "now" | "after_turn" | "interrupted"): string => (object ? sharedSent(worker, object, landed) : formatWorkerSentWithoutConversation(worker, landed)),
  { examples: [{ title: "into its turn", args: ["w1", "#eng:#7", "into_turn"] }, { title: "after its turn", args: ["w1", "#eng:#7", "after_turn"] }, { title: "interrupted", args: ["w1", "#eng:#7", "interrupted"] }, { title: "a Worker with no conversation", args: ["w1", null, "now"] }] },
);

export const formatWorkerStopped = axSurface(
  "`raft worker stop` success: the object is back, how many messages it had not handled come next, and where to read them now.",
  // `objects` (#22): every conversation it held; one: as before.
  (input: { worker: string; objects: readonly string[]; handedBack: number; reads: readonly WorkerHandBackRead[]; kept?: string | null }): string =>
    (input.objects.length === 1 ? formatWorkerStopResult({ ...input, object: input.objects[0]! }) : formatWorkerStoppedHolding(input)),
  {
    examples: [
      { title: "its working directory kept", args: [{ worker: "w1", objects: ["#eng:#7"], handedBack: 0, reads: [], kept: "  workers-ended/w1/scratch, branch main: no upstream, 1 commit not pushed (a1b2c3d)\nIts working directory was kept at workers-ended/w1 (removed after 7 days)." }] },
      { title: "with messages handed back", args: [{ worker: "w1", objects: ["#eng:#7"], handedBack: 2, reads: [{ target: "#eng:#7", kind: "task", afterSeq: 2290114 }] }] },
      { title: "nothing handed back", args: [{ worker: "w2", objects: ["#ops:5be3e1aa"], handedBack: 0, reads: [] }] },
      { title: "several conversations (#22)", args: [{ worker: "w1", objects: ["#eng:#7", "#ops:5be3e1aa"], handedBack: 1, reads: [{ target: "#ops:5be3e1aa", kind: "thread", afterSeq: 2290120 }] }] },
      { title: "no conversation (#22)", args: [{ worker: "w1", objects: [], handedBack: 0, reads: [] }] },
    ],
  },
);

export const formatWorkerReported = axSurface(
  "`raft worker report` success (a Worker): it reached the parent (a progress line: it replaced the last one and wakes no one); keep working.",
  (parentHandle: string, kind: WorkerReportKind = "needs_parent"): string => sharedReported(parentHandle, kind),
  { examples: [{ title: "reported", args: ["tenny", "needs_parent"] }, { title: "progress", args: ["tenny", "progress"] }] },
);

export const formatWorkerEnded = axSurface(
  "`raft worker end` success (a Worker): every conversation it held is the parent's again (or it held none); end the turn now.",
  // `objects` (#22): every conversation it held; one: as before. `warning`: the daemon's line under it (`--done` with commits not pushed), one line whatever it holds.
  (objects: readonly string[], parentHandle: string, waitingOn: string | null, warning: string | null = null): string =>
    `${objects.length === 1 ? sharedEnded(objects[0]!, parentHandle, waitingOn) : formatWorkerEndedHolding(objects, parentHandle, waitingOn)}${warning?.trim() ? `\n${foldAgentOneLineText(warning)}` : ""}`,
  {
    examples: [
      { title: "done or stopped", args: [["#eng:#7"], "tenny", null] },
      { title: "waiting on someone", args: [["#eng:#7"], "tenny", "@alice"] },
      { title: "done with commits not pushed", args: [["#eng:#7"], "tenny", null, "Warning: repos/slock (agent/retry-fix) has 3 commits not pushed. Push before your turn ends, or they stay only on this Computer."] },
      { title: "several conversations (#22)", args: [["#eng:#7", "#ops:5be3e1aa"], "tenny", null] },
      { title: "no conversation (#22)", args: [[], "tenny", null] },
    ],
  },
);

export const formatWorkerGaveBack = axSurface(
  "`raft worker end --object` success (a Worker, #22): that conversation is the parent's again; it keeps the rest and works on, or holds none now and ends when its work is finished.",
  (input: { object: string; keeps: readonly string[]; parentHandle: string; waitingOn?: string | null }): string => sharedGaveBack(input),
  {
    examples: [
      { title: "it keeps one", args: [{ object: "#ops:5be3e1aa", keeps: ["#eng:#7"], parentHandle: "tenny" }] },
      { title: "waiting on someone there", args: [{ object: "#ops:5be3e1aa", keeps: ["#eng:#7"], parentHandle: "tenny", waitingOn: "@alice" }] },
      { title: "its last one", args: [{ object: "#ops:5be3e1aa", keeps: [], parentHandle: "tenny" }] },
    ],
  },
);

export const formatWorkerFollowed = axSurface(
  "`raft worker follow` success (a Worker): the app item's notices come to it while it holds its conversation.",
  (input: { target: string; object: string; already: boolean }): string => sharedFollowed(input),
  {
    examples: [
      { title: "followed", args: [{ target: "app:stamp/github/botiverse/slock#16909", object: "#eng:abcd1234", already: false }] },
      { title: "already followed", args: [{ target: "app:stamp/github/botiverse/slock#16909", object: "#eng:abcd1234", already: true }] },
    ],
  },
);
