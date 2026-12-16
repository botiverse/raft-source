// Worker v1, phase 1c: what a Worker may do through its proxy, and what its
// parent may no longer do in a delegated object. Default deny for a Worker.
//
// The proxy decides by the registration's `owner` (agentCredentialProxy.ts):
// a Worker's registration is owned by its Worker key, its parent's by the
// agent id, while both send the parent's `X-Agent-Id` and credential. So the
// token the CLI used tells them apart, never a header.
//
// Every route the CLI can reach through the proxy is classified in
// WORKER_ROUTE_SCOPE (the Agent API contract's routes, the daemon's own
// routes): a new route is a compile error until it is classified, and
// workerScope.test.ts checks the table against the contracts. A request that
// matches no route is refused (as a read for GET, else as a post).
//
// What a Worker may do, by each conversation it holds (Mira's page v4, the
// surfaces page; #22: the union over its holdings, read fresh per request):
// - a thread: `message read/send/resolve/react` in the thread;
// - a task conversation: `task read/reply/view/update` on that task (status
//   only; assigning and deleting refused), and `message read/send` in its
//   source thread, which is part of the same object;
// - both: artifacts and attachments it was shown there (an artifact's id or
//   link in a message it was handed or read, an attachment of one, or an
//   artifact it pushed itself): read, download, comment and review them, push
//   a new version, or push a new one into the object; upload attachments (a
//   send checks where they land); and question cards in the object, which it
//   may view and withdraw (workerShown.ts);
// - both: `cont` (it replays the paused command's own requests, scoped like
//   any other), `raft manual` (knowledge), its agent context, the daemon's
//   version, and the local `worker report/end/follow` routes (phase 2c);
// - an app item it follows (`raft worker follow`): `inbox read/dismiss` of
//   that item (never a `--before` sweep), and `inbox read` / `message read`
//   of an app event it was handed through one (`agent-event:<id>`).
// - a post holding (`--also`): `message send` and `task reply` there only.
// Everything else is refused with the page's text (workerText.ts): with one
// conversation held, the page's; with none or several, its `...HeldText` form.

import {
  agentApiContract,
  agentGatedWriteForPath,
  agentWriteLandingTarget,
  daemonApiContract,
  formatAgentTaskRef,
  parseArtifactId,
  WORKER_SCOPE_REFUSED_CODE,
  type AgentApiRouteKey,
  type DaemonApiRouteKey,
} from "@botiverse/raft-shared";
import { formatProxyVisibleMessageTarget } from "../agentVisibleDeliveryLedger";
import { objectName, requestTargetKey, scopeOf, type DelegationObject } from "./delegationTable";
import type { WorkerHeldConversation, WorkerUnnamedCommand } from "./workerText";
import {
  parentChangesDelegatedText,
  parentTaskCreateIntoDelegatedText,
  parentWorkerTargetHeldText,
  parentWritesIntoDelegatedText,
  workerArtifactTitleHeldText,
  workerArtifactUnseenHeldText,
  workerAttachmentUnseenHeldText,
  workerCardNotOwnHeldText,
  workerCardTypeText,
  workerMarkedHeldText,
  workerNamesNoConversationText,
  workerParentVerbText,
  workerReachesOutsideHeldText,
  workerReactUnreadHeldText,
  workerSearchHeldText,
  workerOutOfScopePostHeldText,
  workerOutOfScopeReadHeldText,
  workerAlsoNotCardsText,
  workerAlsoReadText,
  workerParentTargetText,
  workerProcText,
  workerReassignText,
  workerReminderText,
  workerStartText,
  workerTaskAmendText,
  workerTaskDeleteText,
} from "./workerText";

export type WorkerScopeRouteKey = AgentApiRouteKey | DaemonApiRouteKey;

/**
 * What a Worker may do with a route. `allow`: how its request is checked
 * against the object; `deny`: which refusal it gets.
 */
export type WorkerRouteRule =
  /** `raft message read`: the `channel` it reads is in the object. */
  | { allow: "history" }
  /** `raft message send`: its `target` is in the object (`worker:` targets refused). */
  | { allow: "send" }
  /** `raft message resolve`: answered only for a message inside the object (checked on the response). */
  | { allow: "resolve" }
  /** `raft message react`: on a message the Worker was shown inside the object. */
  | { allow: "react" }
  /** `raft task read/view`: of its own task. */
  | { allow: "task_read" }
  /** `raft task reply`: on its own task. */
  | { allow: "task_reply" }
  /** `raft task update --status`: on its own task; its own `done` says how to end. */
  | { allow: "task_status" }
  /** `raft message check`: its own queue only, never its parent's stream from the Server. */
  | { allow: "events_local" }
  /** `raft attachment upload --target`: its `target` is in the object. */
  | { allow: "target" }
  /** `raft artifact push`: a new one into the object, a new version of one it was shown or pushed (its id recorded). */
  | { allow: "artifact_push" }
  /** Uploaded bytes go nowhere until a send or push lands them, which is checked. */
  | { allow: "blob_upload" }
  /** An artifact it was shown in the object or pushed, by its id or link (never a title). */
  | { allow: "artifact_shown" }
  /** An attachment of a message it was shown in the object. */
  | { allow: "attachment_shown" }
  /** `raft action prepare`: a `question:*` card in the object (its message id recorded). */
  | { allow: "card_prepare" }
  /** `raft action view/withdraw`: a card it prepared. */
  | { allow: "own_card" }
  /** `raft action list --target`: the cards of the object. */
  | { allow: "card_list" }
  /** `raft inbox read/dismiss`: an app item it follows (`raft worker follow`), or an app event it was handed through one. */
  | { allow: "app_item" }
  /** Carries no conversation. */
  | { allow: "always"; why: string }
  | { deny: "read" | "post"; why?: string }
  | { deny: "reminder" | "proc" | "reassign" | "task_delete" | "search" }
  /** `raft task amend`: its own task's title and description are the parent's (another task: outside its object). */
  | { deny: "amend" };

