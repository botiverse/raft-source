// Test support: one call (or several, by branch) of every text builder in
// worker/workerText.ts, with ordinary one-line values. Two tests read it:
// worker/workerText.pins.test.ts prints each as it is, and
// columnZeroGuard.test.ts puts a hostile text in every string of every call
// (#wg-ax:#81). A builder with no call here fails the pins test.
import * as texts from "../worker/workerText";

export interface WorkerTextCall {
  /** The builder's name, and what tells this call from its others. */
  name: string;
  fn: (...args: never[]) => unknown;
  args: readonly unknown[];
  /**
   * Places in `args` (`0.note`) whose value is a block by design: the builder passes it whole, and what prints it puts
   * its later lines behind the gutter (the rows of columnZeroGuard.test.ts under "Workers"). The guard does not put a
   * hostile text there.
   */
  blocks?: readonly string[];
  /** The text is what the Computer tells a Worker as `@raft` (a system message, its whole text one body), not an answer to a command. */
  toWorker?: true;
}

const TASK = { target: "#eng:#7", kind: "task" } as const;
const THREAD = { target: "#ops:5be3e1aa", kind: "thread" } as const;
const TASK_2 = { target: "#eng:#9", kind: "task" } as const;
const NONE: readonly unknown[] = [];
const ONE = [TASK];
const TWO = [TASK, THREAD];
const TASKS = [TASK, TASK_2];
const THREE = [TASK, THREAD, TASK_2];
const ALSO = ["#announce", "dm:@bob"];
const CONFLICT = { holder: "w2", heldObject: "#eng:#7", collides: "#eng:#7", since: "2026-11-27T09:40:00.000Z" };
const PART = { holder: "w2", heldObject: "#eng:#7", collides: "#eng:aaaa1111" };
const READ = 'raft task read "#eng:#7"';

const call = (name: string, fn: unknown, args: readonly unknown[], blocks?: readonly string[]): WorkerTextCall => ({ name, fn: fn as WorkerTextCall["fn"], args, ...(blocks ? { blocks } : {}) });
const toWorker = (made: WorkerTextCall): WorkerTextCall => ({ ...made, toWorker: true });

