// #22 part 7: `raft worker delegate` / `undelegate`, `end --object`, a start with no target, and a Worker
// with no or several conversations in list / stop / send, against a fake daemon proxy. The texts
// themselves are pinned in packages/shared/src/agentText/workerCli.holdings.test.ts; the daemon side in
// packages/daemon/src/worker/workerHost.delegate.test.ts.
import assert from "node:assert/strict";
import { Readable } from "node:stream";

import type { AgentContext } from "../../auth/env";
import type { ApiResponse } from "../../client";
import type { CliIo } from "../../core/io";
import { buildRaftProgram, runRaftArgv } from "../../program";

const managed: AgentContext = {
  agentId: "agent-1",
  serverUrl: "http://127.0.0.1:12345",
  serverId: null,
  token: "sap_proxy",
  clientMode: "managed-runner",
  secretSource: "agent-proxy-token-file",
  activeCapabilities: null,
};

type Reply = ApiResponse<unknown>;
type Handler = (method: string, pathname: string, body: unknown) => Reply;

const ok = (data: unknown): Reply => ({ ok: true, status: 200, data, error: null });
const refused = (status: number, error: string): Reply => ({ ok: false, status, data: null, error, errorCode: "worker_scope_refused" });
const never: Handler = (method, pathname) => { throw new Error(`unexpected ${method} ${pathname}`); };

async function run(argv: string[], handler: Handler = never, options: { stdin?: string } = {}) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const io: CliIo = {
    stdout: { write: (chunk) => { stdout.push(String(chunk)); return true; } },
    stderr: { write: (chunk) => { stderr.push(String(chunk)); return true; } },
    stdin: Readable.from(options.stdin === undefined ? [] : [options.stdin]),
  };
  const requests: Array<{ method: string; path: string; body: unknown }> = [];
  const program = buildRaftProgram({
    io,
    env: { PATH: "/usr/bin", SLOCK_AGENT_ID: "agent-1" },
    loadAgentContext: () => managed,
    createApiClient: () => ({
      request: async (method: string, pathname: string, body?: unknown) => {
        requests.push({ method, path: pathname, body });
        return handler(method, pathname, body);
      },
    }) as never,
  });
  const exitCode = await runRaftArgv(program, ["node", "raft", ...argv], io);
  return { exitCode, stdout: stdout.join(""), stderr: stderr.join("").trimEnd(), requests };
}

const BRIEF = "Goal: run the benchmark and report the numbers.\n";
const DELEGATE = "/internal/agent-api/worker/delegate";
const UNDELEGATE = "/internal/agent-api/worker/undelegate";

test("delegate --help and undelegate --help, word for word", async () => {
  assert.equal((await run(["worker", "delegate", "--help"])).stdout, `Usage: raft worker delegate <worker> <conversation>... [--post-only] [--note <text>]

Hand a running Worker of yours more conversations; it keeps the ones it holds

Arguments:
  <worker>        The Worker, by name ('w1')
  <conversation>  A thread ('#eng:abcd1234') or a task conversation ('#eng:#7'); with --post-only any conversation
                  ('#eng', 'dm:@alice'). Repeat for several; a Worker holds at most 5, and may post in at most 5 more

Options:
  --post-only     It may only send messages there: it cannot read there, and the conversation stays yours (its messages come to you)
  --note <text>   What to tell the Worker about these conversations; it gets it with the line that hands them over

Each conversation is handed over on its own, and the answer says for each whether it was delegated, or why not.
One Worker holds a conversation at a time: one that another Worker holds is refused, naming it.
Handing over a thread does not hand over its tasks, nor a task its thread: the answer names what links to it
(a thread's tasks and who holds them, a task's source thread) and the command to hand those too.
The Worker is told what it was handed and how to read it. Until you take it back or the Worker ends, messages
there go to the Worker, not to you. To take one back: raft worker undelegate.

  raft worker delegate w1 "#eng:5be3e1aa" "#eng:#7" --note "Start with the schema."
  raft worker delegate w1 "#announcements" --post-only
`);
  assert.equal((await run(["worker", "undelegate", "--help"])).stdout, `Usage: raft worker undelegate <worker> <conversation>...

Take conversations back from a running Worker of yours; it keeps the rest and keeps running

Arguments:
  <worker>        The Worker, by name ('w1')
  <conversation>  One it holds, or may post in (--post-only); repeat for several

What it had not handled there comes to you next, and the answer says how to read it now. The Worker is told
the conversation is yours again. A Worker whose last conversation you take back keeps running with none;
to end a Worker and take back everything it holds: raft worker stop <worker>.

  raft worker undelegate w1 "#eng:#7"
`);
});

