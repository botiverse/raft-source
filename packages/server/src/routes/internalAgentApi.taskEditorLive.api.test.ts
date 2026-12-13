// An edited task's editor, and a task's assignee, in the agent API
// (#wg-ax:#112): the Server marks each when it is not a live account. An
// editor who is not a live account (a deleted agent, a retired person, a
// person with no name) on the task's current text, in both shapes an agent
// reads it: `taskCurrentProjection.amendedByNoCurrentHandle` (history) and
// `task_current_projection.amended_by_no_current_handle` (delivery). The
// name stays as it was; a live editor and a system edit carry no mark.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { agentApiMessageEnvelopeSchema, type AgentApiMessageEnvelope } from "@botiverse/raft-shared";

import { createApiTest } from "../test/integration/apiTest";
import type { createSeed } from "../test/integration/seed";
import { seedPreV2Tasks } from "../test/integration/preV2Task";
import { getDb } from "../db/index";
import { agents, servers, taskEvents, tasks, users } from "../db/schema";
import { mintAgentCredential } from "../services/agentCredentialService";
import { createAgent, deleteAgent } from "../services/agentService";
import { addAgent } from "../services/channelService";
import { registerMachine } from "../services/machineService";
import { placeAgentOnMachine } from "../test/agentMachineFixture";
import { withAgentAccountMarks } from "../services/agentAccountMarks";
import { refreshQueuedAgentTaskProjections, toAgentTaskCurrentProjection, withProjectedTaskFacts } from "../services/messageTaskProjection";
import * as taskService from "../services/taskService";

const test = createApiTest();

type Editor = { type: "user" | "agent"; id: string };

/**
 * One task in a new channel, edited by the editor `build` makes, then `change`
 * (the editor's account stops being live), and what an agent then reads of
 * its current text: from history (camel case) and as a delivery carries it
 * (snake case).
 */
async function editedTaskAsAnAgentReads(
  { app, seed }: { app: { baseUrl: string }; seed: ReturnType<typeof createSeed> },
  build: (made: { suffix: string; serverId: string; channelId: string; owner: typeof users.$inferSelect }) => Promise<{ editor: Editor; change: () => Promise<void> }>,
  members: Array<typeof users.$inferSelect> = [],
) {
  const suffix = randomUUID().slice(0, 8);
  const owner = await seed.human({ name: `tygg-${suffix}` });
  const server = await seed.server({ owner, members });
  const channel = await seed.channel({ server, members: [owner, ...members], name: `proj-${suffix}` });
  const reader = await createAgent(server.id, `Reader${suffix}`, { runtime: "claude", model: "sonnet" });
  await addAgent(channel.id, reader.id);
  const { apiKey } = await mintAgentCredential({ agentId: reader.id, scopes: ["read"], name: `te-${suffix}`, issuedVia: "computer", createdByUserId: null });
  const { tasks: [task], hostMessages: [host] } = await seedPreV2Tasks(channel.id, "user", owner.id, [{ title: "Ship the plan" }]);
  const { editor, change } = await build({ suffix, serverId: server.id, channelId: channel.id, owner });
  const amended = await taskService.amendTask(task!.id, { title: "Ship the plan today" }, editor.type, editor.id);
  assert.notEqual(typeof amended, "string", String(amended));
  await change();

  const history = await fetch(`${app.baseUrl}/internal/agent-api/history?channel=${encodeURIComponent(`#${channel.name}`)}&limit=50&consume=false`, {
    headers: { Authorization: `Bearer ${apiKey}` },
  });
  assert.equal(history.status, 200, await history.clone().text());
  const body = await history.json() as { messages: AgentApiMessageEnvelope[] };
  const envelope = body.messages.find((each) => each.id === host!.id)!;
  assert.equal(agentApiMessageEnvelopeSchema.safeParse(envelope).success, true);
  const read = envelope.taskCurrentProjection as { amendedByType?: string | null; amendedByName?: string | null; amendedByNoCurrentHandle?: boolean };
  const [projected] = await withProjectedTaskFacts([host!]);
  const delivered = toAgentTaskCurrentProjection(projected!.taskCurrentProjection!)!;
  // Both shapes say the same of the editor.
  assert.deepEqual(
    { type: delivered.amended_by_type, name: delivered.amended_by_name, mark: delivered.amended_by_no_current_handle },
    { type: read.amendedByType, name: read.amendedByName, mark: read.amendedByNoCurrentHandle },
  );
  return {
    suffix,
    owner,
    serverId: server.id,
    taskId: task!.id,
    editor: { type: read.amendedByType, name: read.amendedByName, ...("amendedByNoCurrentHandle" in read && { mark: read.amendedByNoCurrentHandle }) },
    keys: { read: "amendedByNoCurrentHandle" in read, delivered: "amended_by_no_current_handle" in delivered },
  };
}