export const WORKER_TEXT_CALLS: readonly WorkerTextCall[] = [
  call("workerOutOfScopePostText", texts.workerOutOfScopePostText, ["#eng:#7", "#ops", "ada"]),
  call("workerOutOfScopePostText, with --also", texts.workerOutOfScopePostText, ["#eng:#7", "#ops", "ada", ALSO]),
  call("workerAlsoNotCardsText", texts.workerAlsoNotCardsText, ["#announce", "ada"]),
  call("workerOutOfScopeReadText", texts.workerOutOfScopeReadText, ["#eng:#7", "#ops", "ada"]),
  call("workerAlsoReadText", texts.workerAlsoReadText, ["#announce", "ada"]),
  call("workerReminderText", texts.workerReminderText, []),
  call("workerParentTargetText", texts.workerParentTargetText, ["ada"]),
  call("workerReassignText", texts.workerReassignText, ["ada"]),
  call("workerTaskDeleteText", texts.workerTaskDeleteText, []),
  call("workerTaskAmendText", texts.workerTaskAmendText, ["ada"]),
  call("workerProcText", texts.workerProcText, ["ada"]),
  call("workerStartText", texts.workerStartText, ["ada"]),
  call("workerMarkedDoneText", texts.workerMarkedDoneText, ["#eng:#7"]),
  call("parentWritesIntoDelegatedText", texts.parentWritesIntoDelegatedText, ["#eng:#7", "w1"]),
  call("utcClockText", texts.utcClockText, ["2026-11-27T09:40:00.000Z"]),
  call("delegationConflictText, the conversation itself", texts.delegationConflictText, [CONFLICT, "claude / claude-opus-5-5", true]),
  call("delegationConflictText, a part of it", texts.delegationConflictText, [PART]),
  call("workerWaitingOnParentText", texts.workerWaitingOnParentText, ["#eng:#7", "ada"]),
  call("parentWorkerTargetText", texts.parentWorkerTargetText, ["w1", "#eng:#7"]),
  call("workerObjectReadCommand, a task", texts.workerObjectReadCommand, ["#eng:#7", "task"]),
  call("workerObjectReadCommand, a thread", texts.workerObjectReadCommand, ["#ops:5be3e1aa", "thread"]),
  call("workerReachesOutsideText", texts.workerReachesOutsideText, ["#eng:#7", READ, "ada"]),
  call("workerSearchText", texts.workerSearchText, [READ, "ada"]),
  call("workerReactUnreadText", texts.workerReactUnreadText, ["#eng:#7", "a1b2c3d4", READ]),
  call("workerParentVerbText", texts.workerParentVerbText, ["list", "ada"]),
  call("workerEndedText, not known", texts.workerEndedText, [null]),
  call("workerEndedText, one", texts.workerEndedText, [{ object: "#eng:#7", parentHandle: "ada" }]),
  call("workerEndedText, several", texts.workerEndedText, [{ object: "#eng:#7", objects: ["#eng:#7", "#ops:5be3e1aa", "#eng:#9"], parentHandle: "ada" }]),
  call("workerMarkedClosedText", texts.workerMarkedClosedText, ["#eng:#7"]),
  call("parentChangesDelegatedText", texts.parentChangesDelegatedText, ["#eng:#7", "w1"]),
  call("parentChangesDelegatedText, a claim of several", texts.parentChangesDelegatedText, ["#eng:#7", "w1", true]),
  call("parentTaskCreateIntoDelegatedText", texts.parentTaskCreateIntoDelegatedText, ["#ops:5be3e1aa", "w1"]),
  call("workerArtifactTitleText", texts.workerArtifactTitleText, ["#eng:#7", READ]),
  call("workerArtifactUnseenText", texts.workerArtifactUnseenText, ["#eng:#7", "pt_abc", "ada"]),
  call("workerAttachmentUnseenText", texts.workerAttachmentUnseenText, ["#eng:#7", "ab12cd34", READ]),
  call("workerCardTypeText", texts.workerCardTypeText, ["poll:ask", "ada"]),
  call("workerCardTypeText, no type", texts.workerCardTypeText, ["", "ada"]),
  call("workerCardNotOwnText, a list", texts.workerCardNotOwnText, ["#eng:#7", null]),
  call("workerCardNotOwnText, a card", texts.workerCardNotOwnText, ["#eng:#7", "a1b2c3d4"]),
  ...[["none", NONE], ["one", ONE], ["several", THREE]].flatMap(([how, held]) => [
    call(`workerReachesOutsideHeldText, holding ${how}`, texts.workerReachesOutsideHeldText, [held, "ada", ALSO]),
    call(`workerOutOfScopeReadHeldText, holding ${how}`, texts.workerOutOfScopeReadHeldText, [held, "#ops", "ada", ALSO]),
    call(`workerOutOfScopePostHeldText, holding ${how}`, texts.workerOutOfScopePostHeldText, [held, "#ops", "ada"]),
    call(`workerOutOfScopePostHeldText, holding ${how}, with --also`, texts.workerOutOfScopePostHeldText, [held, "#ops", "ada", ALSO]),
    call(`workerSearchHeldText, holding ${how}`, texts.workerSearchHeldText, [held, "ada"]),
    call(`workerArtifactTitleHeldText, holding ${how}`, texts.workerArtifactTitleHeldText, [held, "ada"]),
    call(`workerArtifactUnseenHeldText, holding ${how}`, texts.workerArtifactUnseenHeldText, [held, "pt_abc", "ada"]),
    call(`workerAttachmentUnseenHeldText, holding ${how}`, texts.workerAttachmentUnseenHeldText, [held, "ab12cd34", "ada"]),
    call(`workerReactUnreadHeldText, holding ${how}`, texts.workerReactUnreadHeldText, [held, "a1b2c3d4", "ada"]),
    call(`workerCardNotOwnHeldText, a list, holding ${how}`, texts.workerCardNotOwnHeldText, [held, null, "ada"]),
    call(`workerCardNotOwnHeldText, a card, holding ${how}`, texts.workerCardNotOwnHeldText, [held, "a1b2c3d4", "ada"]),
    call(`workerMarkedHeldText, done, holding ${how}`, texts.workerMarkedHeldText, ["#eng:#7", "done", held]),
  ]),
  call("workerOutOfScopePostHeldText, holding none, one --also", texts.workerOutOfScopePostHeldText, [NONE, "#ops", "ada", ["#announce"]]),
  call("workerMarkedHeldText, closed, holding two", texts.workerMarkedHeldText, ["#eng:#7", "closed", TWO]),
  call("workerNamesNoConversationText, message read, a thread held", texts.workerNamesNoConversationText, [TWO, "message_read"]),
  call("workerNamesNoConversationText, message read, tasks only", texts.workerNamesNoConversationText, [TASKS, "message_read"]),
  call("workerNamesNoConversationText, message send, tasks only", texts.workerNamesNoConversationText, [TASKS, "message_send"]),
  call("workerNamesNoConversationText, attachment upload", texts.workerNamesNoConversationText, [TASKS, "attachment_upload"]),
  call("workerNamesNoConversationText, artifact push, tasks only", texts.workerNamesNoConversationText, [TASKS, "artifact_push"]),
  call("parentWorkerTargetHeldText, no such Worker", texts.parentWorkerTargetHeldText, ["w9", null]),
  call("parentWorkerTargetHeldText", texts.parentWorkerTargetHeldText, ["w1", ["#eng:#7"]]),
  call("workerAlsoNotAConversationText", texts.workerAlsoNotAConversationText, ["nowhere"]),
  call("workerAlsoHeldText", texts.workerAlsoHeldText, ["#announce", "w2"]),
  call("workerAlsoGrantedText", texts.workerAlsoGrantedText, ["#announce", "w2"]),
  call("workerAlsoTooManyText", texts.workerAlsoTooManyText, [6]),
  call("workerAlsoPostsText, nothing", texts.workerAlsoPostsText, [ALSO, []]),
  call("workerAlsoPostsText", texts.workerAlsoPostsText, [ALSO, [{ target: "#announce", messageId: "a1b2c3d4-0000-4000-8000-000000000000" }, { target: "dm:@bob", messageId: "e5f6a7b8-0000-4000-8000-000000000000" }], 2]),
  toWorker(call("workerSourceSharedText", texts.workerSourceSharedText, [{ sourceThread: "#eng:aaaa1111", worker: "w2", object: "#eng:#9" }])),
  toWorker(call("workerDelegatedText, a task", texts.workerDelegatedText, [{
    parentHandle: "ada", object: "#eng:#7", kind: "task", taskTitle: "Plan it", sourceThread: "#eng:aaaa1111", sharedWith: [{ worker: "w2", object: "#eng:#9" }],
    note: "start with the tests", heldSeveralLine: "Your ending note will be posted in none of them.", holdsSeveral: true,
  }], ["0.note", "0.heldSeveralLine"])),
  toWorker(call("workerDelegatedText, a thread", texts.workerDelegatedText, [{ parentHandle: "ada", object: "#ops:5be3e1aa", kind: "thread" }])),
  toWorker(call("workerDelegatedPostText", texts.workerDelegatedPostText, [{ parentHandle: "ada", object: "#announce", note: "only the summary" }], ["0.note"])),
  toWorker(call("workerUndelegatedText", texts.workerUndelegatedText, [{ parentHandle: "ada", object: "#eng:#7" }])),
  call("workerDelegateHeldText, the conversation itself", texts.workerDelegateHeldText, [CONFLICT]),
  call("workerDelegateHeldText, a part of it", texts.workerDelegateHeldText, [PART]),
  call("workerDelegatePostedByText", texts.workerDelegatePostedByText, ["#announce", "w2"]),
  call("workerDelegateOwnPostText", texts.workerDelegateOwnPostText, ["#announce", "w1"]),
  call("workerDelegatePostHeldText", texts.workerDelegatePostHeldText, ["#eng:#7", "w2"]),
  call("workerDelegatePostNotAConversationText", texts.workerDelegatePostNotAConversationText, ["nowhere"]),
  call("workerDelegateLimitText, full", texts.workerDelegateLimitText, ["w1", "full", 8]),
  call("workerDelegateLimitText, post-only", texts.workerDelegateLimitText, ["w1", "post", 5]),
  call("workerStopHoldsSeveralText", texts.workerStopHoldsSeveralText, ["w1", "#eng:#7", ["#eng:#7", "#ops:5be3e1aa"]]),
  call("workerEndObjectNotHeldText", texts.workerEndObjectNotHeldText, ["#eng:#9", ["#eng:#7", "#ops:5be3e1aa"]]),
  call("workerEndObjectNotHeldText, holding none", texts.workerEndObjectNotHeldText, ["#eng:#9", []]),
  call("workerGaveBackItem, done", texts.workerGaveBackItem, [{ worker: "w1", object: "#eng:#7", how: "done", note: "merged", handedBack: 2, keeps: ["#ops:5be3e1aa"] }], ["0.note"]),
  call("workerGaveBackItem, waiting, keeping none", texts.workerGaveBackItem, [{ worker: "w1", object: "#eng:#7", how: "waiting_on", who: "alice", note: "asked alice", handedBack: 0, keeps: [] }], ["0.note"]),
  call("workerServerTookBackItem", texts.workerServerTookBackItem, [{ worker: "w1", object: "#eng:#7", handedBack: 1, keeps: ["#ops:5be3e1aa"] }]),
  call("workerServerTookBackItem, keeping none", texts.workerServerTookBackItem, [{ worker: "w1", object: "#eng:#7", handedBack: 0, keeps: [] }]),
  ...(["done", "waiting_on", "stopped_by", "stopped_by_person"] as const).map((how) => call(`workerSelfEndWithoutConversationItem, ${how}`, texts.workerSelfEndWithoutConversationItem, [{ worker: "w1", how, who: "alice", note: "nothing left" }], ["0.note"])),
  ...(["daemon", "server", "both"] as const).flatMap((upgrade) => (["parent", "worker"] as const).map((to) => call(`workerLastHoldingRefusal, ${upgrade}, to the ${to}`, texts.workerLastHoldingRefusal, [{ upgrade, worker: "w1", object: "#eng:#7", to }]))),
];