export const WORKER_ROUTE_SCOPE: Readonly<Record<WorkerScopeRouteKey, WorkerRouteRule>> = {
  // ── Agent API (agentApiContract: core and first-party app routes) ──
  raftbenchFindings: { deny: "read" },
  raftbenchContext: { deny: "read" },
  raftbenchSubmit: { deny: "post" },
  feedbackLocatorIngest: { deny: "post" },
  feedbackLocatorList: { deny: "read" },
  events: { allow: "events_local" },
  historyRead: { allow: "history" },
  knowledgeGet: { allow: "always", why: "raft manual get" },
  knowledgeSearch: { allow: "always", why: "raft manual search" },
  // #proj-chat:#74: the guide is the Server's text; it carries no conversation.
  uiGuide: { allow: "always", why: "raft ui guide" },
  contextSearch: { deny: "read" },
  contextRead: { deny: "read" },
  managedMcpTools: { deny: "read" },
  managedMcpCall: { deny: "post" },
  messageSend: { allow: "send" },
  messageSendV2: { allow: "send" },
  messageForward: { deny: "post" },
  messageResolve: { allow: "resolve" },
  messageSearch: { deny: "search" },
  messageReactionAdd: { allow: "react" },
  messageReactionRemove: { allow: "react" },
  messageCardUpdate: { deny: "post" },
  // #proj-chat:#74: not a Worker's. Its credential is its parent's, so a rule here must hold it to views it sent in its object.
  messageUiSource: { deny: "read" },
  // #proj-chat:#56: not a Worker's yet. Its credential is its parent's, so a rule here must hold it to messages it sent in its object.
  messageEditRead: { deny: "read" },
  messageEdit: { deny: "post" },
  messageDelete: { deny: "post" },
  channelJoin: { deny: "post" },
  channelLeave: { deny: "post" },
  channelMute: { deny: "post" },
  channelUnmute: { deny: "post" },
  channelArchive: { deny: "post" },
  channelUnarchive: { deny: "post" },
  channelCreate: { deny: "post" },
  channelUpdate: { deny: "post" },
  channelMemberAdd: { deny: "post" },
  channelMemberRemove: { deny: "post" },
  channelMemberRole: { deny: "post" },
  channelMembers: { deny: "read" },
  resolveChannel: { allow: "target" },
  threadFollow: { deny: "post" },
  threadUnfollow: { deny: "post" },
  threadList: { deny: "read" },
  focus: { deny: "post" },
  unfocus: { deny: "post" },
  focusList: { deny: "read" },
  inboxList: { deny: "read" },
  inboxRead: { allow: "app_item" },
  inboxDismiss: { allow: "app_item" },
  inboxAppFollow: { deny: "post" },
  inboxAppMute: { deny: "post" },
  inboxRows: { deny: "read" },
  agentContext: { allow: "always", why: "identity and features (cont, held sends)" },
  serverInfo: { deny: "read" },
  userChannels: { deny: "read" },
  agentStateHistory: { deny: "read" },
  serverCreateChoices: { deny: "read" },
  serverUpdate: { deny: "post" },
  serverLabs: { deny: "read" },
  serverLabsAccess: { deny: "post" },
  serverLabEnrollment: { deny: "post" },
  mentionActionsPending: { deny: "read" },
  senderMentionDeliveries: { deny: "read" },
  mentionActionsExecute: { deny: "post" },
  taskClaim: { deny: "reassign" },
  taskList: { deny: "read" },
  taskCreate: { deny: "post" },
  taskUnclaim: { deny: "reassign" },
  taskAssign: { deny: "reassign" },
  taskUpdateStatus: { allow: "task_status" },
  taskResourceReceipt: { deny: "post" },
  taskDelete: { deny: "task_delete" },
  taskConvert: { deny: "post" },
  taskAmend: { deny: "amend" },
  taskHistory: { allow: "task_read" },
  taskView: { allow: "task_read" },
  taskRead: { allow: "task_read" },
  taskReply: { allow: "task_reply" },
  taskFollowing: { deny: "read" },
  taskFollow: { deny: "post" },
  taskUnfollow: { deny: "post" },
  taskIdleNudge: { deny: "post" },
  migrationRetry: { deny: "post" },
  reminderList: { deny: "reminder" },
  reminderCreate: { deny: "reminder" },
  reminderCancel: { deny: "reminder" },
  reminderSnooze: { deny: "reminder" },
  reminderUpdate: { deny: "reminder" },
  appSourceAck: { deny: "post" },
  reminderLog: { deny: "reminder" },
  appConfigGet: { deny: "read" },
  appConfigPatch: { deny: "post" },
  profileShow: { deny: "read" },
  profileUpdate: { deny: "post" },
  profileAvatarUpdate: { deny: "post" },
  integrationList: { deny: "read" },
  integrationMarketplaceSearch: { deny: "read" },
  integrationToken: { deny: "post" },
  integrationLogin: { deny: "post" },
  integrationAppPrepare: { deny: "post" },
  integrationAppRotateSecret: { deny: "post" },
  integrationAppTransferOwner: { deny: "post" },
  integrationAppUpdate: { deny: "post" },
  integrationAppManage: { deny: "post" },
  integrationAppLogoUpdate: { deny: "post" },
  integrationAppMonochromeIconUpdate: { deny: "post" },
  integrationAppList: { deny: "read" },
  integrationAppCardButtons: { deny: "post" },
  integrationAppStatus: { deny: "read" },
  integrationAppReleaseNoteAdd: { deny: "post" },
  integrationAppReleaseNoteList: { deny: "read" },
  integrationAppReleaseNoteWithdraw: { deny: "post" },
  integrationReleaseNotes: { deny: "read" },
  actionPrepare: { allow: "card_prepare" },
  actionWithdraw: { allow: "own_card" },
  // A Worker prepares only question cards, so it never proposed an external agent; the login is its parent's to claim.
  actionClaimExternalAgentLogin: { deny: "post" },
  actionList: { allow: "card_list" },
  actionView: { allow: "own_card" },
  actionOperations: { deny: "read" },
  attachmentUpload: { allow: "blob_upload" },
  attachmentUploadCapabilities: { allow: "always", why: "the upload limits" },
  attachmentUploadSessionCreate: { allow: "blob_upload" },
  attachmentUploadSessionComplete: { allow: "blob_upload" },
  attachmentUploadSessionCancel: { allow: "blob_upload" },
  attachmentUploadSessionStatus: { allow: "blob_upload" },
  attachmentDownload: { allow: "attachment_shown" },
  attachmentDownloadUrl: { allow: "attachment_shown" },
  attachmentCommentsList: { allow: "attachment_shown" },
  pushWebhookStatus: { deny: "read" },
  pushWebhookRegister: { deny: "post" },
  pushWebhookDelete: { deny: "post" },
  mentionsList: { deny: "read" },
  artifactList: { deny: "read" },
  artifactRead: { allow: "artifact_shown" },
  artifactFile: { allow: "artifact_shown" },
  artifactFileContent: { allow: "artifact_shown" },
  artifactComments: { allow: "artifact_shown" },
  artifactPublish: { allow: "artifact_push" },
  artifactImport: { deny: "post" },
  artifactUpload: { allow: "blob_upload" },
  artifactCommentImageUpload: { allow: "artifact_shown" },
  artifactCommentImage: { allow: "artifact_shown" },
  artifactCheck: { allow: "artifact_shown" },
  artifactCheckShot: { allow: "artifact_shown" },
  artifactComment: { allow: "artifact_shown" },
  artifactReview: { allow: "artifact_shown" },
  artifactCommentResolve: { allow: "artifact_shown" },
  artifactCommentReopen: { allow: "artifact_shown" },
  artifactSettle: { deny: "post" },
  artifactUnsettle: { deny: "post" },
  artifactSubscribe: { deny: "post" },
  artifactUnsubscribe: { deny: "post" },
  artifactMove: { deny: "post" },
  artifactDelete: { deny: "post" },
  artifactSaveAttachment: { deny: "post" },
  // ── The daemon's own routes (daemonApiContract) ──
  runtimeVersion: { allow: "always", why: "the daemon's version" },
  inboxCheck: { deny: "read" },
  inboxAck: { deny: "post" },
  thirdPartyEventsAck: { deny: "post" },
  inboxSeal: { deny: "post" },
  inboxUnseal: { deny: "post" },
  procList: { deny: "proc" },
  procStart: { deny: "proc" },
  procStop: { deny: "proc" },
  procLogs: { deny: "proc" },
  // `raft worker`: decided by its verb before this table (WORKER_LOCAL_PREFIX): report and end are the Worker's own.
  workerStart: { deny: "post" },
  workerList: { deny: "read" },
  workerRuntimes: { deny: "read" },
  workerSend: { deny: "post" },
  workerBroadcast: { deny: "post" },
  workerStop: { deny: "post" },
  // #22: the parent's (a Worker hands nothing to another Worker, nor takes it back).
  workerDelegate: { deny: "post" },
  workerUndelegate: { deny: "post" },
  workerReport: { allow: "always", why: "the Worker's own report to its parent" },
  workerEnd: { allow: "always", why: "the Worker's own end" },
  workerFollow: { allow: "always", why: "the Worker's own app items (raft worker follow)" },
  wakeHintsFetch: { deny: "read" },
  activityForward: { deny: "post" },
};