test("delegate a thread: the daemon's linked tasks, plus the open ones nobody holds, read from the thread's root on the Server", async () => {
  const result = await run(["worker", "delegate", "w1", "#eng:5be3e1aa", "--note", "Start with the schema."], (method, pathname, body) => {
    if (pathname === DELEGATE) {
      assert.deepEqual(body, { worker: "w1", targets: ["#eng:5be3e1aa"], note: "Start with the schema." });
      return ok({ worker: "w1", results: [{ target: "#eng:5be3e1aa", outcome: "delegated", object: "#eng:5be3e1aa", mode: "full", linked: [{ target: "#eng:#9", relation: "task_of_thread", holder: "w2" }] }], objects: ["#eng:5be3e1aa"] });
    }
    assert.equal(pathname.split("?")[0], "/internal/agent-api/messages/5be3e1aa/resolve");
    // #9 is w2's (the daemon said), #10 is done: neither is offered.
    return ok({ message: { message_id: "5be3e1aa-0000-4000-8000-000000000001", content: "Plan the migration", source_tasks: [{ number: 7, status: "todo" }, { number: 8, status: "in_progress" }, { number: 9, status: "in_progress" }, { number: 10, status: "done" }] } });
  });
  assert.equal(result.exitCode, 0, result.stderr);
  assert.equal(result.stdout, `Delegated #eng:5be3e1aa to w1.
Tasks from this thread: #eng:#7 and #eng:#8 nobody holds (hand them too: raft worker delegate w1 "#eng:#7" "#eng:#8"); #eng:#9 is with w2.
`);
  // The Server's read failed: it says what the daemon knows, never "none".
  const unread = await run(["worker", "delegate", "w1", "#eng:5be3e1aa"], (method, pathname) => (pathname === DELEGATE
    ? ok({ worker: "w1", results: [{ target: "#eng:5be3e1aa", outcome: "delegated", object: "#eng:5be3e1aa", mode: "full" }], objects: ["#eng:5be3e1aa"] })
    : { ok: false, status: 500, data: null, error: "boom" }));
  assert.equal(unread.stdout, "Delegated #eng:5be3e1aa to w1.\nTasks from this thread: they could not be read now (raft message read --target \"#eng:5be3e1aa\" shows them).\n");
});

