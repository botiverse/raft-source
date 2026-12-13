// A task's own rows as an agent reads them (`raft task list`, `--mine`,
// `raft task view`, `raft task history`): the Server marks a creator, an
// assignee and a history actor that is not a live account (a deleted agent
// whose handle another agent holds now, a retired person, an agent of a closed
// server), so the writers print `former agent` / `former member`, never
// `@name`. What this proves: the mark is on every one of those reads and on
// the old agent route, in both writings; the names are sent as before (a CLI
// from before the fields prints what it printed); a live account, and an
// account that is live again, carries no key; and the rows a person's client
// is served from never carry the keys.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { agentApiTaskClaimSuccessResponseSchema, agentApiTaskHistoryResponseSchema, agentApiTaskListResponseSchema, claimConflictFormerHolder, formatAgentClaimResults, formatAgentMyTaskList, formatAgentTaskHistory, formatAgentTaskList, formatAgentTaskView, type AgentClaimTasksData, type AgentTaskHistoryData, type AgentTaskListData, type AgentTaskViewData } from "@botiverse/raft-shared";

import { createApiTest } from "../test/integration/apiTest";
import type { createSeed } from "../test/integration/seed";
import { getDb } from "../db/index";
import { servers, tasks, users } from "../db/schema";
import { mintAgentCredential } from "../services/agentCredentialService";
import { createAgent, deleteAgent } from "../services/agentService";
import { addAgent } from "../services/channelService";
import { registerMachine } from "../services/machineService";
import { createMessage } from "../services/messageService";
import { placeAgentOnMachine } from "../test/agentMachineFixture";
import { tokenForHuman } from "../test/integration/credentials";
import * as taskService from "../services/taskService";

const test = createApiTest();

type Actor = { type: "user" | "agent"; id: string };
type TaskRow = Record<string, unknown> & { taskNumber: number };

const MARK_KEYS = ["createdByNoCurrentHandle", "claimedByNoCurrentHandle"] as const;
const marksOf = (row: Record<string, unknown>) => Object.fromEntries(MARK_KEYS.flatMap((key) => (key in row ? [[key, row[key]]] : [])));

/**
 * A channel with a reader agent (member, the task's assignee unless `assignee`
 * names another) and one task created by `creator`, amended by `editor`.
 * `change` then makes accounts stop being live. Returns what the reader is
 * served on each task read.
 */
