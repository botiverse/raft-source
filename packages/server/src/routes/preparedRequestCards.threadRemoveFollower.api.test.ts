// The personal assistant's management cards (#proj-assistant:#39): `thread:remove_follower` on the production list, over
// the real DELETE /api/channels/threads/:threadChannelId/followers/agents/:agentId.
//
// Pins: removing an agent from a thread's followers prepares with the channel, the thread and the agent, is confirmed
// and runs the real route as the owner (the agent no longer follows it); an agent that doesn't follow it is refused at
// prepare, and one that stopped following before the confirm is refused then and stays unfollowed; a thread in a
// channel the agent can't see is the same refusal as a missing one; extra args are refused; a member who is neither
// the thread's author nor a channel manager gets the route's refusal and the agent still follows.
import assert from "node:assert/strict";
import { and, eq } from "drizzle-orm";
import { createApiTest } from "../test/integration/apiTest";
import { getDb } from "../db/index";
import { threadFollows } from "../db/schema";
import * as channelService from "../services/channelService";
import { createMessage } from "../services/messageService";
import { createTasks } from "../services/taskService";
import { ensureTaskConversation, insertTaskConversationFollow } from "../services/taskConversationService";
import { setDelegableCardRegistryForTest } from "../services/delegableCardRegistry";
import { DELEGABLE_CARD_ROUTES, type DelegableCardRoute, type DelegableRouteKey } from "../services/delegableCardRoutes";
import { DELEGABLE_SUMMARY_TEMPLATES } from "../services/delegableSummaryTemplates";
import { cardRow } from "../test/actionCardFormFixture";
import { decide, prepare, replies, reset, stored, waitFor, world } from "../test/preparedRequestFixture";

const test = createApiTest();

type Body = Record<string, any>;
const ROUTE = "DELETE /api/channels/threads/:threadChannelId/followers/agents/:agentId";

async function setup(app: Parameters<typeof world>[0]) {
  const w = await world(app);
  setDelegableCardRegistryForTest({ routes: DELEGABLE_CARD_ROUTES as Record<DelegableRouteKey, DelegableCardRoute>, templates: DELEGABLE_SUMMARY_TEMPLATES });
  return w;
}

/** A thread under `channelId` started by `authorId`, followed by `agentId`: its id and its `#channel:<short id>` ref. */
async function followedThread(channelId: string, channelName: string, authorId: string, agentId: string) {
  const parent = await createMessage(channelId, "user", authorId, "a thread to follow");
  const thread = await channelService.getOrCreateThread(parent.id, authorId, "user");
  await channelService.recordThreadFollow("agent", agentId, thread.id, parent.id, "manual");
  return { id: thread.id, parentId: parent.id, ref: `#${channelName}:${parent.id.slice(0, 8)}` };
}

async function following(threadChannelId: string, agentId: string): Promise<boolean> {
  const [row] = await getDb().select({ unfollowedAt: threadFollows.unfollowedAt }).from(threadFollows).where(and(
    eq(threadFollows.threadChannelId, threadChannelId), eq(threadFollows.followerType, "agent"), eq(threadFollows.followerId, agentId),
  ));
  return Boolean(row) && row!.unfollowedAt === null;
}

test("thread:remove_follower: prepared for the owner, confirmed, the real route removes the follower as the owner", async ({ app }) => {
  const w = await setup(app);
  try {
    const thread = await followedThread(w.target.id, w.target.name, w.owner.id, w.worker.id);
    const res = await prepare(app.baseUrl, w, { to: `@${w.owner.name}`, operation: "thread:remove_follower", args: { thread: thread.ref, agent: `@${w.worker.name}` } });
    assert.equal(res.status, 201, res.text);
    const action = (await stored(res.body.messageId)).action;
    assert.deepEqual([action.route, action.params, action.body, action.permission, action.template], [
      ROUTE, { threadChannelId: thread.id, agentId: w.worker.id }, {}, "removeChannelMembers", "thread.follower.remove",
    ]);
    assert.deepEqual(action.summaryModel, {
      channel: { kind: "channel", id: w.target.id }, thread: { kind: "text", text: thread.parentId.slice(0, 8) }, member: { kind: "agent", id: w.worker.id },
    });
    const confirmed = await decide(app.baseUrl, w, "owner", res.body.messageId, "confirm");
    assert.equal(confirmed.status, 200, confirmed.text);
    assert.equal(await following(thread.id, w.worker.id), false);
    assert.equal(await channelService.getManagedThreadAgentFollowers(thread.id).then((rows) => rows.some((row) => row.id === w.worker.id)), false);
    assert.equal((await cardRow(res.body.messageId)).executedByUserId, w.owner.id);
    const told = await waitFor(() => replies(w, res.body.messageId), (lines) => lines.length > 0);
    assert.match(told[0]!, /\): done\./);
  } finally {
    reset();
  }
});

