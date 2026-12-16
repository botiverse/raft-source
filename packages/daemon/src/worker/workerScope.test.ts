// Worker v1, phase 1c: the proxy's scope for a Worker (by its object) and for
// its parent (no writes into a delegated object), decided per contract route.
// Every refusal is compared word for word with the reviewed surfaces page.
import assert from "node:assert/strict";
import { agentApiContract, artifactLinkId, artifactPagePath, asArtifactId, daemonApiContract } from "@botiverse/raft-shared";
import { parseDelegationObject, type DelegationObject } from "./delegationTable";
import {
  decideParentRequest,
  decideWorkerRequest,
  matchWorkerScopeRoute,
  rewriteParentFocusAnswer,
  rewriteParentInboxPage,
  WORKER_ROUTE_SCOPE,
  workerScopeRouteKeys,
  type ParentScopeView,
  type ScopeDecision,
  type WorkerScopeHolding,
  type WorkerScopeView,
} from "./workerScope";
import { collectShownInResponse, type ShownRefs } from "./workerShown";

// ── The reviewed texts, verbatim from the page (object #eng:#7 / #ops:5be3e1aa, parent @tenny, Worker w1) ──
const POST_OUTSIDE = (object: string, outside: string) => `You can only post in ${object} while it is delegated to you. ${outside} is outside it.\n`
  + `Next: ask @tenny: raft worker report --kind needs_parent, saying what you would post in ${outside} and why (text on stdin).`;
const READ_OUTSIDE = (object: string, outside: string) => `You can only read ${object} while it is delegated to you. ${outside} is outside it.\n`
  + "Next: if someone here asked you for something there, raft worker report --kind out_of_scope, quoting them; if you need what is there for your own work, raft worker report --kind needs_parent.";
const REMINDER = "raft reminder is not available to a Worker.\nNext: if something must happen later, say so when you end (raft worker end --done or --waiting-on).";
const WORKER_PARENT = "worker:parent is where @tenny's messages reach you, not a conversation. To tell @tenny something: raft worker report --kind <kind>, or raft worker end when you are finished.";
const REASSIGN = "You can change the task's status, not who it is assigned to. Reassigning is @tenny's call.\nNext: if it should go to someone else, raft worker report --kind needs_decision.";
const DELETE = "A Worker cannot delete the task.\nNext: if it should be deleted, raft worker report --kind needs_decision.";
const PROC = "raft proc is not available to a Worker: a background job would outlive you.\nNext: to run it in the background, ask @tenny: raft worker report --kind needs_parent. To run it and wait, run it in your own shell instead.";
const START = "raft worker start is not available to a Worker. A Worker cannot hand work to another Worker.\nNext: if this needs more hands, tell @tenny: raft worker report --kind needs_parent.";
const DONE = "Marked #eng:#7 done. Now run raft worker end --done; until then, #eng:#7 stays with you.";
const PARENT_WRITE = "#eng:#7 is with w1. Your messages there would cross its messages.\nNext: have w1 say it: raft worker send \"#eng:#7\"; see what it is doing: raft worker list \"#eng:#7\"; take it back to do it yourself: raft worker stop \"#eng:#7\"";
const PARENT_CHANGE = "#eng:#7 is with w1. Changing it now would cross what w1 is doing.\nNext: see what it is doing: raft worker list \"#eng:#7\"; take it back to do it yourself: raft worker stop \"#eng:#7\"";
const PARENT_CLAIM_SEVERAL = "#eng:#7 is with w1. Changing it now would cross what w1 is doing.\nNothing was claimed.\nNext: see what it is doing: raft worker list \"#eng:#7\"; take it back to do it yourself: raft worker stop \"#eng:#7\"";
const PARENT_TASK_CREATE = "#ops:5be3e1aa is with w2, and a new task from a message there would post into it.\nNext: tell w2 instead: raft worker send \"#ops:5be3e1aa\"; or take it back first: raft worker stop \"#ops:5be3e1aa\"";
const REACHES_OUTSIDE_TASK = "This command reaches outside #eng:#7, the only conversation you can use while it is delegated to you.\nNext: read it with raft task read \"#eng:#7\"; for anything elsewhere, ask @tenny: raft worker report --kind needs_parent.";
const REACHES_OUTSIDE_THREAD = "This command reaches outside #ops:5be3e1aa, the only conversation you can use while it is delegated to you.\nNext: read it with raft message read --target \"#ops:5be3e1aa\"; for anything elsewhere, ask @tenny: raft worker report --kind needs_parent.";
const SEARCH_THREAD = "raft message search is not available to a Worker: it searches the whole server.\nNext: read your conversation instead: raft message read --target \"#ops:5be3e1aa\"; for anything elsewhere, ask @tenny: raft worker report --kind needs_parent.";
const REACT_UNREAD = "You can react only to messages you have read in #ops:5be3e1aa. msg=0badbeef is not one of them.\nNext: if it is in #ops:5be3e1aa, read it first (raft message read --target \"#ops:5be3e1aa\"), then react again.";
const PARENT_VERB = (verb: string) => `raft worker ${verb} is for @tenny, not for a Worker.\nNext: to tell @tenny something, raft worker report --kind <kind>; when you are finished, raft worker end.`;
const CLOSED = "Marked #eng:#7 closed. Now run raft worker end --done; until then, #eng:#7 stays with you.";
const PARENT_WORKER_TARGET = "worker:w1 is a Worker's reports, not a conversation. To tell w1 something: raft worker send w1";

function object(target: string, taskSourceMessageId?: string | null): DelegationObject {
  const parsed = parseDelegationObject({ target, ...(taskSourceMessageId !== undefined ? { taskSourceMessageId } : {}) });
  assert.ok(parsed.ok);
  return parsed.object;
}
const SOURCE = "aaaa1111-0000-4000-8000-000000000001";
/** What a view was shown and recorded (WorkerHost keeps it per Worker, workerShown.ts). */
function shownState() {
  const shown: ShownRefs = { artifacts: new Set(), attachments: new Set() };
  const cards = new Set<string>();
  return {
    shown,
    cards,
    sawArtifact: (id: string) => shown.artifacts.has(id.toLowerCase()),
    sawAttachment: (id: string) => shown.attachments.has(id.toLowerCase()),
    ownCard: (id: string) => cards.has(id),
    recordShown: (text: string) => collectShownInResponse(text, shown),
    recordArtifact: (id: string) => { shown.artifacts.add(id.toLowerCase()); },
    recordCard: (id: string) => { cards.add(id); },
  };
}
/** One full holding (a start's object). */
const full = (held: DelegationObject): WorkerScopeHolding => ({ mode: "full", object: held });
/** A view with these `--also` conversations as post holdings too. */
const withAlso = <View extends WorkerScopeView>(view: View, also: readonly string[]): View => ({ ...view, holdings: [...view.holdings, ...also.map((target): WorkerScopeHolding => ({ mode: "post", object: { kind: "post", target } }))] });
const taskWorker = (seen: string[] = []): WorkerScopeView & ReturnType<typeof shownState> => ({ ...shownState(), holdings: [full(object("#eng:#7", SOURCE))], workerName: "w1", parentHandle: "tenny", sawMessageInScope: (id) => seen.includes(id) });
const threadWorker = (seen: string[] = []): WorkerScopeView & ReturnType<typeof shownState> => ({ ...shownState(), holdings: [full(object("#ops:5be3e1aa"))], workerName: "w1", parentHandle: "tenny", sawMessageInScope: (id) => seen.includes(id) });

function req(method: string, path: string, body: Record<string, unknown> = {}) {
  const url = new URL(path, "http://proxy.local");
  return { method, pathname: url.pathname, query: url.searchParams, body };
}
const refused = (decision: ScopeDecision) => (decision.kind === "refuse" ? decision.text : `allowed: ${JSON.stringify(decision)}`);
const allowed = (decision: ScopeDecision) => assert.equal(decision.kind, "allow", refused(decision));