test("delegate a task: its record read only when the daemon asks, then sent for that target alone; post-only sends no read", async () => {
  const delegates: unknown[] = [];
  const result = await run(["worker", "delegate", "w1", "#ops:5be3e1aa", "#eng:#7"], (method, pathname, body) => {
    if (pathname.startsWith("/internal/agent-api/tasks/view?")) return ok({ taskRef: "#eng:#7", task: { taskNumber: 7, title: "Plan the DB migration", sourceMessageId: "aaaa1111-0000-4000-8000-000000000001" }, following: false, conversation: { exists: true, replyCount: 0 }, recentMessages: [], hasOlder: false });
    if (pathname.startsWith("/internal/agent-api/messages/")) return ok({ message: { message_id: "x", content: "y" } });
    assert.equal(pathname, DELEGATE);
    delegates.push(body);
    if (delegates.length === 1) {
      return ok({ worker: "w1", results: [
        { target: "#ops:5be3e1aa", outcome: "delegated", object: "#ops:5be3e1aa", mode: "full" },
        { target: "#eng:#7", outcome: "refused", code: "task_record_needed", error: "The task's record is needed: give its source message." },
      ], objects: ["#ops:5be3e1aa"] });
    }
    return ok({ worker: "w1", results: [{ target: "#eng:#7", outcome: "delegated", object: "#eng:#7", mode: "full", linked: [{ target: "#eng:aaaa1111", relation: "source_thread", holder: null }] }], objects: ["#ops:5be3e1aa", "#eng:#7"] });
  });
  assert.equal(result.exitCode, 0, result.stderr);
  assert.deepEqual(delegates[1], { worker: "w1", targets: ["#eng:#7"], tasks: [{ target: "#eng:#7", sourceMessageId: "aaaa1111-0000-4000-8000-000000000001", title: "Plan the DB migration" }] });
  assert.equal(result.stdout, "Delegated #ops:5be3e1aa to w1.\nDelegated #eng:#7 to w1.\nIts source thread #eng:aaaa1111: w1 can post there; you still receive it.\n");

  const post = await run(["worker", "delegate", "w1", "#announcements", "--post-only"], (method, pathname, body) => {
    assert.equal(pathname, DELEGATE);
    assert.deepEqual(body, { worker: "w1", targets: ["#announcements"], postOnly: true });
    return ok({ worker: "w1", results: [{ target: "#announcements", outcome: "delegated", object: "#announcements", mode: "post" }], objects: ["#eng:#7"], postOnly: ["#announcements"] });
  });
  assert.equal(post.stdout, "w1 may post in #announcements now (post-only). It stays yours: its messages still come to you.\n");
  assert.equal(post.requests.length, 1);
});

test("delegate refused: one target is the daemon's lines as they are; mixed is printed per target; an older daemon; nothing named", async () => {
  const held = "#eng:#7 is with w2.\nNext: take it back there first: raft worker undelegate w2 \"#eng:#7\"";
  const one = await run(["worker", "delegate", "w1", "#eng:#7"], () => ok({ worker: "w1", results: [{ target: "#eng:#7", outcome: "refused", code: "held", error: held, holder: "w2" }], objects: [] }));
  assert.equal(one.exitCode, 1);
  assert.equal(one.stderr, `Error: ${held}`);
  const mixed = await run(["worker", "delegate", "w1", "#eng:#7", "#ops:5be3e1aa"], (method, pathname) => (pathname === DELEGATE
    ? ok({ worker: "w1", results: [{ target: "#eng:#7", outcome: "refused", code: "held", error: held }, { target: "#ops:5be3e1aa", outcome: "delegated", object: "#ops:5be3e1aa", mode: "full" }], objects: ["#ops:5be3e1aa"] })
    : ok({ message: { message_id: "x", content: "y" } })));
  assert.equal(mixed.exitCode, 0);
  assert.equal(mixed.stdout, `Not delegated: ${held}\nDelegated #ops:5be3e1aa to w1.\n`);
  // A daemon before #22 part 6: its own 404 for the verb.
  const old = await run(["worker", "delegate", "w1", "#eng:#7"], () => ({ ok: false, status: 404, data: null, error: "No raft worker delegate." }));
  assert.equal(old.stderr, "Error: Raft on this Computer can't hand a running Worker another conversation yet.\nNext: start another Worker for it: raft worker start --target <conversation>. An upgrade of Raft on this Computer, by its owner, lifts this limit.");
  const oldUndelegate = await run(["worker", "undelegate", "w1", "#eng:#7"], () => ({ ok: false, status: 404, data: null, error: "No raft worker undelegate." }));
  assert.equal(oldUndelegate.stderr, "Error: Raft on this Computer can't take one conversation back from a Worker yet.\nNext: take back all of it: raft worker stop w1. An upgrade of Raft on this Computer, by its owner, lifts this limit.");
  // No Worker routes at all (the path reached the Server).
  assert.equal((await run(["worker", "delegate", "w1", "#eng:#7"], () => ({ ok: false, status: 404, data: null, error: "Not found" }))).stderr, "Error: Workers are not on for this server.");
  assert.equal((await run(["worker", "delegate", "w1"])).stderr, "Error: Name the Worker and the conversations to hand it.\nNext: raft worker delegate <worker> <conversation>");
  assert.equal((await run(["worker", "undelegate"])).stderr, "Error: Name the Worker and the conversations to take back.\nNext: raft worker undelegate <worker> <conversation>");
});