/** The phase 2c local routes, `/internal/agent-api/worker/<verb>`: a Worker reports and ends; it never starts, lists, sends to or stops Workers. */
const WORKER_LOCAL_PREFIX = "/internal/agent-api/worker/";
const WORKER_OWN_VERBS: ReadonlySet<string> = new Set(["report", "end", "follow"]);
/** The parent's own verbs (`raft worker list/send/stop`; #22: `delegate` / `undelegate`). */
const WORKER_PARENT_VERBS: ReadonlySet<string> = new Set(["list", "runtimes", "send", "broadcast", "stop", "delegate", "undelegate"]);

interface RouteEntry {
  key: WorkerScopeRouteKey;
  method: string;
  pattern: RegExp;
  params: string[];
  client: { resource: string; method: string };
}

function compile(key: string, method: string, fullPath: string, client: { resource: string; method: string }): RouteEntry {
  const params: string[] = [];
  const source = fullPath.split("/").map((segment) => {
    if (!segment.startsWith(":")) return segment.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    params.push(segment.slice(1));
    return "([^/]+)";
  }).join("/");
  return { key: key as WorkerScopeRouteKey, method, pattern: new RegExp(`^${source}$`), params, client };
}

/** Every contract route, literal paths before parameterised ones (`/tasks/view` before `/tasks/:x`). */
const ROUTES: readonly RouteEntry[] = [
  ...Object.values(agentApiContract).map((route) => compile(route.key, route.method, route.fullPath, route.client)),
  ...Object.values(daemonApiContract).map((route) => compile(route.key, route.method, route.fullPath, route.client)),
].sort((a, b) => a.params.length - b.params.length);

