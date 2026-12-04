// `raft worker`: every --help, result and refusal word for word as the
// reviewed surfaces page (v16) has them, against a fake daemon proxy. The
// daemon side (WorkerHost, through core) is packages/daemon/src/core.workerCli.test.ts.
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

async function run(argv: string[], handler: Handler = never, options: { stdin?: string; context?: AgentContext } = {}) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const stdin = Readable.from(options.stdin === undefined ? [] : [options.stdin]);
  const io: CliIo = {
    stdout: { write: (chunk) => { stdout.push(String(chunk)); return true; } },
    stderr: { write: (chunk) => { stderr.push(String(chunk)); return true; } },
    stdin,
  };
  const requests: Array<{ method: string; path: string; body: unknown }> = [];
  const program = buildRaftProgram({
    io,
    env: { PATH: "/usr/bin", SLOCK_AGENT_ID: "agent-1" },
    loadAgentContext: () => options.context ?? managed,
    createApiClient: () => ({
      request: async (method: string, pathname: string, body?: unknown) => {
        requests.push({ method, path: pathname, body });
        return handler(method, pathname, body);
      },
    }) as never,
  });
  const exitCode = await runRaftArgv(program, ["node", "raft", ...argv], io);
  return { exitCode, stdout: stdout.join(""), stderr: stderr.join(""), requests };
}

/** What the CLI printed for a refusal: `Error: <its lines>`, nothing else. */
function errorText(result: { stderr: string }): string {
  return result.stderr.trimEnd();
}

/** A --json error's envelope: ok, the message, and its code (none: no program acts on it). */
function jsonError(stderr: string): { ok: unknown; message: unknown; code: unknown } {
  const parsed = JSON.parse(stderr) as { ok: unknown; error: { message: unknown; code?: unknown } };
  return { ok: parsed.ok, message: parsed.error.message, code: parsed.error.code };
}

const BRIEF = "Goal: get the migration window agreed with @bob and post the final plan.\n";

test("start --help, report --help and end --help are the page's, word for word", async () => {
  assert.equal((await run(["worker", "start", "--help"])).stdout, `Usage: raft worker start [--target <object>] [--brief-file <file>] [--rule <text>] [--expires-in <duration>] [--runtime <id>] [--model <id>] [--effort <level>] [--also <conversation>]...

Start a Worker on this Computer with one thread or task conversation, or with none; returns at once

Options:
  --target <object>        A thread ('#eng:abcd1234', 'dm:@alice:abcd1234') or a task conversation ('#eng:#7').
                           Without it the Worker starts with no conversation and works on the brief;
                           hand it conversations with raft worker delegate
  --brief-file <file>      The brief: what to get done, what you already know, what not to touch,
                           and where to put any file that must be kept (its own directory is deleted when it ends).
                           The Worker has no memory of yours: this and the conversation are all it knows.
                           Without this flag the brief is read from stdin
  --rule <text>            Which of your dispatch rules you followed (shown by raft worker list)
  --expires-in <duration>  When to take it back if the Worker has not finished, e.g. 90m or 4h. Default 8h, at most 24h
  --runtime <id>           Another runtime this Computer has turned on for Workers (raft worker runtimes), on this Computer's own
                           sign-in for it. Without it: your runtime
  --model <id>             Another model for the Worker (of --runtime when given). Without it: the model you run on (with --runtime: its default)
  --effort <level>         Another reasoning effort for the Worker. Without it: yours (or, when another model does not take yours, its default)
  --also <conversation>    Another conversation the Worker may post in ('#eng', '#eng:abcd1234', '#eng:#8', 'dm:@alice'); repeat, at most 5.
                           Posting only: it cannot read there, the conversation stays yours (its messages come to you), and
                           each of its posts there is listed in its end item

Choosing a model: choose one each time. Work with clear bounds that follows rules (checking, summarising, collecting)
runs on a cheaper or faster model or a lower effort. Judgement, design, or something important said to people runs on
your own model: leave out --model. If its result falls short, stop it and start it again on your own model.
raft worker runtimes lists the models and effort levels this Computer offers; one it does not offer is refused.

Choosing a runtime: by default a Worker runs on your runtime. Another runtime, where this Computer has one turned on, has its
own models, tools and habits: use it when the work suits it better, or when yours is out of quota. raft worker runtimes
shows which are ready, and why the others are not.

Until the Worker ends or you stop it, messages there go to the Worker, not to you, and it writes there as you.
It reaches you only through your inbox (worker:<id>). Its conversation shows in your inbox as 'with w1', not as unread.
While it runs, hand it more conversations or take one back: raft worker delegate, raft worker undelegate (--help on each).

For now, until a fix ships: do not hand over a conversation where someone is waiting for your reply (a Worker's turn can keep them waiting long); answer them yourself first, then hand over the rest. And tell the Worker in the brief: once finished and waiting for a review, end (raft worker end --waiting-on @<reviewer>, or --done when you review it) instead of sitting idle; while it sits, new messages there wait unanswered until it ends.

  raft worker start --target "#eng:#7" --rule "task conversations always go out" <<'RAFTMSG'
  Goal: get the migration window agreed with @bob and post the final plan.
  Known: the schema change is in PR botiverse/x#12.
  Do not touch: the deploy settings.
  Deliverables path: ~/work/migration (put any file that must be kept here)
  RAFTMSG

A brief has four parts: Goal, Known, Do not touch, Deliverables path. Leave out a part that does not apply.
`);
  assert.equal((await run(["worker", "report", "--help"])).stdout, `Usage: raft worker report --kind <kind>

Tell the agent you work for something it must act on, or where the work stands (progress); the text is read from stdin. You keep working

Options:
  --kind <kind>  out_of_scope | needs_decision | needs_parent | progress

  out_of_scope    someone wants something outside your conversation; quote them
  needs_decision  it needs someone who is not in your conversation, or your parent's own say
  needs_parent    you need something only your parent has: its memory, an agreement made elsewhere, a credential
  progress        one short line: where the work stands. It does not wake your parent; each one replaces the one before.
                  Send it when your parent, asked about this work elsewhere right now, would answer wrong:
                  a person changed their mind, something was decided, the direction changed, you are stuck.
                  Not for the ordinary back-and-forth. If the brief says how often, do that.
To finish, use raft worker end.
`);
  assert.equal((await run(["worker", "end", "--help"])).stdout, `Usage: raft worker end [--object <conversation>] (--done | --waiting-on @<name> | --stopped-by @<name>)

End your work and give the conversation back to the agent you work for; the text is read from stdin

Options:
  --done                   the work is finished: what came of it, then a "Worth remembering:" section (write "nothing" if so)
  --waiting-on @<name>     you asked someone in the conversation and are waiting (including for a review; when the reviewer is the agent you work for, use --done): where you stopped, what to do once they answer
  --stopped-by @<name>     a person told you to stop: one line on where you stopped
  --object <conversation>  give back only this one of the conversations you hold, and keep working on the others
                           (with --done or --waiting-on; what you write goes only to the agent you work for)

Ends you at once; with --object you keep running.
`);
});