test("undelegate: taken back as a stop says it, what it keeps; nothing came back is an error", async () => {
  const result = await run(["worker", "undelegate", "w1", "#eng:#7"], (method, pathname, body) => {
    assert.equal(pathname, UNDELEGATE);
    assert.deepEqual(body, { worker: "w1", targets: ["#eng:#7"] });
    return ok({ worker: "w1", results: [{ target: "#eng:#7", outcome: "undelegated", object: "#eng:#7", mode: "full", handedBack: 1, reads: [{ target: "#eng:#7", kind: "task", afterSeq: 2290114 }] }], objects: ["#ops:5be3e1aa"] });
  });
  assert.equal(result.exitCode, 0, result.stderr);
  assert.equal(result.stdout, "Took #eng:#7 back from w1. 1 message it had not handled comes to you next, as a message.\nTo read them now: raft task read \"#eng:#7\" --after 2290114\nw1 keeps #ops:5be3e1aa.\n");
  const none = await run(["worker", "undelegate", "w1", "#eng:#9"], () => ok({ worker: "w1", results: [{ target: "#eng:#9", outcome: "not_held" }], objects: ["#eng:#7"] }));
  assert.equal(none.exitCode, 1);
  assert.equal(none.stderr, "Error: w1 does not hold #eng:#9; nothing changed.");
  const last = "This Raft server does not support a Worker that holds no conversation, and #eng:#7 is the only one w1 holds.\nNext: to take it back on this server, end w1: raft worker stop w1. An upgrade of the Raft server, by its admin, lifts this limit.";
  assert.equal((await run(["worker", "undelegate", "w1", "#eng:#7"], () => ok({ worker: "w1", results: [{ target: "#eng:#7", outcome: "refused", code: "upgrade_required", error: last }], objects: ["#eng:#7"] }))).stderr, `Error: ${last}`);
});

test("start without --target: no target sent, the answer without a conversation; an older daemon that needs one", async () => {
  const result = await run(["worker", "start"], (method, pathname, body) => {
    assert.equal(pathname, "/internal/agent-api/worker/start");
    assert.equal((body as { target?: unknown }).target, undefined);
    return ok({ worker: "w3", objects: [], runtime: "claude", model: "claude-opus-5-5", reasoningEffort: null, sameAsYours: true });
  }, { stdin: BRIEF });
  assert.equal(result.exitCode, 0, result.stderr);
  assert.equal(result.stdout, "w3 started, on claude / claude-opus-5-5 (same as yours), with no conversation: it works on the brief. Hand it one with raft worker delegate w3 <conversation>.\n");
  const old = await run(["worker", "start"], () => refused(400, "--target is missing. Name the thread or task conversation to hand out, e.g. --target \"#eng:#7\"."), { stdin: BRIEF });
  assert.equal(old.stderr, "Error: Raft on this Computer doesn't support starting a Worker with no conversation yet.\nNext: start it with its conversation: raft worker start --target <conversation>. An upgrade of Raft on this Computer, by its owner, lifts this limit.");
  // The gate's refusal (the Raft server can't show it) is the daemon's lines as they are.
  const gate = "The Raft server doesn't support starting a Worker with no conversation yet.\nNext: start it with its conversation: raft worker start --target <conversation>. An upgrade of the Raft server, by its admin, lifts this limit.";
  assert.equal((await run(["worker", "start"], () => refused(409, gate), { stdin: BRIEF })).stderr, `Error: ${gate}`);
});