export function matchWorkerScopeRoute(method: string, pathname: string): { route: RouteEntry; params: Record<string, string> } | null {
  for (const route of ROUTES) {
    if (route.method !== method) continue;
    const match = route.pattern.exec(pathname);
    if (!match) continue;
    const params: Record<string, string> = {};
    route.params.forEach((name, index) => { params[name] = decodeURIComponent(match[index + 1]!); });
    return { route, params };
  }
  return null;
}

/** Every route the table classifies, for the guard test. */
export function workerScopeRouteKeys(): WorkerScopeRouteKey[] {
  return ROUTES.map((route) => route.key);
}

export interface ScopeRequest {
  method: string;
  pathname: string;
  query: URLSearchParams;
  /** The JSON body (`{}` when there is none or it is not JSON). */
  body: Record<string, unknown>;
}

/** A response the proxy hands on, after a scope check of what came back. */
export type ScopeResponseCheck = (status: number, text: string) => { status: number; text: string };

export type ScopeDecision =
  | { kind: "allow"; localEventsOnly?: true; checkResponse?: ScopeResponseCheck }
  | { kind: "refuse"; text: string };

/** One conversation a Worker holds, as its scope reads it: delegated (`full`), or one it may post in (`post`, `--also`). */
export type WorkerScopeHolding =
  | { mode: "full"; object: DelegationObject }
  | { mode: "post"; object: { kind: "post"; target: string } };

/** What the proxy knows of the Worker a request comes from (WorkerHost), read fresh for each request. */
export interface WorkerScopeView {
  /** What it holds now, in the order it took them (none, one or several; #22). */
  holdings: readonly WorkerScopeHolding[];
  workerName: string;
  parentHandle: string;
  /** Whether the Worker was shown this message (full or short id) in a conversation it holds. */
  sawMessageInScope(messageId: string): boolean;
  /** Whether it was shown this artifact (`pt_<uuid>`) in its object, or pushed it. */
  sawArtifact(id: string): boolean;
  /** Whether it was shown this attachment (its id) on a message in its object. */
  sawAttachment(id: string): boolean;
  /** Whether it prepared this card (full or short message id). */
  ownCard(messageId: string): boolean;
  /** What a read of its object answered (JSON text): the artifacts and attachments in it are shown to it. */
  recordShown(responseText: string): void;
  /** It pushed this artifact. */
  recordArtifact(id: string): void;
  /** It prepared this card. */
  recordCard(messageId: string): void;
  /** Whether it follows this app item (`raft worker follow`, `app:<app>/<ref>` as given). */
  followsAppItem?(target: string): boolean;
  /** Whether it was handed this app event (full or 8+ character id) through an app item it follows. */
  wasHandedAppEvent?(eventId: string): boolean;
}

/** What the proxy knows of a parent's delegations (WorkerHost). */
export interface ParentScopeView {
  /** The Worker holding this conversation (a thread, a task conversation, a task's source thread), with its object and its latest progress line. */
  holderOf(target: string): { worker: string; object: string; progress?: { text: string; ageMs: number } | null } | null;
  /** What a Worker of this name holds now (its full holdings' targets, none or several), if it runs; null: no such Worker. */
  heldByWorker(name: string): readonly string[] | null;
  /** The live task delegation whose source thread (where it was asked) this is: its line goes under what the parent reads there. */
  sourceOf?(target: string): { worker: string; task: string; since?: string } | null;
  /** Whether a message handed back from this object allows the parent one reply there now. */
  hasReply?(object: string): boolean;
  /** That reply was posted (the Server sent it): it is used up. */
  useReply?(object: string): void;
  /** The parent's one reply in this object was posted (its next write there is refused, saying so). */
  replyUsed?(object: string): boolean;
  /** The Worker holding the task conversation this thread form (`#eng:abcd1234`) names, as `holderOf` its task ref: a post there is a post in it. */
  holderOfThreadForm?(target: string): { worker: string; object: string; progress?: { text: string; ageMs: number } | null } | null;
}