/** Every string in a call's arguments, by its place (`0`, `1.2`, `0.note`, `0.sharedWith.0.worker`). */
export function stringPlaces(args: readonly unknown[]): string[] {
  const places: string[] = [];
  const walk = (value: unknown, at: string): void => {
    if (typeof value === "string") places.push(at);
    else if (Array.isArray(value)) value.forEach((each, index) => walk(each, at ? `${at}.${index}` : String(index)));
    else if (value && typeof value === "object") for (const [key, each] of Object.entries(value)) walk(each, at ? `${at}.${key}` : key);
  };
  walk(args, "");
  return places;
}

/** `args` with the string at `place` replaced. */
export function withStringAt(args: readonly unknown[], place: string, text: string): unknown[] {
  const [head, ...rest] = place.split(".");
  const put = (value: unknown, keys: readonly string[]): unknown => {
    if (keys.length === 0) return text;
    const [key, ...more] = keys;
    if (Array.isArray(value)) return value.map((each, index) => (String(index) === key ? put(each, more) : each));
    return { ...(value as Record<string, unknown>), [key!]: put((value as Record<string, unknown>)[key!], more) };
  };
  return args.map((each, index) => (String(index) === head ? put(each, rest) : each));
}

/** What a builder returned, as text: a sentence as it is, an inbox item's parts on their lines. */
export function workerTextOf(result: unknown): string {
  if (typeof result === "string") return result;
  const item = result as { head?: string; quote?: string | null; tail?: string | null };
  return [`head: ${item.head ?? ""}`, `quote: ${item.quote ?? ""}`, `tail: ${item.tail ?? ""}`].join("\n");
}