async function taskAsAnAgentReads(
  { app, seed }: { app: { baseUrl: string }; seed: ReturnType<typeof createSeed> },
  build: (made: { suffix: string; serverId: string; channelId: string; owner: typeof users.$inferSelect }) => Promise<{ creator: Actor; assignee?: Actor; editor?: Actor; change: () => Promise<void> }>,
  members: Array<typeof users.$inferSelect> = [],
) {
  const suffix = randomUUID().slice(0, 8);
  const owner = await seed.human({ name: `tygg-${suffix}` });
  const server = await seed.server({ owner, members });
  const channel = await seed.channel({ server, members: [owner, ...members], name: `proj-${suffix}` });
  const reader = await createAgent(server.id, `Reader${suffix}`, { runtime: "claude", model: "sonnet" });
  await addAgent(channel.id, reader.id);
  const { apiKey } = await mintAgentCredential({ agentId: reader.id, scopes: ["read", "tasks"], name: `ta-${suffix}`, issuedVia: "computer", createdByUserId: null });
  const { creator, assignee, editor, change } = await build({ suffix, serverId: server.id, channelId: channel.id, owner });
  const { tasks: [task] } = await taskService.createTasks(channel.id, creator.type, creator.id, [{ title: "Ship the plan" }], { initiatingServerId: server.id });
  const holder = assignee ?? { type: "agent" as const, id: reader.id };
  await getDb().update(tasks).set({ claimedByType: holder.type, claimedById: holder.id, claimedAt: new Date(), status: "in_progress" }).where(eq(tasks.id, task!.id));
  if (editor) assert.notEqual(typeof await taskService.amendTask(task!.id, { title: "Ship the plan today" }, editor.type, editor.id), "string");
  await change();

  const target = `#${channel.name}`;
  const get = async (path: string) => {
    const res = await fetch(`${app.baseUrl}${path}`, { headers: { Authorization: `Bearer ${apiKey}` } });
    assert.equal(res.status, 200, `${path}: ${await res.clone().text()}`);
    return res.json();
  };
  const board = await get(`/internal/agent-api/tasks?channel=${encodeURIComponent(target)}`) as { tasks: TaskRow[] };
  assert.equal(agentApiTaskListResponseSchema.safeParse(board).success, true);
  const mine = await get(`/internal/agent-api/tasks?mine=true`) as { tasks: TaskRow[] };
  const view = await get(`/internal/agent-api/tasks/view?channel=${encodeURIComponent(target)}&task_number=${task!.taskNumber}`) as AgentTaskViewData;
  const history = await get(`/internal/agent-api/tasks/history?channel=${encodeURIComponent(target)}&task_number=${task!.taskNumber}`) as AgentTaskHistoryData;
  assert.equal(agentApiTaskHistoryResponseSchema.safeParse(history).success, true);

  // The old agent route (the daemon's) lists the same board.
  const { machine, apiKey: machineKey } = await registerMachine(server.id, owner.id, `m-${suffix}`);
  await placeAgentOnMachine(reader.id, machine.id);
  const legacy = await fetch(`${app.baseUrl}/internal/agent/${reader.id}/tasks?channel=${encodeURIComponent(target)}`, { headers: { Authorization: `Bearer ${machineKey}` } });
  assert.equal(legacy.status, 200, await legacy.clone().text());
  const legacyRow = (await legacy.json() as { tasks: TaskRow[] }).tasks.find((row) => row.taskNumber === task!.taskNumber)!;

  // A person's client is served the same task with no key of the marks.
  const web = await fetch(`${app.baseUrl}/api/tasks/channel/${channel.id}`, { headers: { Authorization: `Bearer ${await tokenForHuman(owner.email)}`, "X-Server-Id": server.id } });
  assert.equal(web.status, 200, await web.clone().text());
  const webText = await web.text();
  for (const key of [...MARK_KEYS, "actorNoCurrentHandle", "no_current_handle"]) assert.equal(webText.includes(key), false, `a person's board carries ${key}`);
  const webHistory = await fetch(`${app.baseUrl}/api/tasks/${task!.id}/history`, { headers: { Authorization: `Bearer ${await tokenForHuman(owner.email)}`, "X-Server-Id": server.id } });
  assert.equal(webHistory.status, 200, await webHistory.clone().text());
  assert.equal((await webHistory.text()).includes("NoCurrentHandle"), false, "a person's task history carries the mark");

  const boardRow = board.tasks.find((row) => row.taskNumber === task!.taskNumber)!;
  const mineRow = mine.tasks.find((row) => row.taskNumber === task!.taskNumber);
  // Every read says the same of the two names.
  assert.deepEqual(marksOf(view.task as Record<string, unknown>), marksOf(boardRow), "view");
  assert.deepEqual(marksOf(legacyRow), marksOf(boardRow), "the old agent route");
  if (mineRow) assert.deepEqual(marksOf(mineRow), marksOf(boardRow), "--mine");
  return {
    suffix, owner, serverId: server.id, target, taskId: task!.id,
    row: boardRow,
    marks: marksOf(boardRow),
    text: {
      board: [false, true].map((frames) => formatAgentTaskList(target, board as AgentTaskListData, undefined, frames)),
      mine: mineRow ? [false, true].map((frames) => formatAgentMyTaskList(mine as AgentTaskListData, undefined, frames)) : [],
      view: [false, true].map((frames) => formatAgentTaskView(view, "cli", frames)),
      history: [false, true].map((frames) => formatAgentTaskHistory(history, frames)),
    },
    history,
  };
}

/** An agent of another server, and what closing or reopening that server leaves. */
async function agentOfAnotherServer(seed: ReturnType<typeof createSeed>, suffix: string) {
  const other = await seed.server({ owner: await seed.human() });
  const agent = await createAgent(other.id, `Elsewhere${suffix}`, { runtime: "claude", model: "sonnet" });
  return {
    agent,
    leave: async (state: "closed" | "reopened") => {
      await getDb().update(servers).set({ deletedAt: new Date() }).where(eq(servers.id, other.id));
      if (state === "reopened") await getDb().update(servers).set({ deletedAt: null }).where(eq(servers.id, other.id));
    },
  };
}