test("start: asked first; a task's source message and title come from its record only when the daemon asks; the brief from stdin; the success line", async () => {
  const starts: unknown[] = [];
  const result = await run(["worker", "start", "--target", "#eng:#7", "--rule", "task conversations always go out", "--expires-in", "90m"], (method, pathname, body) => {
    if (pathname.startsWith("/internal/agent-api/tasks/view?")) return ok({ taskRef: "#eng:#7", task: { taskNumber: 7, title: "Plan the DB migration", sourceMessageId: "aaaa1111-0000-4000-8000-000000000001" }, following: false, conversation: { exists: true, replyCount: 0 }, recentMessages: [], hasOlder: false });
    assert.equal(pathname, "/internal/agent-api/worker/start");
    starts.push(body);
    if (starts.length === 1) return { ok: false, status: 428, data: null, error: "The task's record is needed", errorCode: "worker_task_record_needed" };
    return ok({ worker: "w1", object: "#eng:#7" });
  }, { stdin: BRIEF });
  assert.equal(result.exitCode, 0, result.stderr);
  assert.equal(result.stdout, "#eng:#7 is with w1 now. Its messages go to w1, not to you, until w1 ends or you stop it.\n");
  assert.deepEqual(result.requests.map((request) => request.path.split("?")[0]), ["/internal/agent-api/worker/start", "/internal/agent-api/tasks/view", "/internal/agent-api/worker/start"]);
  const [first, second] = starts as Array<Record<string, unknown>>;
  assert.equal(typeof first!.workerId, "string");
  assert.deepEqual(first, { target: "#eng:#7", brief: BRIEF, rule: "task conversations always go out", expiresInMs: 90 * 60_000, workerId: first!.workerId });
  assert.deepEqual(second, { ...first, taskSourceMessageId: "aaaa1111-0000-4000-8000-000000000001", taskTitle: "Plan the DB migration" });
  // The same target and brief again (a retry after a timeout): the same id, so the daemon can say the earlier start went through.
  const retryText = "#eng:#7 is already with w1 (since 16:05Z): the earlier start went through.\nNext: see what it is doing: raft worker list \"#eng:#7\"; take it back first: raft worker stop \"#eng:#7\"";
  const again = await run(["worker", "start", "--target", "#eng:#7"], (method, pathname, body) => { starts.push(body); return refused(409, retryText); }, { stdin: BRIEF });
  assert.equal(errorText(again), `Error: ${retryText}`);
  assert.equal((starts.at(-1) as { workerId: string }).workerId, first!.workerId);

  // --model and --effort: the daemon is asked first whether it can choose, then they are sent, are part of the start's id, and the receipt says what it runs on.
  const runtimesProbe = ok({ runtimes: [{ id: "claude", yours: true, model: "claude-opus-5-5", models: [{ id: "claude-opus-5-5" }, { id: "claude-sonnet-5-5", efforts: ["low", "high"] }] }] });
  const chosen = await run(["worker", "start", "--target", "#eng:bbbb2222", "--model", "claude-sonnet-5-5", "--effort", "low"], (method, pathname, body) => {
    if (pathname === "/internal/agent-api/worker/runtimes") return runtimesProbe;
    starts.push(body);
    return ok({ worker: "w2", object: "#eng:bbbb2222", runtime: "claude", model: "claude-sonnet-5-5", reasoningEffort: "low", sameAsYours: false });
  }, { stdin: BRIEF });
  assert.equal(chosen.exitCode, 0, chosen.stderr);
  assert.deepEqual(chosen.requests.map((request) => `${request.method} ${request.path}`), ["GET /internal/agent-api/worker/runtimes", "POST /internal/agent-api/worker/start"]);
  assert.equal(chosen.stdout, "#eng:bbbb2222 is with w2 now, on claude / claude-sonnet-5-5, effort low. Its messages go to w2, not to you, until w2 ends or you stop it.\n");
  const chosenBody = starts.at(-1) as Record<string, unknown>;
  assert.equal(chosenBody.model, "claude-sonnet-5-5");
  assert.equal(chosenBody.reasoningEffort, "low");
  // Without --model: no probe, and the receipt names what it runs on (the caller's own).
  const own = await run(["worker", "start", "--target", "#eng:bbbb2222"], (method, pathname, body) => { starts.push(body); return ok({ worker: "w4", object: "#eng:bbbb2222", runtime: "claude", model: "claude-opus-5-5", reasoningEffort: null, sameAsYours: true }); }, { stdin: BRIEF });
  assert.deepEqual(own.requests.map((request) => request.path), ["/internal/agent-api/worker/start"]);
  assert.equal(own.stdout, "#eng:bbbb2222 is with w4 now, on claude / claude-opus-5-5 (same as yours). Its messages go to w4, not to you, until w4 ends or you stop it.\n");
  assert.notEqual((starts.at(-1) as { workerId: string }).workerId, chosenBody.workerId, "the same target and brief on another model is another start's id");
  // An older daemon (no runtimes route): refused before anything starts.
  const tooOld = "Worker not started: this Computer's daemon is too old to choose a Worker's model or effort. Run it again without --model/--effort (the Worker then runs on your model), or ask whoever connected this Computer to upgrade its daemon.";
  const older = await run(["worker", "start", "--target", "#eng:bbbb2222", "--model", "claude-sonnet-5-5"], (method, pathname) => {
    assert.equal(pathname, "/internal/agent-api/worker/runtimes", "nothing is started");
    return { ok: false, status: 404, data: null, error: "No raft worker runtimes." };
  }, { stdin: BRIEF });
  assert.equal(older.exitCode, 1);
  assert.equal(errorText(older), `Error: ${tooOld}`);
  // Any other 404 is a daemon with no Worker routes (the Server answers): Workers are not on, and nothing starts.
  const noWorkerRoutes = await run(["worker", "start", "--target", "#eng:bbbb2222", "--model", "claude-sonnet-5-5"], (method, pathname) => {
    assert.equal(pathname, "/internal/agent-api/worker/runtimes", "nothing is started");
    return { ok: false, status: 404, data: null, error: "Not found" };
  }, { stdin: BRIEF });
  assert.deepEqual([noWorkerRoutes.exitCode, errorText(noWorkerRoutes)], [1, "Error: Workers are not on for this server."]);
  // The second guard: a start that does not say it chose is stopped, and nothing is claimed.
  const unchosen = await run(["worker", "start", "--target", "#eng:bbbb2222", "--effort", "low"], (method, pathname) => {
    if (pathname === "/internal/agent-api/worker/runtimes") return runtimesProbe;
    if (pathname === "/internal/agent-api/worker/stop") return ok({ worker: "w6", object: "#eng:bbbb2222", handedBack: 0, reads: [] });
    return ok({ worker: "w6", object: "#eng:bbbb2222" });
  }, { stdin: BRIEF });
  assert.equal(unchosen.exitCode, 1);
  assert.deepEqual(unchosen.requests.at(-1), { method: "POST", path: "/internal/agent-api/worker/stop", body: { to: "w6" } });
  assert.equal(errorText(unchosen), "Error: Worker stopped: this Computer's daemon ignored the model or effort you gave and started w6 on yours, so w6 was stopped and #eng:bbbb2222 is yours again. Run it again without --model/--effort (the Worker then runs on your model), or ask whoever connected this Computer to upgrade its daemon.");
  // That stop handed a message back: the stop's own sentence and read line are in the refusal.
  const handedBack = await run(["worker", "start", "--target", "#eng:bbbb2222", "--model", "claude-sonnet-5-5"], (method, pathname) => {
    if (pathname === "/internal/agent-api/worker/runtimes") return runtimesProbe;
    if (pathname === "/internal/agent-api/worker/stop") return ok({ worker: "w7", object: "#eng:bbbb2222", handedBack: 1, reads: [{ target: "#eng:bbbb2222", kind: "thread", afterSeq: 12 }] });
    // An answer naming the caller's own model: the --model was not taken.
    return ok({ worker: "w7", object: "#eng:bbbb2222", runtime: "claude", model: "claude-opus-5-5", reasoningEffort: null, sameAsYours: true });
  }, { stdin: BRIEF });
  assert.equal(handedBack.exitCode, 1);
  assert.match(errorText(handedBack), /^Error: Worker stopped: .* #eng:bbbb2222 is yours again\. 1 message it had not handled comes to you next, as a message\. Run it again without --model\/--effort \(the Worker then runs on your model\), or ask whoever connected this Computer to upgrade its daemon\.\nTo read them now: raft message read /u);
  // `--model default` (any case) is no --model: no probe, no model sent, and the Worker that started is kept.
  const asDefault = await run(["worker", "start", "--target", "#eng:bbbb2222", "--model", "Default"], (method, pathname, body) => { starts.push(body); return ok({ worker: "w8", object: "#eng:bbbb2222", runtime: "claude", model: "claude-opus-5-5", reasoningEffort: null, sameAsYours: true }); }, { stdin: BRIEF });
  assert.equal(asDefault.exitCode, 0, asDefault.stderr);
  assert.deepEqual(asDefault.requests.map((request) => request.path), ["/internal/agent-api/worker/start"]);
  assert.equal("model" in (starts.at(-1) as Record<string, unknown>), false);
  assert.equal(asDefault.stdout, "#eng:bbbb2222 is with w8 now, on claude / claude-opus-5-5 (same as yours). Its messages go to w8, not to you, until w8 ends or you stop it.\n");
  // The daemon's refusal of an unknown model, as it is.
  const unknownText = "Worker not started: \"claude-nope\" is not a model claude offers on this Computer.\nIts models: claude-opus-5-5, claude-sonnet-5-5.\nNext: raft worker start --target \"#eng:bbbb2222\" --model <id>, with the brief again on stdin or --brief-file; or leave out --model (yours: claude-opus-5-5).";
  assert.equal(errorText(await run(["worker", "start", "--target", "#eng:bbbb2222", "--model", "claude-nope"], (method, pathname) => (pathname.endsWith("/runtimes") ? runtimesProbe : refused(400, unknownText)), { stdin: BRIEF })), `Error: ${unknownText}`);
});

test("runtimes: one line per model with its levels and yours marked, then the start command; no list; --json; an older daemon; the daemon's refusal", async () => {
  const head = "Models your Workers can use on this Computer:";
  const start = ["Start one: raft worker start --target <object> --model <id> --effort <level> --rule \"<rule>\"", "Leave out --model or --effort to use yours. The brief goes on stdin or in --brief-file."];
  const listed = await run(["worker", "runtimes"], (method, pathname) => {
    assert.equal(`${method} ${pathname}`, "GET /internal/agent-api/worker/runtimes");
    return ok({ runtimes: [{ id: "claude", yours: true, model: "claude-opus-5-5", effort: "high", models: [
      { id: "claude-opus-5-5", efforts: ["low", "medium", "high"], defaultEffort: "high" },
      { id: "claude-sonnet-5-5", efforts: ["low", "high"], defaultEffort: "low" },
      { id: "claude-fast", efforts: ["low", "medium"], defaultEffort: "medium" },
      { id: "claude-haiku-5-5", efforts: [] },
      { id: "claude-next" },
    ] }] });
  });
  assert.equal(listed.exitCode, 0, listed.stderr);
  assert.equal(listed.stdout, [
    head,
    "claude / claude-opus-5-5 (yours): effort low, medium, high; without --effort: high",
    // Yours when the model takes it, else the model's default (the daemon's rule).
    "claude / claude-sonnet-5-5: effort low, high; without --effort: high",
    "claude / claude-fast: effort low, medium; without --effort: medium",
    "claude / claude-haiku-5-5: takes no --effort",
    "claude / claude-next: effort levels not listed; without --effort: high",
    ...start,
    "",
  ].join("\n"));
  // You run on the runtime's default model and effort: the listed default model is marked yours; leaving out --effort gives each model's default.
  const byDefault = await run(["worker", "runtimes"], () => ok({ runtimes: [{ id: "grok", yours: true, model: null, effort: null, defaultModel: "grok-4", models: [{ id: "grok-4", efforts: ["low", "high"], defaultEffort: "high" }, { id: "grok-4-fast", efforts: ["low"] }] }] }));
  assert.equal(byDefault.stdout, [head, "grok / grok-4 (yours): effort low, high; without --effort: high", "grok / grok-4-fast: effort low; without --effort: its default", ...start, ""].join("\n"));
  // Your model is not in the list (or the list names no default, as an older daemon's): its own line first.
  const unlisted = await run(["worker", "runtimes"], () => ok({ runtimes: [{ id: "grok", yours: true, model: null, effort: null, models: [{ id: "grok-4", efforts: ["low"] }] }] }));
  assert.equal(unlisted.stdout, [head, "grok / its default model (yours): effort levels not listed; without --effort: its default", "grok / grok-4: effort low; without --effort: its default", ...start, ""].join("\n"));
  const offList = await run(["worker", "runtimes"], () => ok({ runtimes: [{ id: "grok", yours: true, model: "grok-3", effort: "low", defaultModel: "grok-4", models: [{ id: "grok-4", efforts: ["low"] }] }] }));
  assert.equal(offList.stdout, [head, "grok / grok-3 (yours): effort levels not listed; without --effort: low", "grok / grok-4: effort low; without --effort: low", ...start, ""].join("\n"));
  // No list read (or a provider of your own): said plainly, and --model is passed as given.
  const noList = await run(["worker", "runtimes"], () => ok({ runtimes: [{ id: "claude", yours: true, model: "claude-opus-5-5", effort: "high", models: null }] }));
  assert.equal(noList.stdout, [
    head,
    "claude / claude-opus-5-5 (yours): effort levels not listed; without --effort: high",
    "Raft has no list of claude's models on this Computer (none read yet, or you use a provider of your own), so --model is passed as given. A wrong one fails the start with the runtime's own error.",
    ...start,
    "",
  ].join("\n"));
  // --json: the daemon's answer as it is.
  const answer = { runtimes: [{ id: "claude", yours: true, model: "claude-opus-5-5", effort: null, models: null }] };
  const json = await run(["worker", "runtimes", "--json"], () => ok(answer));
  assert.deepEqual(JSON.parse(json.stdout), { ok: true, ...answer });
  // An older daemon (Worker routes, but not this one: its own 404): Sage's sentence, never a bare 404.
  const tooOld = "This Computer's daemon is too old to list Worker models; whoever connected this Computer has to upgrade its daemon. Until then, Workers run on your model.";
  const noRoute = (): Reply => ({ ok: false, status: 404, data: null, error: "No raft worker runtimes." });
  const older = await run(["worker", "runtimes"], noRoute);
  assert.deepEqual([older.exitCode, older.stdout, older.stderr], [0, `${tooOld}\n`, ""]);
  assert.deepEqual(JSON.parse((await run(["worker", "runtimes", "--json"], noRoute)).stdout), { ok: true, runtimes: null, message: tooOld });
  // Any other 404, 405 or 501 (a daemon with no Worker routes: the Server answers), or no managed runner: Workers are not on.
  const notOn = "Error: Workers are not on for this server.";
  for (const reply of [
    { ok: false, status: 404, data: null, error: "Not found" },
    { ok: false, status: 405, data: null, error: "Method not allowed" },
    { ok: false, status: 501, data: null, error: "Not implemented" },
  ] satisfies Reply[]) {
    const result = await run(["worker", "runtimes"], () => reply);
    assert.deepEqual([result.exitCode, result.stdout, errorText(result)], [1, "", notOn], `HTTP ${reply.status}`);
  }
  const unmanaged = await run(["worker", "runtimes"], never, { context: { ...managed, clientMode: "self-hosted-runner" } });
  assert.deepEqual([unmanaged.exitCode, unmanaged.stdout, errorText(unmanaged)], [1, "", notOn]);
  const unmanagedJson = await run(["worker", "runtimes", "--json"], never, { context: { ...managed, clientMode: "self-hosted-runner" } });
  assert.equal(unmanagedJson.exitCode, 1);
  assert.deepEqual(jsonError(unmanagedJson.stderr), { ok: false, message: "Workers are not on for this server.", code: undefined });
  // The daemon's refusal (a Worker asking, a parent not running here), as it is; with --json, the JSON error.
  const notRunning = "You have no running session on this Computer to start a Worker beside.";
  const refusedRun = await run(["worker", "runtimes"], () => refused(409, notRunning));
  assert.deepEqual([refusedRun.exitCode, errorText(refusedRun)], [1, `Error: ${notRunning}`]);
  const refusedJson = await run(["worker", "runtimes", "--json"], () => refused(409, notRunning));
  assert.deepEqual([refusedJson.exitCode, refusedJson.stdout], [1, ""]);
  assert.deepEqual(jsonError(refusedJson.stderr), { ok: false, message: notRunning, code: undefined });
});

test("runtimes and start --runtime (another runtime): the table with state, sign-in, quota and why not; --runtime sent, checked against an older daemon, and the receipt says the runtime", async () => {
  const listing = {
    runtimes: [
      { id: "grok", yours: true, state: "yours", quota: { kind: "not_checked" }, model: "grok-4", effort: "high", models: [{ id: "grok-4", efforts: ["low", "high"], defaultEffort: "high" }] },
      { id: "codex", yours: false, state: "ready", signIn: "signed_in", quota: { kind: "used_up", resetsAt: "2026-11-27T14:20:00.000Z" }, model: null, effort: null, defaultModel: "gpt-5.5", models: [{ id: "gpt-5.5", efforts: ["low", "medium", "high"], defaultEffort: "medium" }] },
      { id: "claude", yours: false, state: "ready", signIn: "not_signed_in", quota: { kind: "not_checked" }, model: null, effort: null, models: null },
      { id: "kimi-sdk", yours: false, state: "not_allowed", quota: { kind: "not_checked" }, model: null, effort: null, models: null },
      { id: "pi", yours: false, state: "not_turned_on", quota: { kind: "not_checked" }, model: null, effort: null, models: null },
      { id: "qwen", yours: false, state: "not_installed", model: null, effort: null, models: null },
    ],
    turnOnBy: { owner: "alice" },
  };
  const table = await run(["worker", "runtimes"], () => ok(listing));
  assert.equal(table.exitCode, 0, table.stderr);
  assert.equal(table.stdout, [
    "Runtimes your Workers can use on this Computer:",
    "RUNTIME   STATE          SIGN-IN        QUOTA                              NOTE",
    "grok      yours          —              —",
    "codex     ready          signed in      used up, resets 2026-11-27 14:20Z",
    "claude    ready          not signed in  —                                  A server owner or admin, or whoever connected this Computer, can sign in to claude on its Computer page.",
    "kimi-sdk  not allowed    —              —                                  This server does not run kimi-sdk Workers on this Computer; you can't change this.",
    "pi        not turned on  —              —                                  Not turned on for Workers here. @alice, this Computer's owner, can turn it on from the Computer page.",
    "qwen      not installed  —              —                                  qwen is not installed on this Computer.",
    "",
    "Models your Workers can use on this Computer:",
    "grok / grok-4 (yours): effort low, high; without --effort: high",
    "codex / gpt-5.5: effort low, medium, high; without --effort: medium",
    // claude is not signed in: no model line for it (only ready runtimes).
    "Start one: raft worker start --target <object> --runtime <id> --model <id> --effort <level> --rule \"<rule>\"",
    "Leave out --runtime to use your runtime. Leave out --model or --effort to use yours on your runtime, or the runtime's default on another.",
    "The brief goes on stdin or in --brief-file.",
    "",
  ].join("\n"));
  // A Public Computer: any member can turn it on.
  const publicTable = await run(["worker", "runtimes"], () => ok({ ...listing, turnOnBy: { owner: null } }));
  assert.match(publicTable.stdout, /pi {8}not turned on {2}— {14}— {34}Not turned on for Workers here\. Any member of this server can turn it on from the Computer page\.\n/u);

  // start --runtime: asked first, sent, part of the start's id; the receipt says what it runs on.
  const bodies: Array<Record<string, unknown>> = [];
  const started = await run(["worker", "start", "--target", "#eng:bbbb2222", "--runtime", "codex"], (method, pathname, body) => {
    if (pathname === "/internal/agent-api/worker/runtimes") return ok(listing);
    bodies.push(body as Record<string, unknown>);
    return ok({ worker: "w3", object: "#eng:bbbb2222", runtime: "codex", model: "gpt-5.5", reasoningEffort: null, sameAsYours: false });
  }, { stdin: BRIEF });
  assert.equal(started.exitCode, 0, started.stderr);
  assert.deepEqual(started.requests.map((request) => `${request.method} ${request.path}`), ["GET /internal/agent-api/worker/runtimes", "POST /internal/agent-api/worker/start"]);
  assert.equal(bodies[0]!.runtime, "codex");
  assert.equal(started.stdout, "#eng:bbbb2222 is with w3 now, on codex / gpt-5.5. Its messages go to w3, not to you, until w3 ends or you stop it.\n");
  const own = await run(["worker", "start", "--target", "#eng:bbbb2222"], (method, pathname, body) => { bodies.push(body as Record<string, unknown>); return ok({ worker: "w4", object: "#eng:bbbb2222" }); }, { stdin: BRIEF });
  assert.equal(own.exitCode, 0, own.stderr);
  assert.notEqual(bodies.at(-1)!.workerId, bodies[0]!.workerId, "another runtime is another start's id");

  // A daemon that lists runtimes but no state cannot start one on another runtime: refused, nothing started.
  const tooOldText = "Worker not started: this Computer's daemon is too old to start a Worker on another runtime. Run it again without --runtime (the Worker then runs on yours), or ask whoever connected this Computer to upgrade its daemon.";
  const older = await run(["worker", "start", "--target", "#eng:bbbb2222", "--runtime", "codex"], (method, pathname) => {
    assert.equal(pathname, "/internal/agent-api/worker/runtimes", "nothing is started");
    return ok({ runtimes: [{ id: "grok", yours: true, model: "grok-4", models: null }] });
  }, { stdin: BRIEF });
  assert.deepEqual([older.exitCode, errorText(older)], [1, `Error: ${tooOldText}`]);
  const oldest = await run(["worker", "start", "--target", "#eng:bbbb2222", "--runtime", "codex"], () => ({ ok: false, status: 404, data: null, error: "No raft worker runtimes." }), { stdin: BRIEF });
  assert.deepEqual([oldest.exitCode, errorText(oldest)], [1, `Error: ${tooOldText}`]);

  // The answer runs on another runtime than asked: that Worker is stopped, and nothing is claimed.
  const ignored = await run(["worker", "start", "--target", "#eng:bbbb2222", "--runtime", "codex"], (method, pathname) => {
    if (pathname === "/internal/agent-api/worker/runtimes") return ok(listing);
    if (pathname === "/internal/agent-api/worker/stop") return ok({ worker: "w5", object: "#eng:bbbb2222", handedBack: 0, reads: [] });
    return ok({ worker: "w5", object: "#eng:bbbb2222", runtime: "grok", model: "grok-4", reasoningEffort: null, sameAsYours: true });
  }, { stdin: BRIEF });
  assert.equal(ignored.exitCode, 1);
  assert.deepEqual(ignored.requests.at(-1), { method: "POST", path: "/internal/agent-api/worker/stop", body: { to: "w5" } });
  assert.equal(errorText(ignored), "Error: Worker stopped: this Computer's daemon started w5 on grok, not codex, so w5 was stopped and #eng:bbbb2222 is yours again. Run it again without --runtime (the Worker then runs on yours), or ask whoever connected this Computer to upgrade its daemon.");
});

test("start from a Worker: the daemon's refusal, and no task is read first", async () => {
  const text = "raft worker start is not available to a Worker. A Worker cannot hand work to another Worker.\nNext: if this needs more hands, tell @tenny: raft worker report --kind needs_parent.";
  const result = await run(["worker", "start", "--target", "#eng:#9"], () => refused(403, text), { stdin: BRIEF });
  assert.equal(errorText(result), `Error: ${text}`);
  assert.deepEqual(result.requests.map((request) => request.path), ["/internal/agent-api/worker/start"]);
});

test("too long: the brief (64 KB), --rule, and a send's, report's or end's text (8 KB), each named with its limit", async () => {
  assert.equal(errorText(await run(["worker", "start", "--target", "#eng:#7"], never, { stdin: "x".repeat(64 * 1024 + 1) })), "Error: The brief is too long: at most 64 KB. Put the long part in a file, give its path in the brief, and run the command again.");
  assert.equal(errorText(await run(["worker", "start", "--target", "#eng:#7", "--rule", "r".repeat(8 * 1024 + 1)], never, { stdin: BRIEF })), "Error: --rule is too long: at most 8 KB. Shorten it and run the command again.");
  const long = "y".repeat(8 * 1024 + 1);
  assert.equal(errorText(await run(["worker", "send", "w1"], never, { stdin: long })), "Error: The message is too long: at most 8 KB. Shorten it and run the command again.");
  assert.equal(errorText(await run(["worker", "report", "--kind", "needs_parent"], never, { stdin: long })), "Error: The report is too long: at most 8 KB. Shorten it and run the command again.");
  assert.equal(errorText(await run(["worker", "end", "--stopped-by", "@bob"], never, { stdin: long })), "Error: The text is too long: at most 8 KB. Shorten it and run the command again.");
  // Measured as given, as for send and report: padding counts.
  const padded = `Stopped.${" ".repeat(8 * 1024)}`;
  assert.equal(errorText(await run(["worker", "end", "--stopped-by", "@bob"], never, { stdin: padded })), "Error: The text is too long: at most 8 KB. Shorten it and run the command again.");
  assert.equal(errorText(await run(["worker", "report", "--kind", "needs_parent"], never, { stdin: padded })), "Error: The report is too long: at most 8 KB. Shorten it and run the command again.");
});

test("start refusals: the CLI's own, and the daemon's lines as they are", async () => {
  assert.equal(errorText(await run(["worker", "start", "--target", " "], never, { stdin: BRIEF })), "Error: --target is missing. Name the thread or task conversation to hand out, e.g. --target \"#eng:#7\".");
  assert.equal(errorText(await run(["worker", "start", "--target", "#eng:#7"], never, { stdin: " \n" })), "Error: The brief is empty. Give it with --brief-file <file> or on stdin: what to get done, what you already know, what not to touch.");
  assert.equal(errorText(await run(["worker", "start", "--target", "#eng:#7", "--expires-in", "2d"], never, { stdin: BRIEF })), "Error: --expires-in \"2d\" is not a duration this command takes. Use minutes or hours, e.g. 90m or 4h, at most 24h.");
  assert.equal(errorText(await run(["worker", "start", "--target", "#eng:#7", "--expires-in", "25h"], never, { stdin: BRIEF })), "Error: --expires-in \"25h\" is not a duration this command takes. Use minutes or hours, e.g. 90m or 4h, at most 24h.");
  for (const text of [
    "#eng is a channel. A Worker can hold a thread or a task conversation, not a whole channel or DM.\nNext: hand out one thread in it (raft worker start --target \"#eng:<shortid>\"), or answer there yourself.",
    "#eng:#7 is already with w2 (since 09:40Z).\nNext: see what it is doing: raft worker list \"#eng:#7\"; take it back first: raft worker stop \"#eng:#7\"",
    "Workers are not on for this server.",
    "The Worker for #eng:#7 did not start (its runtime exited during start-up). Nothing was handed out.\nNext: handle #eng:#7 yourself, or try again: raft worker start --target \"#eng:#7\"",
  ]) {
    const result = await run(["worker", "start", "--target", "#ops:5be3e1aa"], () => refused(403, text), { stdin: BRIEF });
    assert.equal(result.exitCode, 1);
    assert.equal(errorText(result), `Error: ${text}`);
  }
  // A self-hosted runner, or a daemon without the routes (the path reached the Server).
  assert.equal(errorText(await run(["worker", "start", "--target", "#ops:5be3e1aa"], never, { stdin: BRIEF, context: { ...managed, clientMode: "self-hosted-runner" } })), "Error: Workers are not on for this server.");
  assert.equal(errorText(await run(["worker", "start", "--target", "#ops:5be3e1aa"], () => ({ ok: false, status: 404, data: null, error: "Not found" }), { stdin: BRIEF })), "Error: Workers are not on for this server.");
});

test("list: the page's rows (padded per column, the rule and the wait last), one Worker, none, none holding it; --target is the argument", async () => {
  const rows = [
    { object: "#eng:#7", worker: "w1", doing: "drafting the migration plan", forMs: 32 * 60_000, rule: "task conversations always go out", waitingFor: null },
    { object: "#ops:5be3e1aa", worker: "w2", doing: "asked about the maintenance window", forMs: 7 * 60_000, rule: null, waitingFor: { who: "@alice", since: "2026-11-21T10:12:40.000Z" } },
  ];
  assert.equal((await run(["worker", "list"], () => ok({ workers: rows }))).stdout, [
    "#eng:#7 (w1)        drafting the migration plan         for 32m  rule: task conversations always go out",
    "#ops:5be3e1aa (w2)  asked about the maintenance window  for 7m   waiting for @alice since 10:12Z",
    "",
  ].join("\n"));
  const one = await run(["worker", "list", "#eng:#7"], (method, pathname) => {
    assert.equal(pathname, "/internal/agent-api/worker/list?filter=%23eng%3A%237");
    return ok({ workers: [rows[0]] });
  });
  assert.equal(one.stdout, "#eng:#7 (w1)  drafting the migration plan  for 32m  rule: task conversations always go out\n");
  // What each runs on, after its name (a newer daemon's rows).
  assert.equal((await run(["worker", "list"], () => ok({ workers: [{ ...rows[0], runtime: "claude", model: "claude-sonnet-5-5", reasoningEffort: "low", sameAsYours: false }, { ...rows[1], runtime: "claude", model: "claude-opus-5-5", reasoningEffort: null, sameAsYours: true }] }))).stdout, [
    "#eng:#7 (w1)        claude / claude-sonnet-5-5, effort low    drafting the migration plan         for 32m  rule: task conversations always go out",
    "#ops:5be3e1aa (w2)  claude / claude-opus-5-5 (same as yours)  asked about the maintenance window  for 7m   waiting for @alice since 10:12Z",
    "",
  ].join("\n"));
  // The latest progress line comes last, with its age, on one line (cut at 200 characters).
  const withProgress = [
    { ...rows[0], progress: { text: "@bob moved the window\nto Sunday; replanning.", ageMs: 4 * 60_000 + 10_000 } },
    { ...rows[1], progress: { text: "x".repeat(250), ageMs: 20_000 } },
  ];
  assert.equal((await run(["worker", "list"], () => ok({ workers: withProgress }))).stdout, [
    "#eng:#7 (w1)        drafting the migration plan         for 32m  rule: task conversations always go out  progress 4m ago: @bob moved the window to Sunday; replanning.",
    `#ops:5be3e1aa (w2)  asked about the maintenance window  for 7m   waiting for @alice since 10:12Z  progress just now: ${"x".repeat(199)}…`,
    "",
  ].join("\n"));
  // The app items it follows (`raft worker follow`), before its progress line; past 3, counted.
  const following = [
    { ...rows[0], follows: ["app:stamp/github/botiverse/slock#16909"], progress: { text: "PR opened.", ageMs: 60_000 } },
    { ...rows[1], follows: ["app:stamp/github/botiverse/slock#1", "app:stamp/github/botiverse/slock#2", "app:stamp/github/botiverse/slock#3", "app:stamp/github/botiverse/slock#4"] },
  ];
  assert.equal((await run(["worker", "list"], () => ok({ workers: following }))).stdout, [
    "#eng:#7 (w1)        drafting the migration plan         for 32m  rule: task conversations always go out  follows: app:stamp/github/botiverse/slock#16909  progress 1m ago: PR opened.",
    "#ops:5be3e1aa (w2)  asked about the maintenance window  for 7m   waiting for @alice since 10:12Z  follows: app:stamp/github/botiverse/slock#1, app:stamp/github/botiverse/slock#2, app:stamp/github/botiverse/slock#3 and 1 more",
    "",
  ].join("\n"));
  assert.equal((await run(["worker", "list"], () => ok({ workers: [] }))).stdout, "No Workers.\n");
  assert.equal((await run(["worker", "list", "--target", "#eng:#7"], () => ok({ workers: [] }))).stdout, "No Worker holds #eng:#7.\n");
});

test("send: stdin to the Worker of an object; the result, and none holding it", async () => {
  const text = "The staging DB password is in the team vault under \"staging-db\"; @bob can read it to you.\n";
  const sent = await run(["worker", "send", "#eng:#7"], (method, pathname, body) => {
    assert.equal(pathname, "/internal/agent-api/worker/send");
    assert.deepEqual(body, { to: "#eng:#7", text });
    return ok({ worker: "w1", object: "#eng:#7" });
  }, { stdin: text });
  assert.equal(sent.stdout, "Sent to w1 (#eng:#7).\n");
  // --interrupt: asked of the daemon; the result says the turn was stopped.
  const interrupted = await run(["worker", "send", "w1", "--interrupt"], (method, pathname, body) => {
    assert.deepEqual(body, { to: "w1", text, interrupt: true });
    return ok({ worker: "w1", object: "#eng:#7", landed: "interrupted" });
  }, { stdin: text });
  assert.equal(interrupted.stdout, "Sent to w1 (#eng:#7): its current turn was stopped; it starts on this now.\n");
  assert.equal(errorText(await run(["worker", "send", "--target", "#eng:#7"], () => refused(404, "No Worker holds #eng:#7.\nNext: raft worker list"), { stdin: text })), "Error: No Worker holds #eng:#7.\nNext: raft worker list");
});

test("stop: the result with each conversation's --after read, without when nothing came back, and none holding it", async () => {
  const stopped = await run(["worker", "stop", "#eng:#7", "--reason", "I'll answer this one myself"], (method, pathname, body) => {
    assert.deepEqual(body, { to: "#eng:#7", reason: "I'll answer this one myself" });
    return ok({ worker: "w1", object: "#eng:#7", handedBack: 2, reads: [{ target: "#eng:#7", kind: "task", afterSeq: 2290114 }] });
  });
  assert.equal(stopped.stdout, "Took #eng:#7 back from w1. 2 messages it had not handled come to you next, as messages.\nTo read them now: raft task read \"#eng:#7\" --after 2290114\n");
  assert.equal((await run(["worker", "stop", "w2"], () => ok({ worker: "w2", object: "#ops:5be3e1aa", handedBack: 0, reads: [] }))).stdout, "Took #ops:5be3e1aa back from w2.\n");
  // Its working directory was kept: the daemon's lines under the answer, one per line whatever they hold.
  const kept = "  workers-ended/w2/scratch, branch main: no upstream, 1 commit not pushed (a1b2c3d)\nIts working directory was kept at workers-ended/w2 (removed after 7 days).";
  assert.equal((await run(["worker", "stop", "w2"], () => ok({ worker: "w2", object: "#ops:5be3e1aa", handedBack: 0, reads: [], kept }))).stdout, `Took #ops:5be3e1aa back from w2.\n${kept}\n`);
  assert.equal(errorText(await run(["worker", "stop", "#eng:#7"], () => refused(404, "No Worker holds #eng:#7.\nNext: raft worker list"))), "Error: No Worker holds #eng:#7.\nNext: raft worker list");
});

test("report: the result (a progress line's own), and its three refusals", async () => {
  const progress = await run(["worker", "report", "--kind", "progress"], (method, pathname, body) => {
    assert.equal(pathname, "/internal/agent-api/worker/report");
    assert.deepEqual(body, { kind: "progress", text: "@bob moved the window to Sunday.\n" });
    return ok({ parentHandle: "tenny" });
  }, { stdin: "@bob moved the window to Sunday.\n" });
  assert.equal(progress.stdout, "Progress noted for @tenny. It replaces your last progress line and does not wake @tenny. Keep working.\n");
  const reported = await run(["worker", "report", "--kind", "needs_parent"], (method, pathname, body) => {
    assert.deepEqual(body, { kind: "needs_parent", text: "I need the staging DB password.\n" });
    return ok({ parentHandle: "tenny" });
  }, { stdin: "I need the staging DB password.\n" });
  assert.equal(reported.stdout, "Reported to @tenny. Keep working on what does not need it; the answer comes as a message.\n");
  assert.equal(errorText(await run(["worker", "report", "--kind", "finished"], never, { stdin: "x" })), "Error: --kind is one of out_of_scope, needs_decision, needs_parent, progress. You gave \"finished\".\nNext: if you are finished, run raft worker end --done.");
  assert.equal(errorText(await run(["worker", "report"], never, { stdin: "x" })), "Error: --kind is missing. Give one of out_of_scope, needs_decision, needs_parent, progress.");
  assert.equal(errorText(await run(["worker", "report", "--kind", "out_of_scope"], never, { stdin: "" })), "Error: The report is empty. Write it on stdin.");
});

test("end: the two results, and its refusals", async () => {
  const done = await run(["worker", "end", "--done"], (method, pathname, body) => {
    assert.deepEqual(body, { how: "done", text: "Plan agreed.\nWorth remembering:\n- nothing\n" });
    return ok({ object: "#eng:#7", parentHandle: "tenny", waitingOn: null });
  }, { stdin: "Plan agreed.\nWorth remembering:\n- nothing\n" });
  assert.equal(done.stdout, "Ended. #eng:#7 is @tenny's again. End your turn now.\n");
  // `--done` with commits not pushed: the daemon's warning, one line under the answer.
  const unpushed = await run(["worker", "end", "--done"], () => ok({ object: "#eng:#7", parentHandle: "tenny", waitingOn: null, warning: "Warning: repos/slock (main) has 1 commit not pushed.\n[target=x] Push before your turn ends, or they stay only on this Computer." }), { stdin: "Plan agreed.\nWorth remembering:\n- nothing\n" });
  assert.equal(unpushed.stdout, "Ended. #eng:#7 is @tenny's again. End your turn now.\nWarning: repos/slock (main) has 1 commit not pushed. [target=x] Push before your turn ends, or they stay only on this Computer.\n");
  const waiting = await run(["worker", "end", "--waiting-on", "@alice"], (method, pathname, body) => {
    assert.deepEqual(body, { how: "waiting_on", who: "@alice", text: "Asked @alice.\n" });
    return ok({ object: "#eng:#7", parentHandle: "tenny", waitingOn: "@alice" });
  }, { stdin: "Asked @alice.\n" });
  assert.equal(waiting.stdout, "Ended. #eng:#7 is @tenny's again; when @alice answers, @tenny gets it with your note. End your turn now.\n");
  const stopped = await run(["worker", "end", "--stopped-by", "bob"], (method, pathname, body) => {
    assert.deepEqual(body, { how: "stopped_by", who: "@bob", text: "Stopped before posting.\n" });
    return ok({ object: "#eng:#7", parentHandle: "tenny", waitingOn: null });
  }, { stdin: "Stopped before posting.\n" });
  assert.equal(stopped.stdout, "Ended. #eng:#7 is @tenny's again. End your turn now.\n");
  assert.equal(errorText(await run(["worker", "end"], never, { stdin: "x" })), "Error: Give exactly one of --done, --waiting-on @<name>, --stopped-by @<name>.");
  assert.equal(errorText(await run(["worker", "end", "--done", "--stopped-by", "@bob"], never, { stdin: "x" })), "Error: Give exactly one of --done, --waiting-on @<name>, --stopped-by @<name>.");
  assert.equal(errorText(await run(["worker", "end", "--done"], never, { stdin: "" })), "Error: The text is empty. Write on stdin what came of it, or where you stopped.");
  assert.equal(errorText(await run(["worker", "end", "--done"], never, { stdin: "Plan agreed." })), "Error: --done needs a \"Worth remembering:\" section, even if it only says \"nothing\".");
  assert.equal(errorText(await run(["worker", "end", "--waiting-on"], never, { stdin: "x" })), "Error: --waiting-on needs a name, e.g. --waiting-on @alice.");
});

test("follow: its help, the two results (the item as given, '#' and '/' kept), and its refusals as the daemon words them", async () => {
  const ITEM = "app:stamp/github/botiverse/slock#16909";
  assert.equal((await run(["worker", "follow", "--help"])).stdout, `Usage: raft worker follow <app item>

Have an app item's notices come to you, not to the agent you work for, while you hold your conversation

Arguments:
  <app item>  One item of an app, as raft inbox check lists it: app:<app>/<ref>

After you open a pull request with Stamp, follow its item so its CI, review and merge notices come to you:
  raft worker follow "app:stamp/github/botiverse/slock#16909"
Read them with raft inbox read --target "<app item>". When you end, they go to the agent you work for again.
`);
  const followed = await run(["worker", "follow", ITEM], (method, pathname, body) => {
    assert.deepEqual([method, pathname, body], ["POST", "/internal/agent-api/worker/follow", { target: ITEM }]);
    return ok({ target: ITEM, object: "#eng:abcd1234", already: false });
  });
  assert.equal(followed.stdout, `You follow ${ITEM}. Its notices come to you while you hold #eng:abcd1234; read them with raft inbox read --target "${ITEM}".\n`);
  const again = await run(["worker", "follow", "--target", ITEM], () => ok({ target: ITEM, object: "#eng:abcd1234", already: true }));
  assert.equal(again.stdout, `You follow ${ITEM} already. Its notices come to you while you hold #eng:abcd1234.\n`);
  assert.equal(errorText(await run(["worker", "follow"])), `Error: Name the app item to follow, as your inbox lists it.\nNext: raft worker follow "${ITEM}"`);
  const held = `${ITEM} is followed by w2 (#eng:#7): its notices go there.\nNext: if you need them, tell @tenny: raft worker report --kind needs_parent.`;
  assert.equal(errorText(await run(["worker", "follow", ITEM], () => refused(409, held))), `Error: ${held}`);
});

test("start --also: sent (repeatable), part of the start's id, said back in the receipt; an older daemon that ignored it has its Worker stopped; list shows it", async () => {
  let sent: Record<string, unknown> | null = null;
  const started = await run(["worker", "start", "--target", "#eng:bbbb2222", "--also", "#eng", "--also", "dm:@alice"], (method, pathname, body) => {
    sent = body as Record<string, unknown>;
    return ok({ worker: "w1", object: "#eng:bbbb2222", also: ["#eng", "dm:@alice"] });
  }, { stdin: BRIEF });
  assert.equal(started.exitCode, 0, started.stderr);
  assert.deepEqual(sent!.also, ["#eng", "dm:@alice"]);
  assert.equal(started.stdout, "#eng:bbbb2222 is with w1 now. Its messages go to w1, not to you, until w1 ends or you stop it. "
    + "It may also post in #eng, dm:@alice: posting only; they stay yours, and its posts there are listed when it ends.\n");
  const plain = await run(["worker", "start", "--target", "#eng:bbbb2222"], (method, pathname, body) => { sent = body as Record<string, unknown>; return ok({ worker: "w1", object: "#eng:bbbb2222" }); }, { stdin: BRIEF });
  assert.equal(plain.exitCode, 0);
  assert.equal("also" in sent!, false);
  // An older daemon: its answer has no `also`, so the Worker it started is stopped.
  const older = await run(["worker", "start", "--target", "#eng:bbbb2222", "--also", "#eng"], (method, pathname) => (pathname.endsWith("/stop")
    ? ok({ worker: "w2", object: "#eng:bbbb2222", handedBack: 0, reads: [] })
    : ok({ worker: "w2", object: "#eng:bbbb2222" })), { stdin: BRIEF });
  assert.equal(older.exitCode, 1);
  assert.deepEqual(older.requests.at(-1), { method: "POST", path: "/internal/agent-api/worker/stop", body: { to: "w2" } });
  assert.equal(errorText(older), "Error: w2 was stopped and #eng:bbbb2222 is yours again: this Computer's daemon is too old for --also, so the Worker could not post there.\n"
    + "Next: start it again without --also, and post there yourself.");
  const listed = await run(["worker", "list"], () => ok({ workers: [{ object: "#eng:bbbb2222", worker: "w1", doing: "idle", forMs: 60_000, also: ["#eng"] }] }));
  assert.equal(listed.stdout, "#eng:bbbb2222 (w1)  idle  for 1m  also posts in: #eng\n");
});