test("a live editor, person or agent, carries no mark: the field is absent", async ({ app, seed }) => {
  const person = await editedTaskAsAnAgentReads({ app, seed }, async ({ owner }) => ({ editor: { type: "user", id: owner.id }, change: async () => {} }));
  assert.deepEqual(person.editor, { type: "user", name: person.owner.name });
  assert.deepEqual(person.keys, { read: false, delivered: false });

  let agentName = "";
  const agent = await editedTaskAsAnAgentReads({ app, seed }, async ({ suffix, serverId, channelId }) => {
    const live = await createAgent(serverId, `Live${suffix}`, { runtime: "claude", model: "sonnet" });
    await addAgent(channelId, live.id);
    agentName = live.name;
    return { editor: { type: "agent", id: live.id }, change: async () => {} };
  });
  assert.deepEqual(agent.editor, { type: "agent", name: agentName });
  assert.deepEqual(agent.keys, { read: false, delivered: false });
});

test("a deleted agent's edit is marked: its stored handle is one another agent may hold now", async ({ app, seed }) => {
  let handle = "";
  const read = await editedTaskAsAnAgentReads({ app, seed }, async ({ suffix, serverId, channelId }) => {
    const gone = await createAgent(serverId, `Gone${suffix}`, { runtime: "claude", model: "sonnet" });
    await addAgent(channelId, gone.id);
    handle = gone.name;
    return {
      editor: { type: "agent", id: gone.id },
      change: async () => {
        await deleteAgent(gone.id);
        // The handle is free again: another agent takes it.
        const next = await createAgent(serverId, handle, { runtime: "claude", model: "sonnet" });
        assert.equal(next.name, handle);
      },
    };
  });
  assert.deepEqual(read.editor, { type: "agent", name: handle, mark: true });
});

/** An agent of another server, and what closing that server (`closed`), the closed-server purge (`purged`: the row kept, not deleted, renamed) or reopening it leaves. */
async function agentOfAnotherServer(seed: ReturnType<typeof createSeed>, suffix: string) {
  const other = await seed.server({ owner: await seed.human() });
  const agent = await createAgent(other.id, `Elsewhere${suffix}`, { runtime: "claude", model: "sonnet" });
  const placeholder = `deleted-agent-${agent.id.replaceAll("-", "")}`;
  return {
    agent,
    placeholder,
    leave: async (state: "purged" | "closed" | "reopened") => {
      await getDb().update(servers).set({ deletedAt: new Date() }).where(eq(servers.id, other.id));
      if (state === "purged") await getDb().update(agents).set({ name: placeholder, displayName: null }).where(eq(agents.id, agent.id));
      if (state === "reopened") await getDb().update(servers).set({ deletedAt: null }).where(eq(servers.id, other.id));
    },
  };
}

test("an edit by an agent of a closed server is marked, purged (the placeholder name) or not; a reopened server's agent carries no mark", async ({ app, seed }) => {
  for (const state of ["purged", "closed", "reopened"] as const) {
    let made!: Awaited<ReturnType<typeof agentOfAnotherServer>>;
    const read = await editedTaskAsAnAgentReads({ app, seed }, async ({ suffix, owner, channelId }) => {
      made = await agentOfAnotherServer(seed, suffix);
      return {
        // Only a member of the conversation may edit: the owner does, then the event names the agent (an edit made while it could).
        editor: { type: "user", id: owner.id },
        change: async () => {
          const taskIds = (await getDb().select({ id: tasks.id }).from(tasks).where(eq(tasks.channelId, channelId))).map((row) => row.id);
          await getDb().update(taskEvents).set({ actorType: "agent", actorId: made.agent.id }).where(inArray(taskEvents.taskId, taskIds));
          await made.leave(state);
        },
      };
    });
    if (state === "reopened") assert.deepEqual(read.editor, { type: "agent", name: made.agent.name }, state);
    else assert.deepEqual(read.editor, { type: "agent", name: state === "purged" ? made.placeholder : made.agent.name, mark: true }, state);
  }
});

