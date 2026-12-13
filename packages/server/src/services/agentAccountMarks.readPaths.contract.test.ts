// The paths that hand an agent a message's sender name, listed (#wg-ax:#113).
// A name an agent reads is a handle only for a live account, so each path
// sends the name with its mark (services/agentAccountMarks.ts).
//
// What this test checks, by reading the Server's source as text:
// - each listed path still holds the text that takes the marking step;
// - in all of src: every line that writes `sender_name:` or `delegated_by:`,
//   every call of the row mappers and every agent read of reactions is one
//   listed here;
// - in the two agent route files (routes/internal.ts, routes/internalAgentApi.ts):
//   every line that writes `senderName:`, and every read of stored message
//   rows (listMessages, listMessagesByIds, getMessageContext,
//   getMessageContextBySeq, searchMessagesForAgent), is one listed here with
//   where its rows go.
//
// What it cannot see (each needs its own review):
// - a `senderName:` written by a service (channelService, searchService,
//   notifications, …): most are for the web, and text cannot tell which reach
//   an agent;
// - a name under another key. Marked, and listed below: a task row's creator
//   and assignee (the board, `--mine`, the task view), a task history
//   event's actor, who handed a held task over (`waiting.assignedBy`), who
//   holds a task an agent's claim was refused for (`conflict.currentAssignee`,
//   and the refusal's `reason`), an attachment comment's sender; an Artifact's actors have a name only when
//   live (apps/artifacts apiCommon `namer`). Tested in
//   routes/internalAgentApi.taskActorsLive.api.test.ts,
//   routes/taskWaitingOnYou.api.test.ts,
//   routes/internalAgentApi.attachmentComments.test.ts and
//   apps/artifacts/comments.api.test.ts. NOT marked: DM peer names in a
//   target. Of the `latestSender` /
//   `latestSenderName` an agent receives, the agent's own inbox rows are
//   marked (agentInboxLatestSenderOf; tested in
//   routes/internalAgentApi.inboxLatestSenderLive.api.test.ts);
// - a row a route gets from a call not in the list above, or a name built
//   under a computed or shorthand key (`{ senderName }`);
// - whether the code is right: it pins text, the behaviour is tested in
//   routes/internal.senderLive.api.test.ts and
//   routes/internalAgentApi.taskEditorLive.api.test.ts.
//
// Adding a read path: put it through withAgentAccountMarks (stored rows) or
// agentSenderNameFields (a delivery), then list it below.
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "vitest";

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) return name === "test" || name === "node_modules" ? [] : sourceFiles(full);
    return /\.ts$/.test(name) && !/\.test\.ts$|\.testkit\.ts$|\.fixtures?\.ts$/.test(name) ? [full] : [];
  });
}

const FILES = sourceFiles(SRC);
const read = (relative: string) => readFileSync(path.join(SRC, relative), "utf8");
const count = (text: string, needle: string) => text.split(needle).length - 1;
/** Every line of the Server's source that holds `needle`, as `file: line`, comments left out. */
function linesWith(needle: RegExp): string[] {
  return FILES.flatMap((file) => readFileSync(file, "utf8").split("\n")
    .filter((line) => needle.test(line) && !/^\s*(\/\/|\*|\/\*)/.test(line))
    .map((line) => `${path.relative(SRC, file)}: ${line.trim()}`));
}

/**
 * The agent read paths: where each is, and the text that shows it takes the
 * marking step. `times`: how often that text stands in the file.
 */