const ALLOW: ScopeDecision = { kind: "allow" };

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function taskNumberOf(value: unknown): number | undefined {
  const number = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  return Number.isInteger(number) && number > 0 ? number : undefined;
}

/** The task ref a `channel` + `task_number` pair names. */
function taskRefOf(channel: unknown, taskNumber: unknown): string | undefined {
  const board = text(channel);
  const number = taskNumberOf(taskNumber);
  if (!board || number === undefined) return undefined;
  return formatAgentTaskRef(board, number) ?? undefined;
}

/** The conversation a refused request reached for, as the refusal names it; undefined when it names none. */
function outsideOf(request: ScopeRequest): string | undefined {
  const { body, query } = request;
  return text(body.target)
    ?? taskRefOf(body.channel, body.task_number) ?? taskRefOf(query.get("channel"), query.get("task_number"))
    ?? text(body.channel) ?? text(query.get("channel")) ?? text(query.get("target"));
}

export function decideWorkerRequest(view: WorkerScopeView, request: ScopeRequest): ScopeDecision {
  // What it holds: the union of its full holdings' scopes (a task's with its source thread), and its post holdings.
  const fulls = view.holdings.flatMap((holding) => (holding.mode === "full" ? [holding.object] : []));
  const held: WorkerHeldConversation[] = fulls.map((object) => ({ target: objectName(object), kind: object.kind }));
  const targets = new Set(fulls.flatMap((object) => scopeOf(object)));
  const inScope = (target: string | undefined) => target !== undefined && targets.has(requestTargetKey(target));
  // Its --also grant: a post there (a send, a task reply), nothing else.
  const also = view.holdings.flatMap((holding) => (holding.mode === "post" ? [holding.object.target] : []));
  const granted = (target: string | undefined) => target !== undefined && also.some((each) => requestTargetKey(each) === requestTargetKey(target));
  /** The task holding this ref names, if it holds that task. */
  const ownTask = (ref: string | undefined) => (ref === undefined ? undefined : fulls.find((object) => object.kind === "task" && requestTargetKey(ref) === object.target));
  const isOwnTask = (ref: string | undefined) => ownTask(ref) !== undefined;
  // A command that names no conversation reaches outside what it holds as a whole.
  const outside: ScopeDecision = { kind: "refuse", text: workerReachesOutsideHeldText(held, view.parentHandle, also) };
  // A command that names it with --target, while the Worker holds several: the list, and a --target that command takes (design §10.3).
  const unnamed = (command: WorkerUnnamedCommand | undefined): ScopeDecision => (command !== undefined && held.length > 1 ? { kind: "refuse", text: workerNamesNoConversationText(held, command) } : outside);
  const followed = (target: string | undefined) => target !== undefined && view.followsAppItem?.(target) === true;
  const handedEvent = (target: string | undefined) => {
    const id = target !== undefined && /^agent-event:/iu.test(target) ? target.slice("agent-event:".length).trim() : "";
    return id.length > 0 && view.wasHandedAppEvent?.(id) === true;
  };
  // An --also conversation is for posting only: its read says so.
  const readText = (target: string) => granted(target) ? workerAlsoReadText(target, view.parentHandle) : workerOutOfScopeReadHeldText(held, target, view.parentHandle, also);
  const read = (target: string | undefined, command?: WorkerUnnamedCommand): ScopeDecision => target === undefined ? unnamed(command) : { kind: "refuse", text: readText(target) };
  // Outside both what it holds and its --also: the sentence names them; another kind of post in an --also conversation keeps the holdings'.
  const post = (target: string | undefined, command?: WorkerUnnamedCommand): ScopeDecision => target === undefined
    ? unnamed(command)
    : { kind: "refuse", text: workerOutOfScopePostHeldText(held, target, view.parentHandle, granted(target) ? [] : also) };
  // A card, an artifact or an attachment aimed at an --also conversation: --also grants messages only.
  const notMessage = (target: string | undefined, command?: WorkerUnnamedCommand): ScopeDecision => granted(target)
    ? { kind: "refuse", text: workerAlsoNotCardsText(target!, view.parentHandle) }
    : post(target, command);

  // A read of the object: what it shows (artifact links, attachments) the Worker may then open.
  const shown: ScopeDecision = {
    kind: "allow",
    checkResponse: (status, responseText) => {
      if (status >= 200 && status < 300) view.recordShown(responseText);
      return { status, text: responseText };
    },
  };
  const recordingPushed: ScopeDecision = {
    kind: "allow",
    checkResponse: (status, responseText) => {
      const artifact = status >= 200 && status < 300 ? parseJson(responseText)?.artifact : null;
      const id = artifact && typeof artifact === "object" ? (artifact as Record<string, unknown>).id : null;
      if (typeof id === "string") view.recordArtifact(id);
      return { status, text: responseText };
    },
  };

  if (request.pathname.startsWith(WORKER_LOCAL_PREFIX)) {
    const verb = request.pathname.slice(WORKER_LOCAL_PREFIX.length).split("/")[0] ?? "";
    if (WORKER_OWN_VERBS.has(verb)) return ALLOW;
    if (verb === "start") return { kind: "refuse", text: workerStartText(view.parentHandle) };
    // #37: `broadcast` is the CLI's `raft worker send --all / --to`.
    if (WORKER_PARENT_VERBS.has(verb)) return { kind: "refuse", text: workerParentVerbText(verb === "broadcast" ? "send" : verb, view.parentHandle) };
    return outside;
  }
  const matched = matchWorkerScopeRoute(request.method, request.pathname);
  if (!matched) return outside;
  const { route, params } = matched;
  const rule = WORKER_ROUTE_SCOPE[route.key];
  const { body, query } = request;
  if ("deny" in rule) {
    switch (rule.deny) {
      case "read": return read(outsideOf(request));
      case "post": return route.key.startsWith("artifact") ? notMessage(outsideOf(request)) : post(outsideOf(request));
      case "search": return { kind: "refuse", text: workerSearchHeldText(held, view.parentHandle) };
      case "reminder": return { kind: "refuse", text: workerReminderText() };
      case "proc": return { kind: "refuse", text: workerProcText(view.parentHandle) };
      case "reassign": return { kind: "refuse", text: workerReassignText(view.parentHandle) };
      case "task_delete": return { kind: "refuse", text: workerTaskDeleteText() };
      case "amend": {
        const ref = taskRefOf(body.channel, body.task_number);
        return isOwnTask(ref) ? { kind: "refuse", text: workerTaskAmendText(view.parentHandle) } : post(outsideOf(request));
      }
    }
  }
  switch (rule.allow) {
    case "always":
      return ALLOW;
    case "events_local":
      return { kind: "allow", localEventsOnly: true };
    case "history": {
      const channel = text(query.get("channel"));
      return inScope(channel) ? shown : handedEvent(channel) ? ALLOW : read(channel, "message_read");
    }
    case "target": {
      const target = text(body.target);
      // `raft attachment upload --target` (resolveChannel, its one route).
      return inScope(target) ? ALLOW : notMessage(target, "attachment_upload");
    }
    case "blob_upload":
      return ALLOW;
    case "artifact_push": {
      if (body.artifact === undefined) {
        const target = text(body.target);
        return inScope(target) ? recordingPushed : notMessage(target, "artifact_push");
      }
      const named = String(body.artifact);
      const id = parseArtifactId(named.trim());
      if (!id) return { kind: "refuse", text: workerArtifactTitleHeldText(held, view.parentHandle) };
      return view.sawArtifact(id) ? recordingPushed : { kind: "refuse", text: workerArtifactUnseenHeldText(held, named, view.parentHandle) };
    }
    case "artifact_shown": {
      // Pre-checked on the request: some of these answer bytes, which a response check would read as text.
      const named = params.artifact ?? "";
      const id = parseArtifactId(named.trim());
      if (!id) return { kind: "refuse", text: workerArtifactTitleHeldText(held, view.parentHandle) };
      return view.sawArtifact(id) ? ALLOW : { kind: "refuse", text: workerArtifactUnseenHeldText(held, named, view.parentHandle) };
    }
    case "attachment_shown": {
      const id = params.attachmentId ?? "";
      return view.sawAttachment(id) ? ALLOW : { kind: "refuse", text: workerAttachmentUnseenHeldText(held, id, view.parentHandle) };
    }
    case "card_prepare": {
      const target = text(body.target);
      if (!inScope(target)) return notMessage(target, "action_prepare");
      const action = body.action && typeof body.action === "object" ? body.action as Record<string, unknown> : {};
      const type = text(action.type) ?? "";
      if (!type.startsWith("question:")) return { kind: "refuse", text: workerCardTypeText(type, view.parentHandle) };
      return {
        kind: "allow",
        checkResponse: (status, responseText) => {
          const answer = status >= 200 && status < 300 ? parseJson(responseText) : null;
          if (answer && typeof answer.messageId === "string") view.recordCard(answer.messageId);
          return { status, text: responseText };
        },
      };
    }
    case "own_card": {
      const messageId = params.messageId ?? "";
      return view.ownCard(messageId) ? ALLOW : { kind: "refuse", text: workerCardNotOwnHeldText(held, messageId, view.parentHandle) };
    }
    case "card_list": {
      const target = text(query.get("target"));
      if (target === undefined) return { kind: "refuse", text: workerCardNotOwnHeldText(held, null, view.parentHandle) };
      return inScope(target) ? ALLOW : read(target);
    }
    case "app_item": {
      const target = text(body.target);
      if (route.key === "inboxRead") return followed(target) || handedEvent(target) ? ALLOW : read(target);
      // A dismiss of its own app item only (never `--before`, which sweeps the parent's whole inbox).
      return followed(target) && body.before === undefined ? ALLOW : post(target);
    }
    case "send": {
      const target = text(body.target);
      if (target?.toLowerCase() === "worker:parent") return { kind: "refuse", text: workerParentTargetText(view.parentHandle) };
      return inScope(target) || granted(target) ? ALLOW : post(target, "message_send");
    }
    case "resolve":
      return {
        kind: "allow",
        checkResponse: (status, responseText) => {
          if (status < 200 || status >= 300) return { status, text: responseText };
          const message = parseJson(responseText)?.message;
          const where = message && typeof message === "object" ? formatProxyVisibleMessageTarget(message as never) : undefined;
          if (inScope(where)) {
            view.recordShown(responseText);
            return { status, text: responseText };
          }
          // No message to place (not JSON, no message): never handed on.
          return refusalResponse(readText(where ?? `msg=${params.msgId ?? ""}`));
        },
      };
    case "react": {
      const messageId = params.msgId ?? "";
      return view.sawMessageInScope(messageId) ? ALLOW : { kind: "refuse", text: workerReactUnreadHeldText(held, messageId, view.parentHandle) };
    }
    case "task_read": {
      const ref = taskRefOf(query.get("channel"), query.get("task_number"));
      return isOwnTask(ref) ? shown : read(ref);
    }
    case "task_reply": {
      const ref = taskRefOf(body.channel, body.task_number);
      return isOwnTask(ref) || granted(ref) ? ALLOW : post(ref);
    }
    case "task_status": {
      const ref = taskRefOf(body.channel, body.task_number);
      const task = ownTask(ref);
      if (!task) return post(ref);
      const requested = body.status;
      if (requested !== "done" && requested !== "closed") return ALLOW;
      // Its own done or closed: the task stays with it until it ends (`raft worker end --done`, which hands back all it holds).
      return {
        kind: "allow",
        checkResponse: (status, responseText) => {
          const parsed = status >= 200 && status < 300 ? parseJson(responseText) : null;
          // Only a stored done/closed gets the receipt (a held write answers without `ok`; a status the server changed is not it).
          if (!parsed || parsed.ok !== true || (parsed.status !== undefined && parsed.status !== requested)) return { status, text: responseText };
          const notice = workerMarkedHeldText(objectName(task), requested, held);
          return { status, text: JSON.stringify({ ...parsed, workerNotice: notice }) };
        },
      };
    }
  }
}