test("every route the CLI can reach through the proxy is classified, and each route's own path matches it", () => {
  const contractKeys = [...Object.keys(agentApiContract), ...Object.keys(daemonApiContract)].sort();
  assert.deepEqual(Object.keys(WORKER_ROUTE_SCOPE).sort(), contractKeys, "a new route needs a row in WORKER_ROUTE_SCOPE");
  assert.deepEqual([...workerScopeRouteKeys()].sort(), contractKeys);
  for (const route of [...Object.values(agentApiContract), ...Object.values(daemonApiContract)]) {
    const path = route.fullPath.replace(/:[A-Za-z]+/g, "x9f3k2");
    assert.equal(matchWorkerScopeRoute(route.method, path)?.route.key, route.key, `${route.method} ${route.fullPath}`);
  }
  // Exactly the allowed families; everything else is denied.
  const allowedKeys = Object.entries(WORKER_ROUTE_SCOPE).filter(([, rule]) => "allow" in rule).map(([key]) => key).sort();
  assert.deepEqual(allowedKeys, [
    "actionList", "actionPrepare", "actionView", "actionWithdraw",
    "agentContext",
    "artifactCheck", "artifactCheckShot", "artifactComment", "artifactCommentImage", "artifactCommentImageUpload", "artifactCommentReopen",
    "artifactCommentResolve", "artifactComments", "artifactFile", "artifactFileContent", "artifactPublish", "artifactRead", "artifactReview", "artifactUpload",
    "attachmentCommentsList", "attachmentDownload", "attachmentDownloadUrl", "attachmentUpload", "attachmentUploadCapabilities",
    "attachmentUploadSessionCancel", "attachmentUploadSessionComplete", "attachmentUploadSessionCreate", "attachmentUploadSessionStatus",
    "events", "historyRead", "knowledgeGet", "knowledgeSearch", "messageReactionAdd", "messageReactionRemove",
    "messageResolve", "messageSend", "messageSendV2", "resolveChannel", "runtimeVersion", "taskHistory", "taskRead", "taskReply", "taskUpdateStatus", "taskView",
    "workerEnd", "workerFollow", "workerReport",
    // #proj-chat:#74: the guide for views is the Server's text and carries no conversation; a Worker's prompt names it where its parent's does.
    "uiGuide",
  ].concat(["inboxDismiss", "inboxRead"]).sort());
  // Still denied in v1 (Part B grants or never): settle, follow, move, delete, import, save, list, operations, channel create, integrations.
  for (const key of ["artifactSettle", "artifactUnsettle", "artifactSubscribe", "artifactUnsubscribe", "artifactMove", "artifactDelete", "artifactImport",
    "artifactSaveAttachment", "artifactList", "actionOperations", "channelCreate", "integrationList", "integrationToken", "integrationLogin", "messageUiSource"] as const) {
    assert.ok("deny" in WORKER_ROUTE_SCOPE[key], key);
  }
});

test("a thread's Worker: message read, send, resolve and react only inside its thread; search refused", () => {
  const view = threadWorker(["5e6f7a8b"]);
  // read
  allowed(decideWorkerRequest(view, req("GET", "/internal/agent-api/history?channel=%23OPS%3A5BE3E1AA")));
  assert.equal(refused(decideWorkerRequest(view, req("GET", "/internal/agent-api/history?channel=%23ops"))), READ_OUTSIDE("#ops:5be3e1aa", "#ops"));
  // send (v1 and v2)
  allowed(decideWorkerRequest(view, req("POST", "/internal/agent-api/v2/send", { target: "#ops:5be3e1aa", content: "on it" })));
  assert.equal(refused(decideWorkerRequest(view, req("POST", "/internal/agent-api/v2/send", { target: "#announcements", content: "x" }))), POST_OUTSIDE("#ops:5be3e1aa", "#announcements"));
  assert.equal(refused(decideWorkerRequest(view, req("POST", "/internal/agent-api/send", { target: "#ops", content: "x" }))), POST_OUTSIDE("#ops:5be3e1aa", "#ops"));
  assert.equal(refused(decideWorkerRequest(view, req("POST", "/internal/agent-api/v2/send", { target: "worker:parent", content: "x" }))), WORKER_PARENT);
  // resolve: answered only for a message inside the object (checked on what came back)
  const resolve = decideWorkerRequest(view, req("GET", "/internal/agent-api/messages/5e6f7a8b/resolve"));
  assert.ok(resolve.kind === "allow" && resolve.checkResponse);
  const inside = JSON.stringify({ message: { channel_type: "thread", channel_name: "thread-5be3e1aa", parent_channel_name: "ops", parent_channel_type: "channel", message_id: "5e6f7a8b" } });
  assert.deepEqual(resolve.checkResponse(200, inside), { status: 200, text: inside });
  const outside = resolve.checkResponse(200, JSON.stringify({ message: { channel_type: "channel", channel_name: "ops", message_id: "5e6f7a8b" } }));
  assert.equal(outside.status, 403);
  assert.deepEqual(JSON.parse(outside.text), { error: READ_OUTSIDE("#ops:5be3e1aa", "#ops"), code: "worker_scope_refused" });
  // react: on a message it was shown there
  allowed(decideWorkerRequest(view, req("POST", "/internal/agent-api/messages/5e6f7a8b/reactions", { emoji: "👍" })));
  assert.equal(refused(decideWorkerRequest(view, req("DELETE", "/internal/agent-api/messages/0badbeef/reactions"))), REACT_UNREAD);
  // search: the whole server
  assert.equal(refused(decideWorkerRequest(view, req("GET", "/internal/agent-api/search?q=window&channel=%23ops"))), SEARCH_THREAD);
  // A resolve whose 2xx answer names no message (not JSON, no message) is refused, never handed on.
  const blind = resolve.checkResponse(200, "<html>ok</html>");
  assert.deepEqual([blind.status, JSON.parse(blind.text).error], [403, READ_OUTSIDE("#ops:5be3e1aa", "msg=5e6f7a8b")]);
  assert.equal(resolve.checkResponse(200, JSON.stringify({ ok: true })).status, 403);
  // A command naming no conversation, and a path no contract has.
  assert.equal(refused(decideWorkerRequest(view, req("GET", "/internal/agent-api/server"))), REACHES_OUTSIDE_THREAD);
  // task routes: a thread's Worker has no task
  assert.equal(refused(decideWorkerRequest(view, req("GET", "/internal/agent-api/tasks/read?channel=%23eng&task_number=7"))), READ_OUTSIDE("#ops:5be3e1aa", "#eng:#7"));
});

test("a task conversation's Worker: task read/view/reply/update on its task, message read/send in its source thread, the channel outside", () => {
  const view = taskWorker();
  for (const path of ["/internal/agent-api/tasks/read?channel=%23eng&task_number=7", "/internal/agent-api/tasks/view?channel=%23ENG&task_number=7", "/internal/agent-api/tasks/history?channel=%23eng&task_number=7"]) {
    allowed(decideWorkerRequest(view, req("GET", path)));
  }
  assert.equal(refused(decideWorkerRequest(view, req("GET", "/internal/agent-api/tasks/view?channel=%23eng&task_number=8"))), READ_OUTSIDE("#eng:#7", "#eng:#8"));
  allowed(decideWorkerRequest(view, req("POST", "/internal/agent-api/tasks/reply", { channel: "#eng", task_number: 7, content: "plan below" })));
  assert.equal(refused(decideWorkerRequest(view, req("POST", "/internal/agent-api/tasks/reply", { channel: "#eng", task_number: 9, content: "x" }))), POST_OUTSIDE("#eng:#7", "#eng:#9"));
  // Its source thread is part of it; the channel it sits in is not.
  allowed(decideWorkerRequest(view, req("GET", "/internal/agent-api/history?channel=%23eng%3Aaaaa1111")));
  allowed(decideWorkerRequest(view, req("POST", "/internal/agent-api/v2/send", { target: "#eng:aaaa1111", content: "x" })));
  assert.equal(refused(decideWorkerRequest(view, req("GET", "/internal/agent-api/history?channel=%23eng"))), READ_OUTSIDE("#eng:#7", "#eng"));
  assert.equal(refused(decideWorkerRequest(view, req("POST", "/internal/agent-api/v2/send", { target: "#eng", content: "x" }))), POST_OUTSIDE("#eng:#7", "#eng"));
  // update: status only; assigning, claiming and deleting refused
  allowed(decideWorkerRequest(view, req("POST", "/internal/agent-api/tasks/update-status", { channel: "#eng", task_number: 7, status: "in_progress" })));
  assert.equal(refused(decideWorkerRequest(view, req("POST", "/internal/agent-api/tasks/update-status", { channel: "#eng", task_number: 8, status: "done" }))), POST_OUTSIDE("#eng:#7", "#eng:#8"));
  for (const path of ["/internal/agent-api/tasks/assign", "/internal/agent-api/tasks/claim", "/internal/agent-api/tasks/unclaim"]) {
    assert.equal(refused(decideWorkerRequest(view, req("POST", path, { channel: "#eng", task_number: 7, assignee: "@bob" }))), REASSIGN, path);
  }
  assert.equal(refused(decideWorkerRequest(view, req("POST", "/internal/agent-api/tasks/delete", { channel: "#eng", task_numbers: [7] }))), DELETE);
  assert.equal(refused(decideWorkerRequest(view, req("GET", "/internal/agent-api/tasks/history?channel=%23eng&task_number=8"))), READ_OUTSIDE("#eng:#7", "#eng:#8"));
  // amend stays refused (a change of the task's words, not its status): its own task with its own text, another as outside.
  assert.equal(refused(decideWorkerRequest(view, req("POST", "/internal/agent-api/tasks/amend", { channel: "#eng", task_number: 7, title: "x" }))),
    "A Worker cannot change the task's title or description. That is @tenny's call.\nNext: if it should change, raft worker report --kind needs_decision.");
  assert.equal(refused(decideWorkerRequest(view, req("POST", "/internal/agent-api/tasks/amend", { channel: "#eng", task_number: 8, description: "x" }))), POST_OUTSIDE("#eng:#7", "#eng:#8"));
});