const READ_PATHS: Array<{ path: string; file: string; marks: string; times?: number }> = [
  // Deliveries: the sender is read once (getSenderIdentity) and named through agentSenderNameFields.
  { path: "live delivery, a batch of a conversation's messages", file: "services/messageService.ts", marks: "        ...agentSenderNameFields(senderIdentity, message),\n        sender_description: senderDescriptionFor(agentDescriptionViewer(channel.serverId), senderIdentity.description)," },
  { path: "a single message delivered again", file: "services/messageService.ts", marks: "      ...agentSenderNameFields(senderIdentity, message),\n      sender_description: senderDescription," },
  { path: "resume catch-up", file: "services/messageService.ts", marks: "        ...agentSenderNameFields(identity, row)," },
  { path: "resume catch-up rows (the assignee and the stored rows' marks)", file: "services/messageService.ts", marks: "const rows = await withAgentAccountMarks(await enrichWithSenderNames(selectedRawRows," },
  { path: "live delivery in a joint thread or task conversation", file: "services/messageService.ts", marks: "          ...agentSenderNameFields(senderIdentity, message),\n          sender_description: senderDescriptionFor(agentDescriptionViewer(projection.localServerId), senderDescription)," },
  { path: "live delivery to a joint channel's other servers", file: "services/messageService.ts", marks: "            ...agentSenderNameFields(senderIdentity, message),\n            sender_type: toAgentVisibleSenderType(senderType)," },
  { path: "live delivery of a send", file: "services/messageService.ts", marks: "        ...agentSenderNameFields(senderIdentity, message),\n        sender_description: senderDescriptionFor(agentDescriptionViewer(channel.serverId), senderDescription)," },
  // Stored rows: the one agent-only step, then a mapper that reads the mark.
  { path: "thread context (the parent and the recent replies)", file: "services/messageService.ts", marks: "const [markedParent, ...markedRecent] = await withAgentAccountMarks([parentMessage, ...recentMessages]);" },
  { path: "resolve (older route and agent API: one builder)", file: "routes/internal.ts", marks: "    ...(senderNoCurrentHandle && { sender_no_current_handle: true as const })," },
  { path: "held send, older route", file: "routes/internal.ts", marks: "withAgentMessageReactions(await withAgentAccountMarks(recentMessages))" },
  { path: "reaction add and remove answers, older route", file: "routes/internal.ts", marks: "withAgentMessageReactions(await withAgentAccountMarks([enriched]))", times: 2 },
  { path: "history, older route", file: "routes/internal.ts", marks: "withThreadReplyCounts(await withAgentMessageReactions(await withAgentAccountMarks(pageMsgs)))" },
  { path: "search, older route", file: "routes/internal.ts", marks: "const markedSearchResults = await withAgentAccountMarks(searchResponse.results);" },
  { path: "held send, agent API", file: "routes/internalAgentApi.ts", marks: "withAgentMessageReactions(await withAgentAccountMarks(await withAgentSourceTasks(recentMessages)))" },
  { path: "held send's thread start, agent API", file: "routes/internalAgentApi.ts", marks: "...(threadParentMessage.senderNoCurrentHandle && { senderType: threadParentMessage.senderType, senderNoCurrentHandle: true as const })," },
  { path: "history, agent API", file: "routes/internalAgentApi.ts", marks: "withThreadReplyCounts(await withAgentMessageReactions(await withAgentAccountMarks(await withAgentSourceTasks(pageMsgs))))" },
  { path: "reaction answers, agent API", file: "routes/internalAgentApi.ts", marks: "withAgentMessageReactions(await withAgentAccountMarks([projected]))" },
  { path: "search, agent API", file: "routes/internalAgentApi.ts", marks: "const markedSearchResults = await withAgentAccountMarks(searchResponse.results);" },
  { path: "task view, the task conversation's recent messages", file: "routes/internalAgentApi.ts", marks: "withAgentMessageReactions(await withAgentAccountMarks(page.messages))" },
  { path: "task view, the source message", file: "routes/internalAgentApi.ts", marks: "          ...(await agentApiMessageSenderName(source))," },
  // Names under other keys: each read asks the service for the marks, or takes the step itself.
  { path: "task board, agent API", file: "routes/internalAgentApi.ts", marks: "taskService.listTasks(ctx.storageChannelId, statusFilter, { agentAccountMarks: true })" },
  { path: "task view, the task's own row", file: "routes/internalAgentApi.ts", marks: "taskService.listTasks(ctx.storageChannelId, undefined, { agentAccountMarks: true })" },
  { path: "task board, older route", file: "routes/internal.ts", marks: "taskService.listTasks(ctx.storageChannelId, statusFilter, { agentAccountMarks: true })" },
  { path: "the agent's own tasks (--mine, the idle task reminder)", file: "services/taskService.ts", marks: "await enrichTaskRows(rows.map(row => row.task), db, { agentAccountMarks: true })" },
  { path: "task history, agent API", file: "routes/internalAgentApi.ts", marks: "taskService.listTaskHistory(task.id, { agentAccountMarks: true })" },
  { path: "a held task's hand-over (inbox rows)", file: "services/taskWaitingOnYou.ts", marks: "...(reader.type === \"agent\" ? agentNamedActorMarkField({ name, live: live.has(key) }) : {})" },
  { path: "attachment comments, agent API", file: "routes/internalAgentApi.ts", marks: ".map((comment) => ({ ...comment, ...agentSenderMarkField(comment, \"camel\") }));" },
  { path: "an Artifact's actors (comments, reads, notices)", file: "apps/artifacts/apiCommon.ts", marks: "const names = unique.length > 0 ? await liveActorNames(unique, executor) : new Map<string, string>();" },
  { path: "the idle task reminder's actors", file: "services/idleTaskReminderService.ts", marks: "if (isLiveUserRow(row)) handles.set(`user:${row.id}`, row.name);" },
];