test("end --object: sent, the give-back answer; an older daemon that ended it is said as the end it was; --stopped-by refused", async () => {
  const text = "Posted the plan.\nWorth remembering:\n- nothing\n";
  const gave = await run(["worker", "end", "--object", "#ops:5be3e1aa", "--done"], (method, pathname, body) => {
    assert.deepEqual(body, { how: "done", object: "#ops:5be3e1aa", text });
    return ok({ object: "#ops:5be3e1aa", objects: ["#eng:#7"], kept: true, parentHandle: "tenny", waitingOn: null });
  }, { stdin: text });
  assert.equal(gave.stdout, "Gave back #ops:5be3e1aa: it is @tenny's again. You keep #eng:#7: keep working on it.\n");
  const older = await run(["worker", "end", "--object", "#eng:#7", "--done"], () => ok({ object: "#eng:#7", parentHandle: "tenny", waitingOn: null }), { stdin: text });
  assert.equal(older.stdout, "Ended. #eng:#7 is @tenny's again. End your turn now.\n");
  const stopped = await run(["worker", "end", "--object", "#eng:#7", "--stopped-by", "@bob"], never, { stdin: "x" });
  assert.equal(stopped.exitCode, 1);
  assert.equal(stopped.stderr, "Error: --object goes with --done or --waiting-on, not --stopped-by: when a person tells you to stop, you stop all of your work.\nNext: raft worker end --stopped-by @<name> (it gives back every conversation you hold).");
  // A whole end of a Worker that held several, or none.
  assert.equal((await run(["worker", "end", "--done"], () => ok({ object: "#eng:#7", objects: ["#eng:#7", "#ops:5be3e1aa"], parentHandle: "tenny", waitingOn: null }), { stdin: text })).stdout, "Ended. #eng:#7 and #ops:5be3e1aa are @tenny's again. End your turn now.\n");
  assert.equal((await run(["worker", "end", "--done"], () => ok({ objects: [], parentHandle: "tenny", waitingOn: null }), { stdin: text })).stdout, "Ended. You held no conversation. End your turn now.\n");
});

test("list, stop and send of a Worker with several conversations or none: objects ?? [object]", async () => {
  const listed = await run(["worker", "list"], () => ok({ workers: [
    { object: "#eng:#7", objects: ["#eng:#7", "#ops:5be3e1aa"], worker: "w1", doing: "x", forMs: 60_000 },
    { objects: [], worker: "w2", doing: "yy", forMs: 120_000 },
    { object: "#eng:#9", worker: "w3", doing: "z", forMs: 60_000 },
  ] }));
  assert.equal(listed.stdout, "#eng:#7, #ops:5be3e1aa (w1)  x   for 1m\nno conversation (w2)         yy  for 2m\n#eng:#9 (w3)                 z   for 1m\n");
  assert.equal((await run(["worker", "stop", "w1"], () => ok({ worker: "w1", object: "#eng:#7", objects: ["#eng:#7", "#ops:5be3e1aa"], handedBack: 0, reads: [] }))).stdout, "Stopped w1 and took back #eng:#7 and #ops:5be3e1aa.\n");
  assert.equal((await run(["worker", "stop", "w2"], () => ok({ worker: "w2", objects: [], handedBack: 0, reads: [] }))).stdout, "Stopped w2. It held no conversation, so none comes back to you.\n");
  assert.equal((await run(["worker", "send", "w2"], () => ok({ worker: "w2", landed: "now" }), { stdin: "Use the staging DB.\n" })).stdout, "Sent to w2 (no conversation): w2 starts on it now.\n");
});