test("a Worker closing its own task gets the closed receipt, and the object stays with it", () => {
  const decision = decideWorkerRequest(taskWorker(), req("POST", "/internal/agent-api/tasks/update-status", { channel: "#eng", task_number: 7, status: "closed" }));
  assert.ok(decision.kind === "allow" && decision.checkResponse);
  assert.equal(JSON.parse(decision.checkResponse(200, JSON.stringify({ ok: true, status: "closed" })).text).workerNotice, CLOSED);
  // The server stored something else: no receipt.
  assert.equal(JSON.parse(decision.checkResponse(200, JSON.stringify({ ok: true, status: "done" })).text).workerNotice, undefined);
});

test("a Worker marking its own task done is told how to end, and only for a stored done", () => {
  const decision = decideWorkerRequest(taskWorker(), req("POST", "/internal/agent-api/tasks/update-status", { channel: "#eng", task_number: 7, status: "done" }));
  assert.ok(decision.kind === "allow" && decision.checkResponse);
  const stored = decision.checkResponse(200, JSON.stringify({ ok: true, status: "done", taskRef: "#eng:#7" }));
  assert.deepEqual(JSON.parse(stored.text), { ok: true, status: "done", taskRef: "#eng:#7", workerNotice: DONE });
  // A held write (freshness) and a refusal pass as they are.
  const held = JSON.stringify({ state: "held", heldMessages: [] });
  assert.equal(decision.checkResponse(200, held).text, held);
  assert.equal(decision.checkResponse(409, "{\"error\":\"x\"}").text, "{\"error\":\"x\"}");
});

test("a Worker's other routes: reminders, proc, worker start, its own queue, the manual; everything else refused by kind", () => {
  const view = taskWorker();
  for (const [method, path] of [["GET", "/internal/agent-api/reminders"], ["POST", "/internal/agent-api/reminders"], ["DELETE", "/internal/agent-api/reminders/r1"], ["POST", "/internal/agent-api/reminders/r1/snooze"]] as const) {
    assert.equal(refused(decideWorkerRequest(view, req(method, path))), REMINDER, path);
  }
  for (const [method, path] of [["GET", "/internal/agent-api/proc"], ["POST", "/internal/agent-api/proc/start"]] as const) {
    assert.equal(refused(decideWorkerRequest(view, req(method, path))), PROC, path);
  }
  assert.equal(refused(decideWorkerRequest(view, req("POST", "/internal/agent-api/worker/start", { target: "#eng:#8" }))), START);
  // Phase 2c's own routes stay open.
  allowed(decideWorkerRequest(view, req("POST", "/internal/agent-api/worker/report", { kind: "needs_parent" })));
  allowed(decideWorkerRequest(view, req("POST", "/internal/agent-api/worker/end", { done: true })));
  for (const verb of ["list", "send", "stop"]) {
    assert.equal(refused(decideWorkerRequest(view, req(verb === "list" ? "GET" : "POST", `/internal/agent-api/worker/${verb}`))), PARENT_VERB(verb), verb);
  }
  // `raft message check`: its own queue, never the Server's stream.
  assert.deepEqual(decideWorkerRequest(view, req("GET", "/internal/agent-api/events")), { kind: "allow", localEventsOnly: true });
  // The manual, its context, the daemon's version: no conversation.
  for (const path of ["/internal/agent-api/knowledge?topic=worker", "/internal/agent-api/knowledge/search?q=worker", "/internal/agent-api/context", "/internal/agent-api/runtime-version"]) {
    allowed(decideWorkerRequest(view, req("GET", path)));
  }
  // Default deny: what names a conversation outside gets the read or post text; what names none, and unknown paths, reach outside.
  assert.equal(refused(decideWorkerRequest(view, req("POST", "/internal/agent-api/artifacts/push", { target: "#eng" }))), POST_OUTSIDE("#eng:#7", "#eng"));
  for (const [method, path] of [["GET", "/internal/agent-api/server"], ["POST", "/internal/agent-api/channels/c1/join"], ["GET", "/internal/agent-api/inbox/conversations"], ["GET", "/internal/agent-api/not-a-route"], ["POST", "/internal/agent-api/not-a-route"], ["POST", "/internal/agent-api/worker/frobnicate"]] as const) {
    assert.equal(refused(decideWorkerRequest(view, req(method, path))), REACHES_OUTSIDE_TASK, path);
  }
});

const parentView: ParentScopeView = {
  holderOf: (target) => {
    const key = target.toLowerCase();
    return key === "#eng:#7" || key === "#eng:aaaa1111" ? { worker: "w1", object: "#eng:#7" } : null;
  },
  heldByWorker: (name) => (name === "w1" ? ["#eng:#7"] : null),
};

test("the parent: no writes into a delegated object (its task conversation and source thread); reads allowed; worker: targets refused", () => {
  // Posts into it.
  for (const [path, body] of [
    ["/internal/agent-api/v2/send", { target: "#eng:aaaa1111", content: "x" }],
    ["/internal/agent-api/send", { target: "#ENG:#7", content: "x" }],
    ["/internal/agent-api/tasks/reply", { channel: "#eng", task_number: 7, content: "x" }],
    ["/internal/agent-api/messages/forward", { messages: ["m1"], targets: ["#ops", "#eng:aaaa1111"], requestId: "00000000-0000-4000-8000-000000000001" }],
    ["/internal/agent-api/prepare-action", { target: "#eng:#7", action: {} }],
  ] as const) {
    assert.equal(refused(decideParentRequest(parentView, req("POST", path, body))), PARENT_WRITE, path);
  }
  // Changes of its task: every gated task write, at its landing.
  for (const [path, body] of [
    ["/internal/agent-api/tasks/update-status", { channel: "#eng", task_number: 7, status: "done" }],
    ["/internal/agent-api/tasks/assign", { channel: "#eng", task_number: 7, assignee: "@bob" }],
    ["/internal/agent-api/tasks/unclaim", { channel: "#eng", task_number: 7 }],
    ["/internal/agent-api/tasks/amend", { channel: "#eng", task_number: 7, title: "x" }],
    ["/internal/agent-api/tasks/claim", { channel: "#eng", task_numbers: [7] }],
  ] as const) {
    assert.equal(refused(decideParentRequest(parentView, req("POST", path, body))), PARENT_CHANGE, path);
  }
  // A claim of several, one of them held: that one is named, and nothing was claimed.
  assert.equal(refused(decideParentRequest(parentView, req("POST", "/internal/agent-api/tasks/claim", { channel: "#eng", task_numbers: [6, 7, 8] }))), PARENT_CLAIM_SEVERAL);
  allowed(decideParentRequest(parentView, req("POST", "/internal/agent-api/tasks/claim", { channel: "#eng", task_numbers: [6, 8] })));
  // A task from a message in a delegated thread.
  const threadView: ParentScopeView = { holderOf: (target) => (target.toLowerCase() === "#ops:5be3e1aa" ? { worker: "w2", object: "#ops:5be3e1aa" } : null), heldByWorker: () => null };
  assert.equal(refused(decideParentRequest(threadView, req("POST", "/internal/agent-api/tasks", { channel: "#ops", tasks: [{ title: "x", source_message_id: "5be3e1aa-0000-4000-8000-000000000009" }] }))), PARENT_TASK_CREATE);
  allowed(decideParentRequest(threadView, req("POST", "/internal/agent-api/tasks", { channel: "#ops", tasks: [{ title: "x", source_message_id: "77777777-0000-4000-8000-000000000009" }] })));
  // KNOWN GAP (v1, accepted by Archer): a task from a REPLY inside the delegated thread is not blocked.
  // The request carries only the reply's message id, which roots no thread the delegation table holds,
  // so the daemon cannot tell it is inside w2's thread. Pinned as allowed so a change here is deliberate.
  allowed(decideParentRequest(threadView, req("POST", "/internal/agent-api/tasks", { channel: "#ops", tasks: [{ title: "x", source_message_id: "9c0d0000-0000-4000-8000-00000000000a" }] })));
  // Elsewhere, and every read, as before.
  allowed(decideParentRequest(parentView, req("POST", "/internal/agent-api/v2/send", { target: "#eng", content: "x" })));
  allowed(decideParentRequest(parentView, req("POST", "/internal/agent-api/tasks/reply", { channel: "#eng", task_number: 8, content: "x" })));
  allowed(decideParentRequest(parentView, req("GET", "/internal/agent-api/tasks/read?channel=%23eng&task_number=7")));
  allowed(decideParentRequest(parentView, req("GET", "/internal/agent-api/history?channel=%23eng%3Aaaaa1111")));
  assert.equal(refused(decideParentRequest(parentView, req("POST", "/internal/agent-api/v2/send", { target: "worker:w1", content: "x" }))), PARENT_WORKER_TARGET);
  assert.equal(refused(decideParentRequest(parentView, req("POST", "/internal/agent-api/v2/send", { target: "worker:w4", content: "x" }))),
    "worker:w4 is a Worker's reports, not a conversation. To tell w4 something: raft worker send w4");
});