test("a deleted person's edit (a retired account, named by its tombstone) is marked", async ({ app, seed }) => {
  const person = await seed.human();
  const tombstone = `deleted_${person.id.replaceAll("-", "")}`;
  const read = await editedTaskAsAnAgentReads({ app, seed }, async () => ({
    editor: { type: "user", id: person.id },
    change: async () => {
      await getDb().update(users).set({ name: tombstone, retiredAt: new Date(), retiredReason: "account_deleted" }).where(eq(users.id, person.id));
    },
  }), [person]);
  assert.deepEqual(read.editor, { type: "user", name: tombstone, mark: true });
});

test("a retired person who keeps a name, and a person with no name, are marked", async ({ app, seed }) => {
  const tag = randomUUID().slice(0, 8);
  const retired = await seed.human({ name: `gone-${tag}` });
  const kept = await editedTaskAsAnAgentReads({ app, seed }, async () => ({
    editor: { type: "user", id: retired.id },
    change: async () => {
      await getDb().update(users).set({ retiredAt: new Date(), retiredReason: "staging_self_account" }).where(eq(users.id, retired.id));
    },
  }), [retired]);
  assert.deepEqual(kept.editor, { type: "user", name: `gone-${tag}`, mark: true });

  const nameless = await seed.human();
  const none = await editedTaskAsAnAgentReads({ app, seed }, async () => ({
    editor: { type: "user", id: nameless.id },
    change: async () => {
      await getDb().update(users).set({ name: "" }).where(eq(users.id, nameless.id));
    },
  }), [nameless]);
  assert.deepEqual(none.editor, { type: "user", name: "", mark: true });
});

test("a system edit carries no mark and no name", async ({ app, seed }) => {
  const read = await editedTaskAsAnAgentReads({ app, seed }, async ({ owner }) => ({ editor: { type: "user", id: owner.id }, change: async () => {} }));
  await getDb().update(taskEvents).set({ actorType: "system", actorId: null }).where(eq(taskEvents.taskId, read.taskId));
  const [row] = await taskService.listTasks((await taskService.getTask(read.taskId))!.channelId, undefined, { taskIds: [read.taskId] });
  const projection = row!.taskCurrentProjection!;
  assert.equal(projection.amendedByType, "system");
  assert.equal(projection.amendedByName, null);
  assert.equal("amendedByNoCurrentHandle" in projection, false);
  assert.equal("amended_by_no_current_handle" in toAgentTaskCurrentProjection(projection)!, false);
});

// ── The task's assignee: the same mark, on both shapes a task frame is built from. ──

type AssigneeRead = {
  /** The message's own task fields (a task from before task v2), as history sends them. */
  single: { id: unknown; name: unknown; mark: unknown };
  /** The `source_tasks` entry of the same task. */
  source: { id: unknown; name: unknown; mark: unknown };
};

/** One task in a new channel, claimed by the assignee `build` makes, then `change`, and what an agent's history then says of its assignee. */
async function assignedTaskAsAnAgentReads(
  { app, seed }: { app: { baseUrl: string }; seed: ReturnType<typeof createSeed> },
  build: (made: { suffix: string; serverId: string; channelId: string; owner: typeof users.$inferSelect }) => Promise<{ assignee: Editor; change: (taskId: string) => Promise<void> }>,
  members: Array<typeof users.$inferSelect> = [],
): Promise<AssigneeRead & { owner: typeof users.$inferSelect }> {
  const suffix = randomUUID().slice(0, 8);
  const owner = await seed.human({ name: `tygg-${suffix}` });
  const server = await seed.server({ owner, members });
  const channel = await seed.channel({ server, members: [owner, ...members], name: `proj-${suffix}` });
  const reader = await createAgent(server.id, `Reader${suffix}`, { runtime: "claude", model: "sonnet" });
  await addAgent(channel.id, reader.id);
  const { apiKey } = await mintAgentCredential({ agentId: reader.id, scopes: ["read"], name: `ta-${suffix}`, issuedVia: "computer", createdByUserId: null });
  const { tasks: [task], hostMessages: [host] } = await seedPreV2Tasks(channel.id, "user", owner.id, [{ title: "Ship the plan" }]);
  const { assignee, change } = await build({ suffix, serverId: server.id, channelId: channel.id, owner });
  const claim = await taskService.claimTask(task!.id, assignee.type, assignee.id);
  assert.notEqual(typeof claim, "string", String(claim));
  await change(task!.id);

  const history = await fetch(`${app.baseUrl}/internal/agent-api/history?channel=${encodeURIComponent(`#${channel.name}`)}&limit=50&consume=false`, {
    headers: { Authorization: `Bearer ${apiKey}` },
  });
  assert.equal(history.status, 200, await history.clone().text());
  const body = await history.json() as { messages: AgentApiMessageEnvelope[] };
  const envelope = body.messages.find((each) => each.id === host!.id)!;
  assert.equal(agentApiMessageEnvelopeSchema.safeParse(envelope).success, true);
  const entry = envelope.source_tasks![0]!;
  return {
    owner,
    single: { id: envelope.taskAssigneeId ?? null, name: envelope.taskAssigneeName ?? null, mark: envelope.taskAssigneeNoCurrentHandle },
    source: { id: entry.assignee_id ?? null, name: entry.assignee_name ?? null, mark: entry.assignee_no_current_handle },
  };
}