/**
 * The parent's writes into an object one of its Workers holds, and its sends
 * to `worker:` targets. Reads stay allowed. Every gated write the shared table
 * knows (agentGatedWriteForPath) is checked at its landing
 * (agentWriteLandingTarget), plus the posts it does not gate (v2 send, task
 * reply, forward, action prepare). A post gets the posts text, a task create
 * from a message in the object its own, a change of the task the changes text.
 */
export function decideParentRequest(view: ParentScopeView, request: ScopeRequest): ScopeDecision {
  if (request.method !== "POST") return ALLOW;
  const { body, pathname } = request;
  const post = (target: string | undefined): ScopeDecision => {
    // A task conversation by its thread form is the same conversation (its one reply, its refusal).
    const holder = target ? view.holderOf(target) ?? view.holderOfThreadForm?.(target) ?? null : null;
    if (!holder) return ALLOW;
    // A person's message its Worker did not answer in time came back to the parent: one reply there is the parent's,
    // used up only by a post the Server sent (a held draft or an error leaves it).
    if (view.hasReply?.(holder.object)) {
      return {
        kind: "allow",
        checkResponse: (status, responseText) => {
          const answer = status >= 200 && status < 300 ? parseJson(responseText) : null;
          if (answer && answer.state !== "held" && answer.state !== "draft" && (answer.state === "sent" || typeof answer.messageId === "string")) view.useReply?.(holder.object);
          return { status, text: responseText };
        },
      };
    }
    const used = view.replyUsed?.(holder.object) ? "Your one reply there was posted. " : "";
    return { kind: "refuse", text: `${used}${parentWritesIntoDelegatedText(holder.object, holder.worker)}` };
  };
  const sendTo = (target: string | undefined): ScopeDecision => {
    if (target?.toLowerCase().startsWith("worker:")) {
      const name = target.slice("worker:".length);
      return { kind: "refuse", text: parentWorkerTargetHeldText(name, view.heldByWorker(name)) };
    }
    return post(target);
  };
  const action = agentGatedWriteForPath(pathname);
  if (action === "send") return sendTo(text(body.target));
  if (action === "task_create") {
    const holder = (() => {
      const landing = agentWriteLandingTarget(action, body);
      return landing ? view.holderOf(landing) : null;
    })();
    return holder ? { kind: "refuse", text: parentTaskCreateIntoDelegatedText(holder.object, holder.worker) } : ALLOW;
  }
  if (action === "task_claim") {
    // A claim of several tasks: each one; any held by a Worker refuses all of it.
    const numbers = Array.isArray(body.task_numbers) ? body.task_numbers : [];
    for (const number of numbers) {
      const ref = taskRefOf(body.channel, number);
      const holder = ref ? view.holderOf(ref) : null;
      if (holder) return { kind: "refuse", text: parentChangesDelegatedText(holder.object, holder.worker, numbers.length > 1) };
    }
    return ALLOW;
  }
  if (action) {
    // update, assign, unclaim, amend: a change of the task.
    const landing = agentWriteLandingTarget(action, body);
    const holder = landing ? view.holderOf(landing) : null;
    return holder ? { kind: "refuse", text: parentChangesDelegatedText(holder.object, holder.worker) } : ALLOW;
  }
  const matched = matchWorkerScopeRoute(request.method, pathname);
  switch (matched?.route.key) {
    case "messageSendV2":
      return sendTo(text(body.target));
    case "taskReply":
      return post(taskRefOf(body.channel, body.task_number));
    case "messageForward": {
      const targets = Array.isArray(body.targets) ? body.targets : [];
      for (const target of targets) {
        const decision = sendTo(text(target));
        if (decision.kind === "refuse") return decision;
      }
      return ALLOW;
    }
    case "actionPrepare":
      return post(text(body.target));
    default:
      return ALLOW;
  }
}