test("the parent's inbox page: a delegated row is marked, counts as nothing unread, and the totals leave it out", () => {
  const page = {
    view: "unread",
    items: [
      { target: "#eng:#7", kind: "thread", conversationKind: "task", unread: 3, mentions: 1 },
      { target: "dm:@richard", kind: "dm", unread: 2, mentions: 0 },
    ],
    rows: [{ target: "#eng:aaaa1111", kind: "conversation", unread: 2 }, { target: "dm:@richard", kind: "conversation", unread: 2 }],
    hasMore: false,
    nextBeforeSeq: null,
    totals: { conversations: 2, dms: 1, mentions: 1 },
  };
  const { status, text } = rewriteParentInboxPage(parentView, 200, JSON.stringify(page));
  assert.equal(status, 200);
  const rewritten = JSON.parse(text);
  assert.deepEqual(rewritten.items[0], { target: "#eng:#7", kind: "thread", conversationKind: "task", unread: 0, mentions: 0, delegated: { worker: "w1", object: "#eng:#7", newCount: 3 } });
  assert.deepEqual(rewritten.items[1], page.items[1]);
  assert.deepEqual(rewritten.rows[0], { target: "#eng:aaaa1111", kind: "conversation", unread: 0, delegated: { worker: "w1", object: "#eng:#7", newCount: 2 } });
  assert.deepEqual(rewritten.totals, { conversations: 1, dms: 1, mentions: 0 });
  // A refusal or a page that is not JSON passes as it is.
  assert.deepEqual(rewriteParentInboxPage(parentView, 503, "nope"), { status: 503, text: "nope" });
  // The Worker's latest progress line goes on its row.
  const withProgress: ParentScopeView = { ...parentView, holderOf: (target) => (parentView.holderOf(target) ? { worker: "w1", object: "#eng:#7", progress: { text: "Asked @bob.", ageMs: 240_000 } } : null) };
  assert.deepEqual(JSON.parse(rewriteParentInboxPage(withProgress, 200, JSON.stringify(page)).text).items[0].delegated, { worker: "w1", object: "#eng:#7", newCount: 3, progress: { text: "Asked @bob.", ageMs: 240_000 } });
});

test("the parent's focus answers: an entry a Worker holds is marked with its Worker and progress line; the rest as sent", () => {
  const view: ParentScopeView = { ...parentView, holderOf: (target) => (parentView.holderOf(target) ? { worker: "w1", object: "#eng:#7", progress: { text: "Asked @bob.", ageMs: 240_000 } } : null) };
  const entry = (target: string) => ({ target, kind: "thread", source: "manual", focusedAt: "2026-11-22T10:00:00.000Z", lastActiveAt: "2026-11-22T10:00:00.000Z" });
  const list = { entries: [entry("#eng:#7"), entry("dm:@richard")], limit: 3 };
  const rewritten = JSON.parse(rewriteParentFocusAnswer(view, 200, JSON.stringify(list)).text);
  assert.deepEqual(rewritten.entries[0], { ...entry("#eng:#7"), delegated: { worker: "w1", object: "#eng:#7", progress: { text: "Asked @bob.", ageMs: 240_000 } } });
  assert.deepEqual(rewritten.entries[1], entry("dm:@richard"));
  // `raft focus <target>`'s answer: its `focused` entry too.
  const focused = JSON.parse(rewriteParentFocusAnswer(parentView, 200, JSON.stringify({ ok: true, focused: entry("#eng:aaaa1111"), alreadyFocused: false, evicted: [], entries: [entry("#eng:aaaa1111")], limit: 3 })).text);
  assert.deepEqual([focused.focused.delegated, focused.entries[0].delegated], [{ worker: "w1", object: "#eng:#7" }, { worker: "w1", object: "#eng:#7" }]);
  // Nothing held, a refusal, or not JSON: the bytes as they came.
  const plain = JSON.stringify({ entries: [entry("dm:@richard")], limit: 3 });
  assert.deepEqual(rewriteParentFocusAnswer(view, 200, plain), { status: 200, text: plain });
  assert.deepEqual(rewriteParentFocusAnswer(view, 404, "{\"code\":\"AGENT_FOCUS_DISABLED\"}"), { status: 404, text: "{\"code\":\"AGENT_FOCUS_DISABLED\"}" });
});

// ── Artifacts, attachments and question cards in the Worker's own conversation ──
const ART = "pt_0b7c6d5e-1111-4222-8333-444455556666";
const OTHER_ART = "pt_99999999-1111-4222-8333-444455556666";
const ATTACHMENT = "a77a0000-0000-4000-8000-000000000001";
const ARTIFACT_UNSEEN = (named: string) => `You can open only artifacts shown to you in #ops:5be3e1aa, or ones you pushed. ${named} is not one of them.\n`
  + "Next: if you need it, ask @tenny: raft worker report --kind needs_parent, saying which artifact and why.";
const ARTIFACT_TITLE = "A Worker names an artifact by its id or link, not its title: pass its id or link.\n"
  + "Next: copy it from the message in #ops:5be3e1aa that shows it (raft message read --target \"#ops:5be3e1aa\").";
const ATTACHMENT_UNSEEN = (id: string) => `You can download only attachments of messages you have read in #ops:5be3e1aa. ${id} is not one of them.\n`
  + "Next: if its message is in #ops:5be3e1aa, read it first (raft message read --target \"#ops:5be3e1aa\"), then download again.";

