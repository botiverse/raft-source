// The values a Computer's refusal holds without a fold at the place it is
// written, file by file, each with the class that says why none of them can
// start a line. refusalSentenceValues.structure.test.ts reads this list: it
// fails for a value that is neither safe by its shape nor listed here, and for
// an entry no sentence holds any more. An entry is the expression's exact
// source text; `×n` when it stands n times in the file.
//
// Before adding an entry, check what the value is. If the caller, a stored
// record, an App or the Server can choose it, it does not belong here: fold
// it where the sentence is composed (`one(value)`, shared `workerOneLine`).

/** Why a value needs no fold where it stands. */
export const REFUSAL_VALUE_CLASSES = {
  N: "a number, or one of a closed set of words (a typed enum, a count, a limit)",
  G: "a value that passed a check on the same line that no line break passes (an anchored pattern)",
  O: "Raft's own text: a field or a table that holds only sentences written in this file, each read at its own place",
  W: "a sentence passed whole: it is composed somewhere this test reads at its own place (the entry's comment names where), and a row of columnZeroGuard.test.ts prints it",
  F: "folded where it is built: the shared builder it goes into folds the values it prints of it, and a row of columnZeroGuard.test.ts prints it",
  B: "a block by design (a note, a line Raft composed): what prints it puts its later lines behind the gutter, and a row of columnZeroGuard.test.ts under \"Workers\" prints it",
  I: "not an answer's text: an attribute of a trace, a counter, an error object kept for a log, a value replaced before the answer is sent",
} as const;

export const ALLOWED_REFUSAL_VALUES: Record<string, Partial<Record<keyof typeof REFUSAL_VALUE_CLASSES, readonly string[]>>> = {
  "agentCredentialProxy.ts": {
    // `failure.responseError`: set to one of three literal sentences (noteLifecycleInvalid…, the upload timeout, the upstream HTTP failure).
    // `failure.suggestedNextAction`: set in one place, to a literal (the upload timeout's step).
    O: ["failure.responseError", "failure.suggestedNextAction"],
    // `scope.text`: a Worker scope refusal, composed in worker/workerScope.ts from worker/workerText.ts (read whole).
    W: ["scope.text"],
    // `upstreamText`: the stand-in body of an upstream answer that is not JSON; its `error` is replaced by notAcknowledged(…) before anything is sent.
    // `refused`: a count in the backfill's trace.
    I: ["upstreamText", "refused"],
  },
  "worker/workerApi.ts": {
    // `text`: the parameter of refused(…): every call of it is read at its own place.
    // `error.message`: a WorkerStartRefused's or a WorkerStartFailed's message, composed in worker/workerStartChecks.ts (their `super(…)` and every `text:` given to them are read).
    // `host.endedText(…)`: workerEndedText of worker/workerText.ts. `gaveBack.refused`: workerLastHoldingRefusal of the same file.
    W: ["text", "error.message ×3", "host.endedText(request.owner) ×5", "gaveBack.refused"],
    // The work state and the ending note go into shared workerEndUnpushedRefusal, which folds the path and the branch it prints and only searches the note.
    // `value` (what text(…) returns) stands for two things: the ending note above, and a start's target handed to shared
    // workerNoOutputAfterRefusal, whose plainFlags repeats a flag only when it is one plain line: a target with a line
    // break is left out of the command, not folded into it.
    F: ["await host.workStateOfWorker(request.owner)", "value"],
  },
  "worker/workerCwd.ts": {
    // The reason of a `--cwd` refusal: one of WorkerCwdRefusalReason's words, from the check or from the table of runtimes above it
    // (#45 `limit.reason`: from workerCwdParentLimitRefusal).
    N: ["reason", "WORKER_CWD_REFUSED_RUNTIMES[places.runtimeId]", "limit.reason"],
  },
  "worker/workerDeliveryQueue.ts": {
    I: ["error"],
  },
  "worker/workerEventLog.ts": {
    I: ["error.name"],
  },
  "worker/workerFocus.ts": {
    I: ["error", "answer.error.name"],
  },
  "worker/workerHost.ts": {
    // `parsed.reason`: why a `--name` was refused, "charset" or "reserved" (parseWorkerLabel).
    N: ["gate.upgrade ×3", "parsed.reason"],
    // `error`: the parameter of a delegate row's refused(code, error, holder): every call of it is read at its own place.
    // `new WorkerStartRefused(…).message`: composed in worker/workerStartChecks.ts.
    // `checked.text`: the `--cwd` refusal, composed in worker/workerCwd.ts (its `{ ok: false, text }` is read).
    W: ["error ×2", "new WorkerStartRefused(\"object_not_delegable\", topLevel ? { topLevel } : { reason: parsed.reason }).message", "checked.text"],
    // `holder.info.name`: the Worker that has the name, into workerLabelTakenRefusal (shared), which prints it as an id or `?`.
    F: ["holder.info.name"],
    I: ["error.name ×2"],
  },
  "worker/workerScope.ts": {
    // `refusal`: the parameter of refusalResponse(…): every call of it is read at its own place.
    W: ["refusal"],
  },
  "worker/workerStartChecks.ts": {
    N: ["detail.reason", "detail.topLevel.kind", "this.startCodexAccess(parent)"],
    // `REFUSAL_TEXT[code](…)`: the table above it; its one entry that prints the conversation folds it.
    O: ["REFUSAL_TEXT[code](detail.object ?? \"it\")"],
    // `detail.text`: every `text:` given to `new WorkerStartRefused(…)` is read at its own place.
    W: ["detail.text"],
  },
  "worker/workerText.ts": {
    N: ["count", "dropped", "max", "input.handedBack ×2"],
    // workerArg: the value is returned bare only when it is a Worker's name (`^w[1-9][0-9]*$`).
    G: ["value"],
    // A note is the parent's or the Worker's own words on its own lines; `heldSeveralLine` is shared workerEndingNoteHeldSeveralLine.
    B: ["input.note ×4", "input.heldSeveralLine"],
  },
};