/**
 * The parent's `raft inbox check` page: a row of a delegated conversation is
 * marked `delegated` (its Worker, its object, its unread count as `newCount`,
 * the Worker's latest progress line) and counts as nothing unread, so the CLI
 * prints the "with" row and no read command. Every other row is as the
 * Server sent it.
 */
export function rewriteParentInboxPage(view: ParentScopeView, status: number, responseText: string): { status: number; text: string } {
  if (status < 200 || status >= 300) return { status, text: responseText };
  const page = parseJson(responseText);
  if (!page) return { status, text: responseText };
  let conversations = 0;
  let mentions = 0;
  const mark = (row: unknown, counted: boolean) => {
    if (!row || typeof row !== "object") return row;
    const fields = row as Record<string, unknown>;
    const target = text(fields.target);
    const holder = target ? view.holderOf(target) : null;
    if (!holder) return row;
    const unread = typeof fields.unread === "number" ? fields.unread : 0;
    if (counted) {
      if (unread > 0) conversations += 1;
      if (typeof fields.mentions === "number") mentions += fields.mentions;
    }
    return {
      ...fields,
      unread: 0,
      ...(typeof fields.mentions === "number" ? { mentions: 0 } : {}),
      delegated: { worker: holder.worker, object: holder.object, newCount: unread, ...(holder.progress ? { progress: holder.progress } : {}) },
    };
  };
  const rewritten: Record<string, unknown> = { ...page };
  if (Array.isArray(page.items)) rewritten.items = page.items.map((item) => mark(item, true));
  if (Array.isArray(page.rows)) rewritten.rows = page.rows.map((row) => mark(row, false));
  const totals = page.totals;
  if (totals && typeof totals === "object" && (conversations > 0 || mentions > 0)) {
    const counts = totals as Record<string, unknown>;
    rewritten.totals = {
      ...counts,
      ...(typeof counts.conversations === "number" ? { conversations: Math.max(0, counts.conversations - conversations) } : {}),
      ...(typeof counts.mentions === "number" ? { mentions: Math.max(0, counts.mentions - mentions) } : {}),
    };
  }
  return { status, text: JSON.stringify(rewritten) };
}