test("a live assignee carries no mark in either shape", async ({ app, seed }) => {
  const read = await assignedTaskAsAnAgentReads({ app, seed }, async ({ owner }) => ({ assignee: { type: "user", id: owner.id }, change: async () => {} }));
  assert.deepEqual(read.single, { id: read.owner.id, name: read.owner.name, mark: undefined });
  assert.deepEqual(read.source, { id: read.owner.id, name: read.owner.name, mark: undefined });
});

test("a deleted person who is still a task's assignee (named by the tombstone) is marked in both shapes", async ({ app, seed }) => {
  const person = await seed.human();
  const tombstone = `deleted_${person.id.replaceAll("-", "")}`;
  const read = await assignedTaskAsAnAgentReads({ app, seed }, async () => ({
    assignee: { type: "user", id: person.id },
    change: async () => {
      await getDb().update(users).set({ name: tombstone, retiredAt: new Date(), retiredReason: "account_deleted" }).where(eq(users.id, person.id));
    },
  }), [person]);
  assert.deepEqual(read.single, { id: person.id, name: tombstone, mark: true });
  assert.deepEqual(read.source, { id: person.id, name: tombstone, mark: true });
});

test("a retired assignee who keeps a name, and one with no name, are marked in both shapes", async ({ app, seed }) => {
  const tag = randomUUID().slice(0, 8);
  const retired = await seed.human({ name: `gone-${tag}` });
  const kept = await assignedTaskAsAnAgentReads({ app, seed }, async () => ({
    assignee: { type: "user", id: retired.id },
    change: async () => {
      await getDb().update(users).set({ retiredAt: new Date(), retiredReason: "staging_self_account" }).where(eq(users.id, retired.id));
    },
  }), [retired]);
  assert.deepEqual(kept.single, { id: retired.id, name: `gone-${tag}`, mark: true });
  assert.deepEqual(kept.source, { id: retired.id, name: `gone-${tag}`, mark: true });

  const nameless = await seed.human();
  const none = await assignedTaskAsAnAgentReads({ app, seed }, async () => ({
    assignee: { type: "user", id: nameless.id },
    change: async () => {
      await getDb().update(users).set({ name: "" }).where(eq(users.id, nameless.id));
    },
  }), [nameless]);
  // The message's own field names a nameless person by a stand-in, which a live account could hold as its handle.
  assert.deepEqual(none.single, { id: nameless.id, name: "User", mark: true });
  assert.deepEqual(none.source, { id: nameless.id, name: "", mark: true });
});