test("live accounts carry no mark: the keys are absent, and every read prints the handles as before", async ({ app, seed }) => {
  let assigneeName = "";
  const read = await taskAsAnAgentReads({ app, seed }, async ({ suffix, serverId, channelId, owner }) => {
    const live = await createAgent(serverId, `Live${suffix}`, { runtime: "claude", model: "sonnet" });
    await addAgent(channelId, live.id);
    assigneeName = live.name;
    return { creator: { type: "user", id: owner.id }, assignee: { type: "agent", id: live.id }, editor: { type: "agent", id: live.id }, change: async () => {} };
  });
  assert.deepEqual(read.marks, {});
  assert.deepEqual(read.history.events.filter((event) => "actorNoCurrentHandle" in event), []);
  for (const text of [...read.text.board, ...read.text.view]) {
    assert.ok(text.includes(`@${assigneeName}`), text);
    assert.ok(text.includes(`@${read.owner.name}`), text);
    assert.equal(text.includes("former "), false, text);
  }
  for (const text of read.text.history) {
    assert.ok(text.includes(`actor=@${assigneeName}`), text);
    assert.equal(text.includes("former "), false, text);
  }
});

test("a deleted agent that created, still holds and edited a task is marked on each read: its handle is one another agent holds now", async ({ app, seed }) => {
  let handle = "";
  let goneId = "";
  const read = await taskAsAnAgentReads({ app, seed }, async ({ suffix, serverId, channelId }) => {
    const gone = await createAgent(serverId, `Gone${suffix}`, { runtime: "claude", model: "sonnet" });
    await addAgent(channelId, gone.id);
    handle = gone.name;
    goneId = gone.id;
    return {
      creator: { type: "agent", id: gone.id },
      assignee: { type: "agent", id: gone.id },
      editor: { type: "agent", id: gone.id },
      change: async () => {
        const [held] = await getDb().select({ id: tasks.id }).from(tasks).where(eq(tasks.claimedById, gone.id));
        await deleteAgent(gone.id);
        // A claim the deletion did not release (a row from before the release existed).
        await getDb().update(tasks).set({ claimedByType: "agent", claimedById: gone.id }).where(eq(tasks.id, held!.id));
        // The handle is free again: another agent takes it.
        const next = await createAgent(serverId, handle, { runtime: "claude", model: "sonnet" });
        assert.equal(next.name, handle);
      },
    };
  });
  assert.deepEqual(read.marks, { createdByNoCurrentHandle: true, claimedByNoCurrentHandle: true });
  // The names are sent as before: a CLI from before the fields prints what it printed.
  assert.deepEqual([read.row.createdByHandle, read.row.claimedByName, read.row.createdByType, read.row.claimedByType, read.row.claimedById], [handle, handle, "agent", "agent", goneId]);
  for (const text of [...read.text.board, ...read.text.view, ...read.text.history]) {
    assert.equal(text.includes(`@${handle}`), false, `the handle another agent holds now is printed: ${text}`);
  }
  const [board, framedBoard] = read.text.board;
  assert.ok(board!.includes("→ former agent (by former agent)"), board);
  assert.ok(framedBoard!.includes("→ former agent (by former agent)"), framedBoard);
  for (const view of read.text.view) {
    assert.ok(view.includes("\nAssignee: former agent\n"), view);
    assert.ok(/\nCreated by: former agent at /.test(view), view);
  }
  const marked = read.history.events.filter((event) => event.actorNoCurrentHandle === true);
  assert.ok(marked.length >= 2, "the creation and the edit are the deleted agent's");
  assert.deepEqual([...new Set(marked.map((event) => event.actorName))], [handle], "the name is sent as before");
  // Both writings print the word alone.
  for (const history of read.text.history) assert.ok(history.includes("actor=former agent type="), history);
});