test("a Worker opens only artifacts and attachments it was shown in its object (by id or link, never a title), and pushes into its object", () => {
  const view = threadWorker();
  const readPath = `/internal/agent-api/artifacts/${ART}`;
  // Not shown yet: refused before anything is asked (some of these answer bytes).
  assert.equal(refused(decideWorkerRequest(view, req("GET", readPath))), ARTIFACT_UNSEEN(ART));
  assert.equal(refused(decideWorkerRequest(view, req("GET", "/internal/agent-api/artifacts/design-notes"))), ARTIFACT_TITLE);
  assert.equal(refused(decideWorkerRequest(view, req("GET", `/internal/agent-api/attachments/${ATTACHMENT}`))), ATTACHMENT_UNSEEN(ATTACHMENT));
  // Its read of the thread shows a link to it (as the app writes it) and a message's attachment.
  const history = decideWorkerRequest(view, req("GET", "/internal/agent-api/history?channel=%23ops%3A5be3e1aa"));
  assert.ok(history.kind === "allow" && history.checkResponse);
  const page = JSON.stringify({ messages: [{ message_id: "m1", content: `see https://app.raft.build${artifactPagePath(asArtifactId(ART))}.`, attachments: [{ id: ATTACHMENT, filename: "shot.png" }] }] });
  assert.deepEqual(history.checkResponse(200, page), { status: 200, text: page });
  for (const [method, path] of [
    ["GET", readPath], ["GET", `${readPath}/files/index.html`], ["GET", `${readPath}/files/index.html/content`], ["GET", `${readPath}/comments`],
    ["GET", `${readPath}/check`], ["GET", `${readPath}/check/s1`], ["POST", `${readPath}/comments`], ["POST", `${readPath}/reviews`],
    ["POST", `${readPath}/comments/c1/resolve`], ["POST", `${readPath}/comment-images`],
    // the CLI's short id (a link's) is the same artifact
    ["GET", `/internal/agent-api/artifacts/${artifactLinkId(asArtifactId(ART))}`],
    ["GET", `/internal/agent-api/attachments/${ATTACHMENT}`], ["GET", `/internal/agent-api/attachments/${ATTACHMENT}/url`],
  ] as const) {
    allowed(decideWorkerRequest(view, req(method, path)));
  }
  assert.equal(refused(decideWorkerRequest(view, req("GET", `/internal/agent-api/artifacts/${OTHER_ART}`))), ARTIFACT_UNSEEN(OTHER_ART));
  // Still denied: settle, move, delete, subscribe.
  assert.equal(refused(decideWorkerRequest(view, req("POST", `${readPath}/settle`))), REACHES_OUTSIDE_THREAD);
  assert.equal(refused(decideWorkerRequest(view, req("DELETE", readPath))), REACHES_OUTSIDE_THREAD);
  // push: a new one into its object (its id then counts as its own), a new version of one it was shown; elsewhere refused.
  assert.equal(refused(decideWorkerRequest(view, req("POST", "/internal/agent-api/artifacts/push", { target: "#ops", title: "x" }))), POST_OUTSIDE("#ops:5be3e1aa", "#ops"));
  const pushed = decideWorkerRequest(view, req("POST", "/internal/agent-api/artifacts/push", { target: "#ops:5be3e1aa", title: "x", files: [] }));
  assert.ok(pushed.kind === "allow" && pushed.checkResponse);
  pushed.checkResponse(200, JSON.stringify({ artifact: { id: OTHER_ART } }));
  allowed(decideWorkerRequest(view, req("GET", `/internal/agent-api/artifacts/${OTHER_ART}`)));
  allowed(decideWorkerRequest(view, req("POST", "/internal/agent-api/artifacts/push", { artifact: ART, base: 1, files: [] })));
  assert.equal(refused(decideWorkerRequest(view, req("POST", "/internal/agent-api/artifacts/push", { artifact: "design-notes", base: 1 }))), ARTIFACT_TITLE);
  // Uploads go nowhere until a send lands them; the upload's target lookup is checked like a send.
  allowed(decideWorkerRequest(view, req("POST", "/internal/agent-api/upload")));
  allowed(decideWorkerRequest(view, req("PUT", `/internal/agent-api/artifacts/uploads/${"a".repeat(64)}`)));
  allowed(decideWorkerRequest(view, req("POST", "/internal/agent-api/resolve-channel", { target: "#ops:5be3e1aa" })));
  assert.equal(refused(decideWorkerRequest(view, req("POST", "/internal/agent-api/resolve-channel", { target: "#ops" }))), POST_OUTSIDE("#ops:5be3e1aa", "#ops"));
});

test("a task Worker opens what its source thread shows, as the task conversation's own", () => {
  const view = taskWorker();
  const history = decideWorkerRequest(view, req("GET", "/internal/agent-api/history?channel=%23eng%3Aaaaa1111"));
  assert.ok(history.kind === "allow" && history.checkResponse);
  history.checkResponse(200, JSON.stringify({ messages: [{ message_id: "s1", content: `the screens: ${ART}`, attachments: [{ id: ATTACHMENT, filename: "screen.png" }] }] }));
  allowed(decideWorkerRequest(view, req("GET", `/internal/agent-api/attachments/${ATTACHMENT}`)));
  allowed(decideWorkerRequest(view, req("GET", `/internal/agent-api/artifacts/${ART}/files/index.html`)));
  // What a read refused for being outside answers is never recorded: the channel itself stays outside.
  assert.equal(refused(decideWorkerRequest(view, req("GET", "/internal/agent-api/history?channel=%23eng"))), READ_OUTSIDE("#eng:#7", "#eng"));
});

test("a Worker's cards: only question cards in its object; it views and withdraws only its own; lists only its object's", () => {
  const view = threadWorker();
  const prepare = decideWorkerRequest(view, req("POST", "/internal/agent-api/prepare-action", { target: "#ops:5be3e1aa", action: { type: "question:ask" } }));
  assert.ok(prepare.kind === "allow" && prepare.checkResponse);
  prepare.checkResponse(200, JSON.stringify({ messageId: "c0ffee00-0000-4000-8000-000000000001", metadata: { kind: "action-card" } }));
  allowed(decideWorkerRequest(view, req("GET", "/internal/agent-api/actions/c0ffee00-0000-4000-8000-000000000001")));
  allowed(decideWorkerRequest(view, req("POST", "/internal/agent-api/actions/c0ffee00-0000-4000-8000-000000000001/withdraw")));
  assert.equal(refused(decideWorkerRequest(view, req("POST", "/internal/agent-api/actions/0badbeef/withdraw"))),
    "You can view or withdraw only cards you posted. msg=0badbeef is not one of them.\nNext: raft action list --target \"#ops:5be3e1aa\"");
  assert.equal(refused(decideWorkerRequest(view, req("POST", "/internal/agent-api/prepare-action", { target: "#ops:5be3e1aa", action: { type: "request:prepare" } }))),
    "A Worker can post only question cards (question:...), not request:prepare.\nNext: if this needs another card, ask @tenny: raft worker report --kind needs_parent.");
  assert.equal(refused(decideWorkerRequest(view, req("POST", "/internal/agent-api/prepare-action", { target: "#ops", action: { type: "question:ask" } }))), POST_OUTSIDE("#ops:5be3e1aa", "#ops"));
  allowed(decideWorkerRequest(view, req("GET", "/internal/agent-api/actions?target=%23ops%3A5be3e1aa")));
  assert.equal(refused(decideWorkerRequest(view, req("GET", "/internal/agent-api/actions"))), "A Worker lists only the cards in #ops:5be3e1aa.\nNext: raft action list --target \"#ops:5be3e1aa\"");
  assert.equal(refused(decideWorkerRequest(view, req("GET", "/internal/agent-api/prepare-action/operations"))), REACHES_OUTSIDE_THREAD);
});

test("a Worker reads and dismisses only the app items it follows, and reads only the app events it was handed", () => {
  const ITEM = "app:stamp/github/botiverse/slock#16909";
  const EVENT = "eeeeeeee-0000-4000-8000-000000000001";
  const view: WorkerScopeView = {
    ...threadWorker(),
    followsAppItem: (target) => target === ITEM,
    wasHandedAppEvent: (id) => EVENT.startsWith(id.toLowerCase()) && id.length >= 8,
  };
  // `raft worker follow` is its own verb.
  allowed(decideWorkerRequest(view, req("POST", "/internal/agent-api/worker/follow", { target: ITEM })));
  allowed(decideWorkerRequest(threadWorker(), req("POST", "/internal/agent-api/worker/follow", { target: ITEM })));
  // inbox read: the item it follows, or an event it was handed (full id or its 8 characters).
  allowed(decideWorkerRequest(view, req("POST", "/internal/agent-api/inbox/read", { target: ITEM })));
  allowed(decideWorkerRequest(view, req("POST", "/internal/agent-api/inbox/read", { target: `agent-event:${EVENT}` })));
  allowed(decideWorkerRequest(view, req("POST", "/internal/agent-api/inbox/read", { target: "agent-event:eeeeeeee" })));
  // message read of an event it was handed.
  allowed(decideWorkerRequest(view, req("GET", `/internal/agent-api/history?channel=${encodeURIComponent("agent-event:eeeeeeee")}`)));
  // Anything else stays outside its thread.
  const other = "app:stamp/github/botiverse/slock#17000";
  assert.equal(refused(decideWorkerRequest(view, req("POST", "/internal/agent-api/inbox/read", { target: other }))), READ_OUTSIDE("#ops:5be3e1aa", other));
  assert.equal(refused(decideWorkerRequest(view, req("POST", "/internal/agent-api/inbox/read", { target: "app:stamp" }))), READ_OUTSIDE("#ops:5be3e1aa", "app:stamp"));
  assert.equal(refused(decideWorkerRequest(view, req("POST", "/internal/agent-api/inbox/read", { target: "agent-event:ffffffff" }))), READ_OUTSIDE("#ops:5be3e1aa", "agent-event:ffffffff"));
  assert.equal(refused(decideWorkerRequest(view, req("GET", "/internal/agent-api/history?channel=agent-event%3Affffffff"))), READ_OUTSIDE("#ops:5be3e1aa", "agent-event:ffffffff"));
  assert.equal(refused(decideWorkerRequest(view, req("POST", "/internal/agent-api/inbox/read", { target: "#general" }))), READ_OUTSIDE("#ops:5be3e1aa", "#general"));
  // dismiss: the item it follows only; never a sweep (--before) of the whole inbox.
  allowed(decideWorkerRequest(view, req("POST", "/internal/agent-api/inbox/dismiss", { target: ITEM })));
  assert.equal(refused(decideWorkerRequest(view, req("POST", "/internal/agent-api/inbox/dismiss", { target: other }))), POST_OUTSIDE("#ops:5be3e1aa", other));
  assert.equal(refused(decideWorkerRequest(view, req("POST", "/internal/agent-api/inbox/dismiss", { before: "2026-11-01" }))), REACHES_OUTSIDE_THREAD);
  assert.equal(refused(decideWorkerRequest(view, req("POST", "/internal/agent-api/inbox/dismiss", { target: ITEM, before: "2026-11-01" }))), POST_OUTSIDE("#ops:5be3e1aa", ITEM));
  // A Worker that follows nothing (an older view without the methods) reads no app item.
  assert.equal(refused(decideWorkerRequest(threadWorker(), req("POST", "/internal/agent-api/inbox/read", { target: ITEM }))), READ_OUTSIDE("#ops:5be3e1aa", ITEM));
  // The list of the whole inbox stays refused.
  assert.equal(decideWorkerRequest(view, req("GET", "/internal/agent-api/inbox/conversations")).kind, "refuse");
});