test("every listed agent read path takes the marking step", () => {
  for (const each of READ_PATHS) {
    assert.equal(count(read(each.file), each.marks), each.times ?? 1, `${each.path} (${each.file}): expected ${JSON.stringify(each.marks)}`);
  }
});

test("no stored-row read for an agent skips the step: reactions are read for an agent only on rows the step marked", () => {
  const calls = linesWith(/withAgentMessageReactions\(/).filter((line) => !line.startsWith("services/agentMessageReactions.ts:"));
  assert.equal(calls.length, 8, calls.join("\n"));
  for (const line of calls) assert.ok(line.includes("withAgentMessageReactions(await withAgentAccountMarks("), line);
});

test("the row mappers read the sender's mark, and are called only where listed", () => {
  // Each mapper names the sender with its mark; a row the step never saw is marked there (agentSenderMarkField).
  const messageService = read("services/messageService.ts");
  const agentApi = read("routes/internalAgentApi.ts");
  const mapperBody = (text: string, start: string) => text.slice(text.indexOf(start), text.indexOf("\n}\n", text.indexOf(start)));
  assert.ok(mapperBody(messageService, "function toThreadContextMessage(").includes('...agentSenderMarkField(message, "snake")'));
  assert.ok(mapperBody(messageService, "export function projectAgentVisibleHttpMessageResponse(").includes('...agentSenderMarkField(message, "camel")'));
  assert.ok(mapperBody(agentApi, "function toAgentApiMessageEnvelope(").includes('...agentSenderMarkField(message, "camel")'));
  // The routes that build an agent's row in place (the older history route; search, both routes) name the sender the same way.
  const older = read("routes/internal.ts");
  assert.equal(count(older, '          ...agentSenderMarkField(message, "camel"),\n          ...agentDelegatedByLabelField(message),\n          senderType: message.messageType === "system" ? "system" : toAgentFacingActorType(message.senderType),'), 1);
  for (const routes of [older, agentApi]) {
    assert.equal(count(routes, '          ...agentSenderMarkField(result, "camel"),\n          ...agentDelegatedByOf(result),'), 1);
    assert.equal(count(routes, "agentSenderMarkField(result,"), 1);
  }
  // Where they are called (the definitions and comments left out).
  assert.deepEqual(linesWith(/\btoAgentApiMessageEnvelope\(/).filter((line) => !line.includes("function toAgentApiMessageEnvelope(")).map((line) => line.split(":")[0]), Array(4).fill("routes/internalAgentApi.ts"));
  assert.deepEqual(linesWith(/projectAgentVisibleHttpMessageResponse\(/).filter((line) => !line.includes("export function ")).map((line) => line.split(":")[0]).sort(), ["routes/internal.ts", "routes/internal.ts", "routes/internal.ts", "routes/internalAgentApi.ts"]);
  assert.deepEqual(linesWith(/toThreadContextMessage/).filter((line) => !line.includes("function toThreadContextMessage(")).map((line) => line.slice(line.indexOf(": ") + 2)), [
    "parent_message: toThreadContextMessage(markedParent!),",
    "recent_messages: markedRecent.map(toThreadContextMessage),",
  ]);
});

test("a `sender_name` is written only by the listed places: with its mark, or for a sender that is not an account", () => {
  assert.deepEqual(linesWith(/\bsender_name:/).filter((line) => !line.includes("export function agentSenderNameFields(")).sort(), [
    // Raft's own App items and system notices: no account's name.
    "services/agentInboxItems.ts: sender_name: REMINDER_APP.name,",
    "services/agentOrchestrator.ts: sender_name: \"system\",",
    "services/messageService.ts: sender_name: \"system\",",
    "services/messageService.ts: sender_name: \"system\",",
    "services/oauthService.ts: sender_name: input.clientKey,",
    "services/onboardingService.ts: sender_name: \"system\",",
    "services/onboardingService.ts: sender_name: \"system\",",
    "services/onboardingService.ts: sender_name: \"system\",",
    // Someone outside Raft: named `+<source>:<name>` with `external_sender`.
    "services/messageService.ts: ? { sender_name: sender.name, external_sender: sender.external_sender }",
    // The one way a delivery names its sender, and the thread context's row mapper: the mark is on the next line of each.
    "services/messageService.ts: return { sender_name: identity.uniqueName, ...(message.messageType !== \"system\" && identity.noCurrentHandle !== false && { sender_no_current_handle: true as const }) };",
    "services/messageService.ts: sender_name: message.senderHandle ?? message.senderName,",
    // Resolve: `sender_no_current_handle` follows it.
    "routes/internal.ts: sender_name: sender?.name ?? \"unknown\",",
  ].sort());
  const resolve = read("routes/internal.ts");
  assert.ok(resolve.includes("    sender_name: sender?.name ?? \"unknown\",\n    ...(senderNoCurrentHandle && { sender_no_current_handle: true as const }),"));
  const messageService = read("services/messageService.ts");
  assert.ok(messageService.includes("    sender_name: message.senderHandle ?? message.senderName,\n    // The name's mark, with the name: a row that did not go through withAgentAccountMarks is marked.\n    ...agentSenderMarkField(message, \"snake\"),"));
  // Six deliveries name their sender, all through the one function.
  assert.equal(count(messageService, "...agentSenderNameFields("), 6);
});

test("`delegated_by` is written only with its mark", () => {
  assert.deepEqual(linesWith(/\bdelegated_by:/).filter((line) => !/^services\/agentAccountMarks\.ts:/.test(line)).sort(), [
    "services/messageService.ts: return agent ? { ...postedBy, delegated_by: { name: agent.name, ...(!isLiveAgentRow(agent) && { no_current_handle: true as const }) } } : postedBy;",
  ]);
});

const AGENT_ROUTE_FILES = ["routes/internal.ts", "routes/internalAgentApi.ts"] as const;
/** The lines of one file that hold `needle`, trimmed, comments left out. */
function fileLinesWith(file: string, needle: RegExp): string[] {
  return read(file).split("\n").filter((line) => needle.test(line) && !/^\s*(\/\/|\*|\/\*)/.test(line)).map((line) => line.trim());
}

test("in the agent route files a camel `senderName` is written only by the listed places", () => {
  assert.deepEqual(fileLinesWith("routes/internal.ts", /\bsenderName:/), [
    // The agent's own send, answered to itself: its own live name.
    "senderName: agent.displayName || agent.name || \"Agent\",",
  ]);
  assert.deepEqual(fileLinesWith("routes/internalAgentApi.ts", /\bsenderName:/), [
    // toAgentApiMessageEnvelope: the mapper spreads agentSenderMarkField (checked above).
    "senderName: senderHandle ?? message.senderName ?? undefined,",
    // The held send's thread start: its mark is on the line after the next (READ_PATHS).
    "senderName: threadParentMessage.senderName,",
    // The agent's own send, answered to itself (twice): its own live name.
    "senderName: agent.displayName || agent.name || \"Agent\",",
    "senderName: agent.displayName || agent.name || \"Agent\",",
    // The task view's source message: named only when found live, else no name and the mark.
    "export async function agentApiMessageSenderName(message: { senderType: string; senderId: string; messageType?: string | null }): Promise<{ senderName: string | null; senderNoCurrentHandle?: true }> {",
    "if (message.messageType === \"system\") return { senderName: \"system\" };",
    "return isLiveAgentRow(agent) ? { senderName: agent!.name } : { senderName: null, senderNoCurrentHandle: true };",
    "return { senderName: user?.name ?? null, ...(!isLiveUserRow(user) && { senderNoCurrentHandle: true as const }) };",
    "return { senderName: null };",
  ]);
});

test("in the agent route files every task list and task history read asks for the marks", () => {
  for (const file of AGENT_ROUTE_FILES) {
    for (const line of fileLinesWith(file, /taskService\.(listTasks|listTaskHistory)\(/)) assert.ok(line.includes("agentAccountMarks: true"), `${file}: ${line}`);
  }
});

test("in the agent route files every read of stored message rows is a listed one", () => {
  // How often each read stands in each file, and where its rows go. A new read
  // changes a number: send its rows through withAgentAccountMarks before an
  // agent reads a name from them, then count it here.
  const READS: Array<{ call: string; older: number; agentApi: number; rows: string }> = [
    // older: resolve (2; into buildAgentResolvedMessagePayload, which marks) and the held send (marked rows sent as they are).
    // agent API: the held send (marked), and one read of a forwarded item's content only (no sender is sent).
    { call: "messageService.listMessagesByIds(", older: 3, agentApi: 2, rows: "resolve builder / held send / forwarded content" },
    // older: history. agent API: history, the task view (all marked); and four reads that
    // only count or advance the read position (no row is sent).
    { call: "messageService.listMessages(", older: 1, agentApi: 6, rows: "history pages / read-position scans" },
    // The row a reaction answer is built from (marked).
    { call: "messageService.getMessageContext(", older: 2, agentApi: 1, rows: "reaction answers" },
    // History around a message: joins the page that is marked.
    { call: "messageService.getMessageContextBySeq(", older: 1, agentApi: 1, rows: "history pages" },
    // Search: its results are marked (READ_PATHS).
    { call: "searchService.searchMessagesForAgent(", older: 1, agentApi: 1, rows: "search" },
  ];
  const [older, agentApi] = AGENT_ROUTE_FILES.map(read) as [string, string];
  for (const each of READS) {
    assert.deepEqual([count(older, each.call), count(agentApi, each.call)], [each.older, each.agentApi], `${each.call} (${each.rows})`);
  }
  // The rows the step marked, counted: each read above that sends rows ends in one of these.
  // The agent API's sixth marks an attachment's comments (attachmentCommentService rows, not one of the reads above).
  assert.deepEqual([count(older, "await withAgentAccountMarks("), count(agentApi, "await withAgentAccountMarks(")], [5, 6]);
  // enrichWithSenderNames rows reach an agent route only through those reads: neither file calls it.
  for (const routes of [older, agentApi]) assert.equal(count(routes, "enrichWithSenderNames("), 0);
});