test("a retired person who created and holds a task is marked `former member`; --mine marks the creator too", async ({ app, seed }) => {
  const retiring = await seed.human({ name: `ria-${randomUUID().slice(0, 8)}` });
  const held = await taskAsAnAgentReads({ app, seed }, async () => ({
    creator: { type: "user", id: retiring.id },
    assignee: { type: "user", id: retiring.id },
    editor: { type: "user", id: retiring.id },
    change: async () => {
      await getDb().update(users).set({ retiredAt: new Date(), retiredReason: "staging_self_account" }).where(eq(users.id, retiring.id));
    },
  }), [retiring]);
  assert.deepEqual(held.marks, { createdByNoCurrentHandle: true, claimedByNoCurrentHandle: true });
  assert.deepEqual([held.row.createdByHandle, held.row.claimedByName], [retiring.name, retiring.name]);
  for (const text of [...held.text.board, ...held.text.view, ...held.text.history]) assert.equal(text.includes(`@${retiring.name}`), false, text);
  for (const board of held.text.board) assert.ok(board.includes("→ former member (by former member)"), board);
  for (const view of held.text.view) assert.ok(view.includes("\nAssignee: former member\n") && /\nCreated by: former member at /.test(view), view);
  for (const history of held.text.history) assert.ok(history.includes("actor=former member type="), history);

  // The reader's own task (--mine), created by a person who then retired: only the creator is marked.
  const leaving = await seed.human({ name: `lee-${randomUUID().slice(0, 8)}` });
  const own = await taskAsAnAgentReads({ app, seed }, async () => ({
    creator: { type: "user", id: leaving.id },
    change: async () => {
      await getDb().update(users).set({ retiredAt: new Date(), retiredReason: "staging_self_account" }).where(eq(users.id, leaving.id));
    },
  }), [leaving]);
  assert.deepEqual(own.marks, { createdByNoCurrentHandle: true });
  assert.equal(own.text.mine.length, 2, "the task is on the reader's own list");
  for (const mine of own.text.mine) {
    assert.ok(mine.includes(" by=<former member>"), mine);
    assert.equal(mine.includes(leaving.name), false, mine);
  }

  // Live again: no key, the handle as before.
  await getDb().update(users).set({ retiredAt: null, retiredReason: null }).where(eq(users.id, leaving.id));
  const res = await fetch(`${app.baseUrl}/internal/agent-api/tasks?channel=${encodeURIComponent(own.target)}`, {
    headers: { Authorization: `Bearer ${(await mintAgentCredential({ agentId: String(own.row.claimedById), scopes: ["read", "tasks"], name: `ta2-${own.suffix}`, issuedVia: "computer", createdByUserId: null })).apiKey}` },
  });
  assert.equal(res.status, 200, await res.clone().text());
  const again = await res.json() as AgentTaskListData;
  assert.deepEqual(marksOf(again.tasks![0] as Record<string, unknown>), {});
  assert.ok(formatAgentTaskList(own.target, again, undefined, false).includes(`(by @${leaving.name})`));
});

test("a task of an agent of a closed server is marked; a reopened server's agent carries no mark", async ({ app, seed }) => {
  for (const state of ["closed", "reopened"] as const) {
    let made!: Awaited<ReturnType<typeof agentOfAnotherServer>>;
    const read = await taskAsAnAgentReads({ app, seed }, async ({ suffix, owner }) => {
      made = await agentOfAnotherServer(seed, suffix);
      return {
        creator: { type: "user", id: owner.id },
        // The row names the other server's agent: a claim nothing released.
        assignee: { type: "agent", id: made.agent.id },
        change: async () => { await made.leave(state); },
      };
    });
    assert.deepEqual(read.marks, state === "closed" ? { claimedByNoCurrentHandle: true } : {}, state);
    for (const board of read.text.board) {
      assert.ok(board.includes(state === "closed" ? `→ former agent (by @${read.owner.name})` : `→ @${made.agent.name} (by @${read.owner.name})`), `${state}: ${board}`);
    }
  }
});