test("the parent's inbox page: an app item a Worker follows is its 'with' row", () => {
  const ITEM = "app:stamp/github/botiverse/slock#16909";
  const view: ParentScopeView = { ...parentView, holderOf: (target) => (target === ITEM ? { worker: "w2", object: "#ops:5be3e1aa" } : parentView.holderOf(target)) };
  const page = { view: "unread", items: [], rows: [{ target: ITEM, kind: "app", unread: 2 }, { target: "app:stamp/github/botiverse/slock#17000", kind: "app", unread: 1 }], hasMore: false, nextBeforeSeq: null, totals: { conversations: 0, dms: 0, mentions: 0 } };
  const rewritten = JSON.parse(rewriteParentInboxPage(view, 200, JSON.stringify(page)).text);
  assert.deepEqual(rewritten.rows[0], { target: ITEM, kind: "app", unread: 0, delegated: { worker: "w2", object: "#ops:5be3e1aa", newCount: 2 } });
  assert.deepEqual(rewritten.rows[1], page.rows[1]);
});

test("--also: a send or task reply there is allowed; a read of it, or anything else there, is not (a card, an artifact or an attachment says --also is for messages)", () => {
  const view = withAlso(threadWorker(), ["#announcements", "#eng:#9"]);
  allowed(decideWorkerRequest(view, req("POST", "/internal/agent-api/v2/send", { target: "#Announcements", content: "x" })));
  allowed(decideWorkerRequest(view, req("POST", "/internal/agent-api/tasks/reply", { channel: "#eng", task_number: 9, content: "x" })));
  assert.equal(refused(decideWorkerRequest(view, req("GET", "/internal/agent-api/history?channel=%23announcements"))),
    "#announcements was given to you with --also for posting only: you can't read it.\n"
    + "Next: if you need what is there, ask @tenny: raft worker report --kind needs_parent, saying what you need and why (text on stdin).");
  // A card, an artifact or an attachment there: --also grants messages only.
  const ALSO_NOT_CARDS = (target: string) => `--also lets you send messages in ${target}, not question cards, artifacts or attachments.\n`
    + `Next: ask @tenny: raft worker report --kind needs_parent, saying what you would post in ${target} and why (text on stdin).`;
  assert.equal(refused(decideWorkerRequest(view, req("POST", "/internal/agent-api/prepare-action", { target: "#announcements", action: { type: "question:ask" } }))), ALSO_NOT_CARDS("#announcements"));
  assert.equal(refused(decideWorkerRequest(view, req("POST", "/internal/agent-api/artifacts/push", { target: "#announcements", title: "x" }))), ALSO_NOT_CARDS("#announcements"));
  assert.equal(refused(decideWorkerRequest(view, req("POST", "/internal/agent-api/artifacts/import", { target: "#eng:#9", from: "https://raft-artifacts.com/p/s/n" }))), ALSO_NOT_CARDS("#eng:#9"));
  assert.equal(refused(decideWorkerRequest(view, req("POST", "/internal/agent-api/resolve-channel", { target: "#Announcements" }))), ALSO_NOT_CARDS("#Announcements"));
  // The same ops in a conversation outside its --also keep today's text.
  const OUTSIDE_BOTH = (outside: string) => `You can post only in #ops:5be3e1aa and, from --also, in #announcements, #eng:#9. ${outside} is outside them.\n`
    + `Next: ask @tenny: raft worker report --kind needs_parent, saying what you would post in ${outside} and why (text on stdin).`;
  assert.equal(refused(decideWorkerRequest(view, req("POST", "/internal/agent-api/prepare-action", { target: "#random", action: { type: "question:ask" } }))), OUTSIDE_BOTH("#random"));
  assert.equal(refused(decideWorkerRequest(view, req("POST", "/internal/agent-api/artifacts/push", { target: "#random", title: "x" }))), OUTSIDE_BOTH("#random"));
  assert.equal(refused(decideWorkerRequest(view, req("POST", "/internal/agent-api/resolve-channel", { target: "#random" }))), OUTSIDE_BOTH("#random"));
  // Outside its object and its --also: the sentence names both.
  assert.equal(refused(decideWorkerRequest(view, req("POST", "/internal/agent-api/v2/send", { target: "#random", content: "x" }))),
    "You can post only in #ops:5be3e1aa and, from --also, in #announcements, #eng:#9. #random is outside them.\n"
    + "Next: ask @tenny: raft worker report --kind needs_parent, saying what you would post in #random and why (text on stdin).");
  // Without --also: today's sentence.
  assert.equal(refused(decideWorkerRequest(threadWorker(), req("POST", "/internal/agent-api/v2/send", { target: "#random", content: "x" }))), POST_OUTSIDE("#ops:5be3e1aa", "#random"));
});

// ── #22: a Worker holding no conversation, or several (the union of its holdings; the 0/n texts are drafts for Sage) ──

const ASK = "ask @tenny: raft worker report --kind needs_parent";
const READ_TASK = "raft task read \"#eng:#7\"";
const READ_THREAD = "raft message read --target \"#ops:5be3e1aa\"";
const READ_NEXT = "Next: if someone here asked you for something there, raft worker report --kind out_of_scope, quoting them; if you need what is there for your own work, raft worker report --kind needs_parent.";
const postNext = (outside: string) => `Next: ask @tenny: raft worker report --kind needs_parent, saying what you would post in ${outside} and why (text on stdin).`;
/** w1 holds the task #eng:#7 (asked in #eng:aaaa1111) and the thread #ops:5be3e1aa. */
const twoWorker = (seen: string[] = []): WorkerScopeView & ReturnType<typeof shownState> => ({ ...taskWorker(seen), holdings: [full(object("#eng:#7", SOURCE)), full(object("#ops:5be3e1aa"))] });
/** w1 holds nothing yet (started without a conversation, or all of them given back). */
const noneWorker = (seen: string[] = []): WorkerScopeView & ReturnType<typeof shownState> => ({ ...taskWorker(seen), holdings: [] });