test("a deleted agent's claim is released; one that was not (a stale claim) is marked, its handle being free for another agent", async ({ app, seed }) => {
  let handle = "";
  let agentId = "";
  const released = await assignedTaskAsAnAgentReads({ app, seed }, async ({ suffix, serverId, channelId }) => {
    const gone = await createAgent(serverId, `Gone${suffix}`, { runtime: "claude", model: "sonnet" });
    await addAgent(channelId, gone.id);
    return { assignee: { type: "agent", id: gone.id }, change: async () => { await deleteAgent(gone.id); } };
  });
  assert.deepEqual(released.single, { id: null, name: null, mark: undefined });
  assert.deepEqual(released.source, { id: null, name: null, mark: undefined });

  const stale = await assignedTaskAsAnAgentReads({ app, seed }, async ({ suffix, serverId, channelId }) => {
    const gone = await createAgent(serverId, `Gone${suffix}`, { runtime: "claude", model: "sonnet" });
    await addAgent(channelId, gone.id);
    handle = gone.name;
    agentId = gone.id;
    return {
      assignee: { type: "agent", id: gone.id },
      change: async (taskId) => {
        await deleteAgent(gone.id);
        // A claim the deletion did not release (a row from before the release existed).
        await getDb().update(tasks).set({ claimedByType: "agent", claimedById: gone.id }).where(eq(tasks.id, taskId));
        const next = await createAgent(serverId, handle, { runtime: "claude", model: "sonnet" });
        assert.equal(next.name, handle);
      },
    };
  });
  assert.deepEqual(stale.single, { id: agentId, name: handle, mark: true });
  assert.deepEqual(stale.source, { id: agentId, name: handle, mark: true });
});

test("a task still assigned to an agent of a closed server is marked in both shapes, purged (the placeholder name) or not; a reopened server's agent carries no mark", async ({ app, seed }) => {
  for (const state of ["purged", "closed", "reopened"] as const) {
    let made!: Awaited<ReturnType<typeof agentOfAnotherServer>>;
    const read = await assignedTaskAsAnAgentReads({ app, seed }, async ({ suffix, owner }) => {
      made = await agentOfAnotherServer(seed, suffix);
      return {
        // Claimed by a person of this server, then the row names the agent: a claim nothing released.
        assignee: { type: "user", id: owner.id },
        change: async (taskId) => {
          await getDb().update(tasks).set({ claimedByType: "agent", claimedById: made.agent.id }).where(eq(tasks.id, taskId));
          await made.leave(state);
        },
      };
    });
    const name = state === "purged" ? made.placeholder : made.agent.name;
    const expected = { id: made.agent.id, name, mark: state === "reopened" ? undefined : true };
    assert.deepEqual(read.single, expected, state);
    assert.deepEqual(read.source, expected, state);
  }
});