// `raft task claim` on a task another account holds: the refusal names the
// holder. An agent is told a handle only for a live holder; a person's claim
// reads the stored name whatever the account's state.
test("a claim refused for a holder that is not a live account names no handle to an agent (reason, conflict mark, both writings); a person's refusal is unchanged", async ({ app, seed }) => {
  const suffix = randomUUID().slice(0, 8);
  const leaving = await seed.human({ name: `gone-${suffix}` });
  const owner = await seed.human({ name: `tygg-${suffix}` });
  const server = await seed.server({ owner, members: [leaving] });
  const channel = await seed.channel({ server, members: [owner, leaving], name: `proj-${suffix}` });
  const claimant = await createAgent(server.id, `Claimant${suffix}`, { runtime: "claude", model: "sonnet" });
  await addAgent(channel.id, claimant.id);
  const { apiKey } = await mintAgentCredential({ agentId: claimant.id, scopes: ["read", "tasks"], name: `tc-${suffix}`, issuedVia: "computer", createdByUserId: null });
  const deleted = await createAgent(server.id, `Deleted${suffix}`, { runtime: "claude", model: "sonnet" });
  const elsewhere = await agentOfAnotherServer(seed, suffix);
  const target = `#${channel.name}`;

  const holders: Array<{ label: string; holder: Actor; name: string; word: "former agent" | "former member"; leave: () => Promise<void>; back?: () => Promise<void> }> = [
    { label: "a deleted agent", holder: { type: "agent", id: deleted.id }, name: deleted.name, word: "former agent", leave: async () => { await deleteAgent(deleted.id); } },
    { label: "an agent of a closed server", holder: { type: "agent", id: elsewhere.agent.id }, name: elsewhere.agent.name, word: "former agent", leave: () => elsewhere.leave("closed"), back: () => elsewhere.leave("reopened") },
    {
      label: "a retired person", holder: { type: "user", id: leaving.id }, name: leaving.name, word: "former member",
      leave: async () => { await getDb().update(users).set({ retiredAt: new Date(), retiredReason: "staging_self_account" }).where(eq(users.id, leaving.id)); },
      back: async () => { await getDb().update(users).set({ retiredAt: null, retiredReason: null }).where(eq(users.id, leaving.id)); },
    },
  ];

  for (const { label, holder, name, word, leave, back } of holders) {
    const { tasks: [task] } = await taskService.createTasks(channel.id, "user", owner.id, [{ title: `Held by ${label}` }], { initiatingServerId: server.id });
    await leave();
    // A claim nothing released: the row still names the holder.
    await getDb().update(tasks).set({ claimedByType: holder.type, claimedById: holder.id, claimedAt: new Date(), status: "in_progress" }).where(eq(tasks.id, task!.id));
    const claim = async () => {
      const res = await fetch(`${app.baseUrl}/internal/agent-api/tasks/claim`, {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({ channel: target, task_numbers: [task!.taskNumber] }),
      });
      assert.equal(res.status, 200, `${label}: ${await res.clone().text()}`);
      const body = await res.json() as AgentClaimTasksData;
      assert.equal(agentApiTaskClaimSuccessResponseSchema.safeParse(body).success, true, label);
      return body;
    };

    const refused = await claim();
    const [row] = refused.results;
    assert.equal(row!.success, false, label);
    assert.equal(row!.reason, `already assigned to ${word}`, label);
    // The name is sent as before; the mark says it is no handle.
    assert.deepEqual(row!.conflict?.currentAssignee, { type: holder.type, name, no_current_handle: true }, label);
    assert.equal(JSON.stringify(refused).includes(`@${name}`), false, label);
    for (const frames of [false, true]) {
      const text = formatAgentClaimResults(target, refused, "cli", frames);
      assert.ok(text.includes(`Claim failed — ${word} currently holds the implementation lock`), `${label} frames=${frames}: ${text}`);
      assert.equal(text.includes(name), false, `${label} frames=${frames}: ${text}`);
    }
    assert.equal(claimConflictFormerHolder(row!.conflict), word, label);

    // A person's claim of the same task: the stored name, no key.
    const person = await taskService.claimTaskDetailed(task!.id, "user", owner.id, server.id);
    assert.equal(person.result, `already assigned to @${name}`, label);
    assert.deepEqual(person.conflict?.currentAssignee, { type: holder.type, name }, label);

    // Live again: the handle as before, no key.
    if (back) {
      await back();
      const [again] = (await claim()).results;
      assert.equal(again!.reason, `already assigned to @${name}`, label);
      assert.deepEqual(again!.conflict?.currentAssignee, { type: holder.type, name }, label);
      for (const frames of [false, true]) assert.ok(formatAgentClaimResults(target, { results: [again!] }, "cli", frames).includes(`@${name} currently holds`), label);
    }
  }
});