test("two holdings: every route class is allowed in either conversation (a task's source thread too), and refused outside them with the list", () => {
  const view = twoWorker(["5e6f7a8b"]);
  // Reads and sends in each, and the task's source thread.
  for (const channel of ["%23eng%3Aaaaa1111", "%23OPS%3A5BE3E1AA"]) allowed(decideWorkerRequest(view, req("GET", `/internal/agent-api/history?channel=${channel}`)));
  for (const target of ["#ops:5be3e1aa", "#eng:aaaa1111"]) allowed(decideWorkerRequest(view, req("POST", "/internal/agent-api/v2/send", { target, content: "x" })));
  // Its task's routes; another task is outside.
  allowed(decideWorkerRequest(view, req("GET", "/internal/agent-api/tasks/read?channel=%23eng&task_number=7")));
  allowed(decideWorkerRequest(view, req("POST", "/internal/agent-api/tasks/reply", { channel: "#eng", task_number: 7, content: "x" })));
  allowed(decideWorkerRequest(view, req("POST", "/internal/agent-api/tasks/update-status", { channel: "#eng", task_number: 7, status: "in_progress" })));
  // Targets, cards, pushes, reactions in either.
  allowed(decideWorkerRequest(view, req("POST", "/internal/agent-api/resolve-channel", { target: "#eng:#7" })));
  allowed(decideWorkerRequest(view, req("GET", "/internal/agent-api/actions?target=%23ops%3A5be3e1aa")));
  allowed(decideWorkerRequest(view, req("POST", "/internal/agent-api/prepare-action", { target: "#eng:#7", action: { type: "question:ask" } })));
  allowed(decideWorkerRequest(view, req("POST", "/internal/agent-api/artifacts/push", { target: "#ops:5be3e1aa", title: "x", files: [] })));
  allowed(decideWorkerRequest(view, req("POST", "/internal/agent-api/messages/5e6f7a8b/reactions", { emoji: "eyes" })));

  const both = "#eng:#7 and #ops:5be3e1aa";
  assert.equal(refused(decideWorkerRequest(view, req("GET", "/internal/agent-api/history?channel=%23eng"))), `You can only read ${both} while they are delegated to you. #eng is outside them.\n${READ_NEXT}`);
  assert.equal(refused(decideWorkerRequest(view, req("GET", "/internal/agent-api/tasks/view?channel=%23eng&task_number=8"))), `You can only read ${both} while they are delegated to you. #eng:#8 is outside them.\n${READ_NEXT}`);
  assert.equal(refused(decideWorkerRequest(view, req("POST", "/internal/agent-api/v2/send", { target: "#random", content: "x" }))), `You can post only in ${both} while they are delegated to you. #random is outside them.\n${postNext("#random")}`);
  assert.equal(refused(decideWorkerRequest(view, req("POST", "/internal/agent-api/tasks/reply", { channel: "#eng", task_number: 9, content: "x" }))), `You can post only in ${both} while they are delegated to you. #eng:#9 is outside them.\n${postNext("#eng:#9")}`);
  assert.equal(refused(decideWorkerRequest(withAlso(view, ["#announcements"]), req("POST", "/internal/agent-api/v2/send", { target: "#random", content: "x" }))),
    `You can post only in ${both} and, from --also, in #announcements. #random is outside them.\n${postNext("#random")}`);
  // Design §10.3: a command that needs a conversation and names none: the list, and the flag to add.
  // message read / send take no task ref: the hint names the thread it holds; attachment upload and action prepare take the task.
  const namesNone = (example: string) => `This command needs a conversation, and you hold 2: ${both}.\nNext: add --target with one of them, e.g. --target "${example}".`;
  assert.equal(refused(decideWorkerRequest(view, req("GET", "/internal/agent-api/history"))), namesNone("#ops:5be3e1aa"));
  assert.equal(refused(decideWorkerRequest(view, req("POST", "/internal/agent-api/v2/send", { content: "x" }))), namesNone("#ops:5be3e1aa"));
  assert.equal(refused(decideWorkerRequest(view, req("POST", "/internal/agent-api/artifacts/push", { title: "x" }))), namesNone("#ops:5be3e1aa"));
  assert.equal(refused(decideWorkerRequest(view, req("POST", "/internal/agent-api/resolve-channel", {}))), namesNone("#eng:#7"));
  assert.equal(refused(decideWorkerRequest(view, req("POST", "/internal/agent-api/prepare-action", { action: { type: "question:ask" } }))), namesNone("#eng:#7"));
  assert.equal(refused(decideWorkerRequest(view, req("GET", "/internal/agent-api/actions"))),
    `A Worker lists only the cards in the conversations it holds: ${both}.\nNext: add --target with one of them: raft action list --target "#eng:#7" or raft action list --target "#ops:5be3e1aa"`);
  // What names no conversation and has no flag: the list, and how to read each.
  assert.equal(refused(decideWorkerRequest(view, req("POST", `/internal/agent-api/artifacts/${ART}/settle`))),
    `This command reaches outside ${both}, the conversations you can use while they are delegated to you.\nNext: read one: ${READ_TASK} or ${READ_THREAD}. For anything elsewhere, ${ASK}.`);
  assert.equal(refused(decideWorkerRequest(view, req("GET", "/internal/agent-api/search?q=x"))),
    `raft message search is not available to a Worker: it searches the whole server.\nNext: read your conversations instead: ${READ_TASK} or ${READ_THREAD}. For anything elsewhere, ${ASK}.`);
  // Artifacts, attachments, reactions, cards it was not shown or did not post.
  assert.equal(refused(decideWorkerRequest(view, req("GET", "/internal/agent-api/artifacts/design-notes"))),
    `A Worker names an artifact by its id or link, not its title: pass its id or link.\nNext: copy it from the message that shows it, in #eng:#7 or #ops:5be3e1aa (${READ_TASK} or ${READ_THREAD}).`);
  assert.equal(refused(decideWorkerRequest(view, req("GET", `/internal/agent-api/artifacts/${OTHER_ART}`))),
    `You can open only artifacts shown to you in #eng:#7 or #ops:5be3e1aa, or ones you pushed. ${OTHER_ART} is not one of them.\nNext: if you need it, ${ASK}, saying which artifact and why.`);
  assert.equal(refused(decideWorkerRequest(view, req("GET", `/internal/agent-api/attachments/${ATTACHMENT}`))),
    `You can download only attachments of messages you have read in #eng:#7 or #ops:5be3e1aa. ${ATTACHMENT} is not one of them.\nNext: if its message is in one of them, read it first (${READ_TASK} or ${READ_THREAD}), then download again.`);
  assert.equal(refused(decideWorkerRequest(view, req("POST", "/internal/agent-api/messages/0badbeef/reactions", { emoji: "eyes" }))),
    `You can react only to messages you have read in #eng:#7 or #ops:5be3e1aa. msg=0badbeef is not one of them.\nNext: if it is in one of them, read it first (${READ_TASK} or ${READ_THREAD}), then react again.`);
  assert.equal(refused(decideWorkerRequest(view, req("POST", "/internal/agent-api/actions/0badbeef/withdraw"))),
    "You can view or withdraw only cards you posted. msg=0badbeef is not one of them.\nNext: list the cards you posted: raft action list --target \"#eng:#7\" or raft action list --target \"#ops:5be3e1aa\"");
});

test("two holdings: marking its task done says the end hands back everything it holds", () => {
  for (const status of ["done", "closed"] as const) {
    const decision = decideWorkerRequest(twoWorker(), req("POST", "/internal/agent-api/tasks/update-status", { channel: "#eng", task_number: 7, status }));
    assert.ok(decision.kind === "allow" && decision.checkResponse);
    assert.equal(JSON.parse(decision.checkResponse(200, JSON.stringify({ ok: true, status })).text).workerNotice,
      `Marked #eng:#7 ${status}. You still hold #eng:#7 and #ops:5be3e1aa. To give back only #eng:#7: raft worker end --object "#eng:#7" --done. When all your work is finished: raft worker end --done (it hands back both).`);
  }
  // Three or more: all of them.
  const three: WorkerScopeView = { ...twoWorker(), holdings: [...twoWorker().holdings, full(object("#ops:6c6c6c6c"))] };
  const decision = decideWorkerRequest(three, req("POST", "/internal/agent-api/tasks/update-status", { channel: "#eng", task_number: 7, status: "done" }));
  assert.ok(decision.kind === "allow" && decision.checkResponse);
  assert.equal(JSON.parse(decision.checkResponse(200, JSON.stringify({ ok: true, status: "done" })).text).workerNotice,
    "Marked #eng:#7 done. You still hold #eng:#7, #ops:5be3e1aa and #ops:6c6c6c6c. To give back only #eng:#7: raft worker end --object \"#eng:#7\" --done. When all your work is finished: raft worker end --done (it hands back all of them).");
});