test("the assignee's mark on the other read paths: resolve (both routes) and the older history route", async ({ app, seed }) => {
  const suffix = randomUUID().slice(0, 8);
  const owner = await seed.human({ name: `tygg-${suffix}` });
  const retired = await seed.human({ name: `gone-${suffix}` });
  const server = await seed.server({ owner, members: [retired] });
  const channel = await seed.channel({ server, members: [owner, retired], name: `paths-${suffix}` });
  const reader = await createAgent(server.id, `Reader${suffix}`, { runtime: "claude", model: "sonnet" });
  await addAgent(channel.id, reader.id);
  const { machine, apiKey: machineKey } = await registerMachine(server.id, owner.id, `paths-machine-${suffix}`);
  await placeAgentOnMachine(reader.id, machine.id);
  const { apiKey } = await mintAgentCredential({ agentId: reader.id, scopes: ["read"], name: `tp-${suffix}`, issuedVia: "computer", createdByUserId: null });
  const { tasks: [liveTask, goneTask], hostMessages: [liveHost, goneHost] } = await seedPreV2Tasks(channel.id, "user", owner.id, [{ title: "Held by a live person" }, { title: "Held by a person retired since" }]);
  assert.notEqual(typeof await taskService.claimTask(liveTask!.id, "user", owner.id), "string");
  assert.notEqual(typeof await taskService.claimTask(goneTask!.id, "user", retired.id), "string");
  await getDb().update(users).set({ retiredAt: new Date(), retiredReason: "staging_self_account" }).where(eq(users.id, retired.id));

  const machineHeaders = { Authorization: `Bearer ${machineKey}`, "Content-Type": "application/json" };
  const expected = { live: { name: owner.name, mark: undefined }, gone: { name: retired.name, mark: true } };
  const snake = (row: Record<string, unknown> | undefined) => ({ name: row?.task_assignee_name, mark: row?.task_assignee_no_current_handle });

  // Resolve, the agent API and the older route: one builder.
  for (const url of [(id: string) => `${app.baseUrl}/internal/agent-api/messages/${id}/resolve`, (id: string) => `${app.baseUrl}/internal/agent/${reader.id}/messages/${id}/resolve`]) {
    const headers = url("x").includes("/agent-api/") ? { Authorization: `Bearer ${apiKey}` } : machineHeaders;
    const read: Record<string, unknown> = {};
    for (const [key, host] of [["live", liveHost], ["gone", goneHost]] as const) {
      const response = await fetch(url(host!.id), { headers });
      assert.equal(response.status, 200, await response.clone().text());
      read[key] = snake((await response.json() as { message: Record<string, unknown> }).message);
    }
    assert.deepEqual(read, expected, url("x"));
  }

  // The older history route: camelCase rows.
  const history = await fetch(`${app.baseUrl}/internal/agent/${reader.id}/history?channel=${encodeURIComponent(`#${channel.name}`)}&consume=false`, { headers: machineHeaders });
  assert.equal(history.status, 200, await history.clone().text());
  const rows = (await history.json() as { messages: Array<Record<string, unknown>> }).messages;
  const camel = (id: string) => { const row = rows.find((each) => each.id === id); return { name: row?.taskAssigneeName, mark: row?.taskAssigneeNoCurrentHandle }; };
  assert.deepEqual({ live: camel(liveHost!.id), gone: camel(goneHost!.id) }, expected);
});

test("a queued delivery keeps the assignee's mark with the name it keeps, and drops both when the assignee changed", async ({ seed }) => {
  const owner = await seed.human();
  const server = await seed.server({ owner });
  const channel = await seed.channel({ server, members: [owner] });
  const { tasks: [task], hostMessages: [host] } = await seedPreV2Tasks(channel.id, "user", owner.id, [{ title: "Ship the plan" }]);
  const claim = await taskService.claimTask(task!.id, "user", owner.id);
  assert.notEqual(typeof claim, "string", String(claim));
  const queued = { message_id: host!.id, sender_type: "human" as const, task_status: "todo" as const, task_number: task!.taskNumber, task_assignee_type: "human" as const, task_assignee_id: owner.id, task_assignee_name: owner.name, task_assignee_no_current_handle: true };
  const [same] = await refreshQueuedAgentTaskProjections([queued as never]);
  assert.equal(same!.task_assignee_name, owner.name);
  assert.equal(same!.task_assignee_no_current_handle, true);
  const [changed] = await refreshQueuedAgentTaskProjections([{ ...queued, task_assignee_id: randomUUID() } as never]);
  assert.equal(changed!.task_assignee_name, null);
  assert.equal("task_assignee_no_current_handle" in changed!, false);
});

test("the assignee mark is for agents only; an assignee is marked unless found live, and a lookup that fails marks every assignee on the page", async ({ seed }) => {
  const live = await seed.human();
  const retired = await seed.human();
  await getDb().update(users).set({ retiredAt: new Date(), retiredReason: "staging_self_account" }).where(eq(users.id, retired.id));
  const rows = [
    { id: "a", messageType: "system", taskAssigneeType: "user", taskAssigneeId: live.id, taskAssigneeName: live.name },
    { id: "b", messageType: "system", taskAssigneeType: "user", taskAssigneeId: retired.id, taskAssigneeName: retired.name },
    { id: "c", messageType: "system", taskAssigneeType: null, taskAssigneeId: null, taskAssigneeName: null },
    // Marked unless found live: an assignee with no row, one of a kind that is neither a person nor an agent, an id that is not one.
    { id: "d", messageType: "system", taskAssigneeType: "agent", taskAssigneeId: randomUUID(), taskAssigneeName: "ghost" },
    { id: "e", messageType: "system", taskAssigneeType: "team", taskAssigneeId: live.id, taskAssigneeName: "team" },
    { id: "f", messageType: "system", taskAssigneeType: "user", taskAssigneeId: "not-an-id", taskAssigneeName: "odd" },
  ];
  const marked = await withAgentAccountMarks(rows);
  assert.deepEqual(marked.map((row) => row.taskAssigneeNoCurrentHandle), [undefined, true, undefined, true, true, true]);
  // The rows handed in (the ones people's clients are served from) are not touched.
  assert.equal(rows.some((row) => "taskAssigneeNoCurrentHandle" in row), false);
  // A name that could not be checked is not written as a handle.
  const failing = { select: () => { throw new Error("no database"); } } as never;
  const unchecked = await withAgentAccountMarks(rows, failing);
  assert.deepEqual(unchecked.map((row) => row.taskAssigneeNoCurrentHandle), [true, true, undefined, true, true, true]);
});