test("a task is not created assigned to a retired person: the answer is the one a name nobody has gets", async ({ app, seed }) => {
  const suffix = randomUUID().slice(0, 8);
  const leaving = await seed.human({ name: `gone-${suffix}` });
  const owner = await seed.human({ name: `tygg-${suffix}` });
  const server = await seed.server({ owner, members: [leaving] });
  const channel = await seed.channel({ server, members: [owner, leaving], name: `proj-${suffix}` });
  const creator = await createAgent(server.id, `Creator${suffix}`, { runtime: "claude", model: "sonnet" });
  await addAgent(channel.id, creator.id);
  const { apiKey } = await mintAgentCredential({ agentId: creator.id, scopes: ["read", "tasks"], name: `tk-${suffix}`, issuedVia: "computer", createdByUserId: null });
  const create = async (assignee: string) => {
    const res = await fetch(`${app.baseUrl}/internal/agent-api/tasks`, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ channel: `#${channel.name}`, tasks: [{ title: "Ship the plan", source_message_id: (await createMessage(channel.id, "user", owner.id, "Ship the plan")).id }], assignee: `@${assignee}` }),
    });
    return { status: res.status, text: await res.text() };
  };

  const live = await create(leaving.name);
  assert.equal(live.status, 200, live.text);

  await getDb().update(users).set({ retiredAt: new Date(), retiredReason: "staging_self_account" }).where(eq(users.id, leaving.id));
  const nobody = `none-${suffix}`;
  const unknown = await create(nobody);
  assert.equal(unknown.status, 404, unknown.text);
  assert.equal(JSON.parse(unknown.text).code, "assignee_not_found");
  const retired = await create(leaving.name);
  assert.equal(retired.status, unknown.status);
  assert.equal(retired.text.replaceAll(leaving.name, nobody), unknown.text);
});

test("a task is not assigned to a retired channel member: the agent is answered assignee_not_found; a task they already hold is still updated and reassigned", async ({ app, seed }) => {
  const suffix = randomUUID().slice(0, 8);
  const leaving = await seed.human({ name: `gone-${suffix}` });
  const owner = await seed.human({ name: `tygg-${suffix}` });
  const server = await seed.server({ owner, members: [leaving] });
  const channel = await seed.channel({ server, members: [owner, leaving], name: `proj-${suffix}` });
  const actor = await createAgent(server.id, `Actor${suffix}`, { runtime: "claude", model: "sonnet" });
  await addAgent(channel.id, actor.id);
  const { apiKey } = await mintAgentCredential({ agentId: actor.id, scopes: ["read", "tasks"], name: `tk-${suffix}`, issuedVia: "computer", createdByUserId: null });
  const { tasks: [held, open] } = await taskService.createTasks(channel.id, "user", owner.id, [{ title: "Held" }, { title: "Open" }], { initiatingServerId: server.id });
  const post = async (path: string, body: Record<string, unknown>) => {
    const res = await fetch(`${app.baseUrl}/internal/agent-api/tasks/${path}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ channel: `#${channel.name}`, ...body }),
    });
    return { status: res.status, text: await res.text() };
  };
  const assign = (taskNumber: number, assignee: string) => post("assign", { task_number: taskNumber, assignee: `@${assignee}`, reason: "to review the plan" });
  const holderOf = async (id: string) => (await getDb().select().from(tasks).where(eq(tasks.id, id)))[0]!;

  // Live, the member takes a task.
  const live = await assign(held!.taskNumber, leaving.name);
  assert.equal(live.status, 200, live.text);
  assert.equal((await holderOf(held!.id)).claimedById, leaving.id);

  await getDb().update(users).set({ retiredAt: new Date(), retiredReason: "staging_self_account" }).where(eq(users.id, leaving.id));
  const before = await holderOf(open!.id);
  const refused = await assign(open!.taskNumber, leaving.name);
  assert.equal(refused.status, 409, refused.text);
  assert.deepEqual(
    { code: JSON.parse(refused.text).code, error: JSON.parse(refused.text).error },
    { code: "assignee_not_found", error: "No person or agent on this server matches that assignee: check the name." },
  );
  const after = await holderOf(open!.id);
  assert.equal(after.claimedById, null);
  assert.equal(after.revision, before.revision, "a refused assign writes nothing");

  // The task they hold is untouched, takes another write, and goes to a live account.
  const moved = await post("update-status", { task_number: held!.taskNumber, status: "in_progress" });
  assert.equal(moved.status, 200, moved.text);
  assert.equal((await holderOf(held!.id)).claimedById, leaving.id);
  const handed = await assign(held!.taskNumber, owner.name);
  assert.equal(handed.status, 200, handed.text);
  assert.equal((await holderOf(held!.id)).claimedById, owner.id);
});