test("two task holdings: the scope is the union of their source threads, and each task is its own", () => {
  const view: WorkerScopeView = { ...taskWorker(), holdings: [full(object("#eng:#7", SOURCE)), full(object("#eng:#9", "bbbb2222-0000-4000-8000-000000000002"))] };
  for (const thread of ["#eng:aaaa1111", "#eng:bbbb2222"]) {
    allowed(decideWorkerRequest(view, req("GET", `/internal/agent-api/history?channel=${encodeURIComponent(thread)}`)));
    allowed(decideWorkerRequest(view, req("POST", "/internal/agent-api/v2/send", { target: thread, content: "x" })));
  }
  for (const number of [7, 9]) allowed(decideWorkerRequest(view, req("POST", "/internal/agent-api/tasks/reply", { channel: "#eng", task_number: number, content: "x" })));
  assert.match(refused(decideWorkerRequest(view, req("POST", "/internal/agent-api/v2/send", { target: "#eng:cccc3333", content: "x" }))), /^You can post only in #eng:#7 and #eng:#9 while they are delegated to you\. #eng:cccc3333 is outside them\./u);
  // Only tasks held: a message command's hint is the task's own command (message read / send take no task ref).
  assert.equal(refused(decideWorkerRequest(view, req("GET", "/internal/agent-api/history"))),
    "This command needs a conversation, and you hold 2: #eng:#7 and #eng:#9.\nNext: read one: raft task read \"#eng:#7\" or raft task read \"#eng:#9\".");
  assert.equal(refused(decideWorkerRequest(view, req("POST", "/internal/agent-api/v2/send", { content: "x" }))),
    "This command needs a conversation, and you hold 2: #eng:#7 and #eng:#9.\nNext: reply in one: raft task reply \"#eng:#7\" or raft task reply \"#eng:#9\".");
  assert.equal(refused(decideWorkerRequest(view, req("POST", "/internal/agent-api/resolve-channel", {}))),
    "This command needs a conversation, and you hold 2: #eng:#7 and #eng:#9.\nNext: add --target with one of them, e.g. --target \"#eng:#7\".");
  assert.match(refused(decideWorkerRequest(view, req("POST", "/internal/agent-api/tasks/amend", { channel: "#eng", task_number: 9, title: "x" }))), /^A Worker cannot change the task's title/u, "#9 is its own task too");
});

test("no holdings: nothing that needs a conversation is allowed (the 0 texts), its own routes are, and an --also grant still posts", () => {
  const view = noneWorker(["5e6f7a8b"]);
  for (const path of ["/internal/agent-api/knowledge?topic=worker", "/internal/agent-api/context"]) allowed(decideWorkerRequest(view, req("GET", path)));
  allowed(decideWorkerRequest(view, req("POST", "/internal/agent-api/worker/report", { kind: "needs_parent" })));
  const none = "You hold no conversation yet, and this command needs one.\nNext: wait for @tenny to hand you one (it arrives as a message), or ask now: raft worker report --kind needs_parent.";
  assert.equal(refused(decideWorkerRequest(view, req("GET", "/internal/agent-api/history"))), none);
  assert.equal(refused(decideWorkerRequest(view, req("POST", "/internal/agent-api/v2/send", { content: "x" }))), none);
  assert.equal(refused(decideWorkerRequest(view, req("POST", `/internal/agent-api/artifacts/${ART}/settle`))), none);
  assert.equal(refused(decideWorkerRequest(view, req("GET", "/internal/agent-api/history?channel=%23eng%3Aaaaa1111"))), `You hold no conversation yet, so you can't read #eng:aaaa1111.\n${READ_NEXT}`);
  assert.equal(refused(decideWorkerRequest(view, req("GET", "/internal/agent-api/tasks/read?channel=%23eng&task_number=7"))), `You hold no conversation yet, so you can't read #eng:#7.\n${READ_NEXT}`);
  assert.equal(refused(decideWorkerRequest(view, req("POST", "/internal/agent-api/v2/send", { target: "#eng:#7", content: "x" }))), `You hold no conversation yet, so you can't post in #eng:#7.\n${postNext("#eng:#7")}`);
  assert.equal(refused(decideWorkerRequest(view, req("POST", "/internal/agent-api/tasks/update-status", { channel: "#eng", task_number: 7, status: "done" }))), `You hold no conversation yet, so you can't post in #eng:#7.\n${postNext("#eng:#7")}`);
  assert.equal(refused(decideWorkerRequest(view, req("GET", "/internal/agent-api/search?q=x"))), `raft message search is not available to a Worker: it searches the whole server.\nNext: if you need something found, ${ASK}.`);
  assert.equal(refused(decideWorkerRequest(view, req("GET", "/internal/agent-api/artifacts/design-notes"))), `A Worker names an artifact by its id or link, not its title: pass its id or link.\nNext: pass the id or link of one you pushed; for another, ${ASK}.`);
  assert.equal(refused(decideWorkerRequest(view, req("GET", `/internal/agent-api/artifacts/${OTHER_ART}`))), `You hold no conversation yet: you can open only artifacts you pushed. ${OTHER_ART} is not one of them.\nNext: if you need it, ${ASK}, saying which artifact and why.`);
  assert.equal(refused(decideWorkerRequest(view, req("GET", `/internal/agent-api/attachments/${ATTACHMENT}`))), `You hold no conversation yet, so you can't download ${ATTACHMENT}.\nNext: if you need it, ${ASK}, saying which attachment and why.`);
  assert.equal(refused(decideWorkerRequest(view, req("POST", "/internal/agent-api/messages/0badbeef/reactions", { emoji: "eyes" }))), `You hold no conversation yet, so you can't react to msg=0badbeef.\nNext: if you need to react there, ${ASK}.`);
  assert.equal(refused(decideWorkerRequest(view, req("GET", "/internal/agent-api/actions"))), `You hold no conversation yet, so there are no cards you can list.\nNext: for a card elsewhere, ${ASK}.`);
  assert.equal(refused(decideWorkerRequest(view, req("POST", "/internal/agent-api/actions/0badbeef/withdraw"))), `You can view or withdraw only cards you posted. msg=0badbeef is not one of them.\nNext: for a card elsewhere, ${ASK}.`);
  // An --also grant is a post holding: a send there still goes; anything else there says --also is for posting.
  const posting = withAlso(view, ["#announcements"]);
  allowed(decideWorkerRequest(posting, req("POST", "/internal/agent-api/v2/send", { target: "#announcements", content: "x" })));
  assert.match(refused(decideWorkerRequest(posting, req("GET", "/internal/agent-api/history?channel=%23announcements"))), /^#announcements was given to you with --also for posting only/u);
  assert.equal(refused(decideWorkerRequest(posting, req("POST", "/internal/agent-api/v2/send", { target: "#random", content: "x" }))), `You can post only in #announcements, from --also. #random is outside it.\n${postNext("#random")}`);
  // Holding none with --also grants: the outside and read refusals say it can still post there.
  assert.equal(refused(decideWorkerRequest(posting, req("GET", "/internal/agent-api/history"))),
    "You hold no conversation yet, and this command needs one.\nYou can still post in #announcements (from --also).\nNext: wait for @tenny to hand you one (it arrives as a message), or ask now: raft worker report --kind needs_parent.");
  assert.equal(refused(decideWorkerRequest(posting, req("GET", "/internal/agent-api/history?channel=%23eng"))), `You hold no conversation yet, so you can't read #eng.\nYou can still post in #announcements (from --also).\n${READ_NEXT}`);
  assert.match(refused(decideWorkerRequest(withAlso(view, ["#announcements", "#ops"]), req("GET", "/internal/agent-api/history"))), /\nYou can still post in #announcements and #ops \(from --also\)\.\n/u);
});

test("one holding: a command naming no conversation keeps today's text (no list, no flag)", () => {
  assert.equal(refused(decideWorkerRequest(threadWorker(), req("POST", "/internal/agent-api/v2/send", { content: "x" }))), REACHES_OUTSIDE_THREAD);
  assert.equal(refused(decideWorkerRequest(taskWorker(), req("GET", "/internal/agent-api/history"))), REACHES_OUTSIDE_TASK);
});

test("the parent's send to worker:<name>: the Worker is named whatever it holds (Sage); no such Worker as today", () => {
  const held = (names: Record<string, readonly string[]>): ParentScopeView => ({ ...parentView, heldByWorker: (name) => names[name] ?? null });
  const to = (view: ParentScopeView, worker: string) => refused(decideParentRequest(view, req("POST", "/internal/agent-api/v2/send", { target: `worker:${worker}`, content: "x" })));
  assert.equal(to(held({ w1: ["#eng:#7"] }), "w1"), PARENT_WORKER_TARGET);
  assert.equal(to(held({ w1: ["#eng:#7", "#ops:5be3e1aa"] }), "w1"), "worker:w1 is a Worker's reports, not a conversation. To tell w1 something: raft worker send w1");
  assert.equal(to(held({ w1: [] }), "w1"), "worker:w1 is a Worker's reports, not a conversation. To tell w1 something: raft worker send w1");
  assert.equal(to(held({}), "w9"), "worker:w9 is a Worker's reports, not a conversation. To tell w9 something: raft worker send w9");
});

test("#22: delegate and undelegate are the parent's verbs: a Worker is refused both, as list, send and stop", () => {
  const view = taskWorker();
  for (const verb of ["delegate", "undelegate"]) {
    assert.equal(refused(decideWorkerRequest(view, req("POST", `/internal/agent-api/worker/${verb}`, { worker: "w2", targets: ["#eng:#9"] }))), PARENT_VERB(verb), verb);
  }
  assert.deepEqual([WORKER_ROUTE_SCOPE.workerDelegate, WORKER_ROUTE_SCOPE.workerUndelegate], [{ deny: "post" }, { deny: "post" }]);
});