/**
 * The parent's `raft focus` / `raft unfocus` answers: an entry of a
 * delegated conversation is marked `delegated` (its Worker, its object, the
 * Worker's latest progress line), so the CLI names who holds it. Nothing
 * else changes.
 */
export function rewriteParentFocusAnswer(view: ParentScopeView, status: number, responseText: string): { status: number; text: string } {
  if (status < 200 || status >= 300) return { status, text: responseText };
  const answer = parseJson(responseText);
  if (!answer) return { status, text: responseText };
  let marked = 0;
  const mark = (entry: unknown) => {
    if (!entry || typeof entry !== "object") return entry;
    const fields = entry as Record<string, unknown>;
    const target = text(fields.target);
    const holder = target ? view.holderOf(target) : null;
    if (!holder) return entry;
    marked += 1;
    return { ...fields, delegated: { worker: holder.worker, object: holder.object, ...(holder.progress ? { progress: holder.progress } : {}) } };
  };
  const rewritten: Record<string, unknown> = { ...answer };
  if (Array.isArray(answer.entries)) rewritten.entries = answer.entries.map(mark);
  if (answer.focused && typeof answer.focused === "object") rewritten.focused = mark(answer.focused);
  return marked > 0 ? { status, text: JSON.stringify(rewritten) } : { status, text: responseText };
}

export { WORKER_SCOPE_REFUSED_CODE };

/** The proxy's answer for a refusal: the CLI prints `error` as it is (code `worker_scope_refused`). */
export function refusalResponse(refusal: string): { status: number; text: string } {
  return { status: 403, text: JSON.stringify({ error: refusal, code: WORKER_SCOPE_REFUSED_CODE }) };
}

function parseJson(responseText: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(responseText);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
}