test("thread:remove_follower: a task conversation by its task ref, shown as #n", async ({ app }) => {
  const w = await setup(app);
  try {
    const { tasks: [task] } = await createTasks(w.target.id, "user", w.owner.id, [{ title: "ship the fix" }], { initiatingServerId: w.server.id });
    const conversation = (await ensureTaskConversation(task!.id, { initiatingServerId: w.server.id }))?.conversation;
    assert.ok(conversation);
    await insertTaskConversationFollow(getDb(), {
      conversationChannelId: conversation.canonicalChannelId, taskId: task!.id, follower: { type: "agent", id: w.worker.id }, reason: "manual", reactivateUnfollowed: true,
    });
    const res = await prepare(app.baseUrl, w, { to: `@${w.owner.name}`, operation: "thread:remove_follower", args: { thread: `#${w.target.name}:#${task!.taskNumber}`, agent: `@${w.worker.name}` } });
    assert.equal(res.status, 201, res.text);
    const action = (await stored(res.body.messageId)).action;
    assert.deepEqual(action.params, { threadChannelId: conversation.canonicalChannelId, agentId: w.worker.id });
    assert.deepEqual(action.summaryModel.thread, { kind: "text", text: `#${task!.taskNumber}` });
    assert.equal((await decide(app.baseUrl, w, "owner", res.body.messageId, "confirm")).status, 200);
    assert.equal(await following(conversation.canonicalChannelId, w.worker.id), false);
  } finally {
    reset();
  }
});

test("thread:remove_follower: an agent that doesn't follow is refused at prepare, and one that stopped before the confirm is refused then", async ({ app }) => {
  const w = await setup(app);
  try {
    const thread = await followedThread(w.target.id, w.target.name, w.owner.id, w.worker.id);
    const notFollowing = await prepare(app.baseUrl, w, { to: `@${w.owner.name}`, operation: "thread:remove_follower", args: { thread: thread.ref, agent: `@${w.agent.name}` } });
    assert.deepEqual([notFollowing.status, notFollowing.body.code], [409, "not_thread_follower"], notFollowing.text);

    const card = await prepare(app.baseUrl, w, { to: `@${w.owner.name}`, operation: "thread:remove_follower", args: { thread: thread.ref, agent: `@${w.worker.name}` } });
    assert.equal(card.status, 201, card.text);
    await channelService.unfollowThreadForFollower("agent", w.worker.id, thread.id);
    const atConfirm = await decide(app.baseUrl, w, "owner", card.body.messageId, "confirm");
    assert.equal(atConfirm.status, 409, atConfirm.text);
    assert.equal((atConfirm.body as Body).errorCode, "not_thread_follower");
    assert.equal((await cardRow(card.body.messageId)).executedByUserId ?? null, null);
  } finally {
    reset();
  }
});

test("thread:remove_follower: a thread the agent can't see reads as a missing one; extra args are refused; a member who can't manage followers gets the route's refusal", async ({ app }) => {
  const w = await setup(app);
  try {
    const hiddenThread = await followedThread(w.hidden.id, w.hidden.name, w.bob.id, w.worker.id);
    const hidden = await prepare(app.baseUrl, w, { to: `@${w.owner.name}`, operation: "thread:remove_follower", args: { thread: hiddenThread.ref, agent: `@${w.worker.name}` } });
    const missing = await prepare(app.baseUrl, w, { to: `@${w.owner.name}`, operation: "thread:remove_follower", args: { thread: `#${w.target.name}:0badc0de`, agent: `@${w.worker.name}` } });
    assert.equal(missing.status, 404, missing.text);
    assert.deepEqual([hidden.status, hidden.body.code, hidden.body.error], [missing.status, missing.body.code, missing.body.error]);

    const thread = await followedThread(w.target.id, w.target.name, w.owner.id, w.worker.id);
    const extra = await prepare(app.baseUrl, w, { to: `@${w.owner.name}`, operation: "thread:remove_follower", args: { thread: thread.ref, agent: `@${w.worker.name}`, undoToken: "x" } });
    assert.deepEqual([extra.status, extra.body.code], [400, "invalid_args"], extra.text);

    const res = await prepare(app.baseUrl, w, { to: `@${w.alice.name}`, operation: "thread:remove_follower", args: { thread: thread.ref, agent: `@${w.worker.name}` } });
    assert.equal(res.status, 201, res.text);
    const refused = await decide(app.baseUrl, w, "alice", res.body.messageId, "confirm");
    assert.equal(refused.status, 409, refused.text);
    assert.deepEqual([(refused.body as Body).errorCode, (refused.body as Body).routeStatus, (refused.body as Body).routeCode], ["request_refused", 403, "thread_follower_manage_forbidden"]);
    assert.equal(await following(thread.id, w.worker.id), true);
  } finally {
    reset();
  }
});
