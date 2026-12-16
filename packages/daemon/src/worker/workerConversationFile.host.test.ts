// #22 part 6b: a Worker's RAFT_CONVERSATION_FILE. Every Worker's runtime has
// the variable from its launch; the daemon rewrites the file (in the Worker's
// state dir, atomically) whenever what it holds in full changes: its only full
// holding, or empty for none or several. Stamp (Edgar's rules) reads it at
// `stamp pr create`, and once the variable is set the file alone decides.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { SERVER_CAPABILITY_WORKER_HOLDINGS_V1, type AgentMessage } from "@botiverse/raft-shared";
import { setAgentProxyWorkerScope } from "../agentCredentialProxy";
import { writeAgentStateText } from "../agentStateFiles";
import { RAFT_CONVERSATION_ENV, RAFT_CONVERSATION_FILE_ENV } from "../drivers/cliTransport";
import { until } from "../testing/oarAgentHostHarness";
import { fixture, type Fixture, inThread, proxyCall, parseName, SOURCE, task7, worker } from "../testing/workerHost.fixture";
import { workerConversationFile, workerConversationFileText, workerStateDir, WORKER_CONVERSATION_FILE_MAX_BYTES } from "./workerIdentity";
import { WorkerHost } from "./workerHost";
import { workerProxyScopeProvider } from "./workerProxyScopeProvider";

const THREAD_B = "#general:bbbb0001";

/** A Worker host whose server reads holdings, scoping the proxy. */
function capableHost(f: Fixture): WorkerHost {
  const workers = new WorkerHost({ ...f.deps, serverCapabilities: () => [SERVER_CAPABILITY_WORKER_HOLDINGS_V1] });
  setAgentProxyWorkerScope(workerProxyScopeProvider(workers));
  return workers;
}

const fileOf = (f: Fixture, name = "w1") => workerConversationFile(f.deps.dataDir, "agent-1", parseName(name));
const read = (f: Fixture, name = "w1") => readFileSync(fileOf(f, name), "utf8");
/** Nothing but the file and its `cli-state` in the state dir: no temp file left behind. */
const leftovers = (f: Fixture, name = "w1") => readdirSync(path.dirname(fileOf(f, name))).filter((entry) => entry !== "conversation" && entry !== "cli-state");
const call = (f: Fixture, verb: string, body: Record<string, unknown>) => proxyCall(f, f.parentLaunch.token, "POST", `/internal/agent-api/worker/${verb}`, body);

test("its content: the only full holding's address and a newline, else empty; never a name an app can't take, never past 1 KiB", () => {
  assert.equal(workerConversationFileText(["#general:#7"]), "#general:#7\n");
  assert.equal(workerConversationFileText(["dm:@richard:3f4b1fd4"]), "dm:@richard:3f4b1fd4\n");
  assert.equal(workerConversationFileText([]), "");
  assert.equal(workerConversationFileText(["#general:#7", THREAD_B]), "", "several: none (Stamp needs --conversation)");
  assert.equal(workerConversationFileText(["lounge:@otter:3f4b1fd4"]), "", "as RAFT_CONVERSATION: `#` and `dm:@` only");
  assert.equal(workerConversationFileText([`#${"a".repeat(WORKER_CONVERSATION_FILE_MAX_BYTES)}`]), "");
});

test("the file across a Worker's life: start, delegate, undelegate, end --object; the variable from its launch, beside today's RAFT_CONVERSATION; written atomically; gone at its end", async () => {
  const f = await fixture();
  const workers = capableHost(f);
  try {
    await workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: task7 });
    await until(() => workers.listWorkers("agent-1")[0]?.state === "running", "it runs");
    // Its launch: the variable, in its private state dir (never its working directory), and today's variable too.
    const env = f.workerLaunches.at(-1)!.env;
    assert.equal(env[RAFT_CONVERSATION_FILE_ENV], fileOf(f));
    assert.equal(env[RAFT_CONVERSATION_ENV], "#general:#7");
    assert.equal(path.dirname(fileOf(f)), workerStateDir(f.deps.dataDir, "agent-1", parseName("w1")));
    assert.ok(!fileOf(f).startsWith(workers.listWorkers("agent-1")[0]!.workingDirectory));
    assert.equal(read(f), "#general:#7\n", "its start's conversation");
    // A second full one: several, so none; the notice says how to name one.
    await call(f, "delegate", { worker: "w1", targets: [THREAD_B] });
    assert.equal(read(f), "");
    // A post-only one changes nothing.
    await call(f, "delegate", { worker: "w1", targets: ["#announcements"], postOnly: true });
    assert.equal(read(f), "");
    // Back to one.
    await call(f, "undelegate", { worker: "w1", targets: ["#general:#7"] });
    assert.equal(read(f), `${THREAD_B}\n`);
    await call(f, "delegate", { worker: "w1", targets: ["#general:cccc0001"] });
    assert.equal(read(f), "");
    // The Worker gives one back itself.
    const ended = await proxyCall(f, f.workerLaunches.at(-1)!.token, "POST", "/internal/agent-api/worker/end", { how: "done", object: "#general:cccc0001", text: "Done.\n\nWorth remembering:\n- none" });
    assert.equal(ended.status, 200);
    assert.equal(read(f), `${THREAD_B}\n`);
    assert.deepEqual(leftovers(f), [], "every write a rename: no temp file left");
    // The second-conversation notice (Sage's wording): a PR's updates arrive in none of them unless it names one.
    f.release();
    const handed = () => [...f.workerInputs, ...f.workerSteered].join("\n");
    await until(() => handed().includes("updates on a PR you open with Stamp arrive in none of them"), "the notice");
    assert.ok(handed().includes(`You now hold more than one conversation, so updates on a PR you open with Stamp arrive in none of them unless you name one: stamp pr create --conversation "${THREAD_B}" for this one (--conversation "" names none).`));
    // Its end: the file goes with its state dir.
    await call(f, "stop", { to: "w1" });
    await until(() => !existsSync(fileOf(f)), "the file removed");
    assert.equal(existsSync(path.dirname(fileOf(f))), false);
  } finally {
    f.release();
    await workers.stopAll();
    await f.cleanup();
  }
});

test("a Worker started with no conversation: the variable is set, the file empty; its first delegate fills it", async () => {
  const f = await fixture();
  const workers = capableHost(f);
  try {
    await workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD" });
    await until(() => workers.listWorkers("agent-1")[0]?.state === "running", "it runs");
    const env = f.workerLaunches.at(-1)!.env;
    assert.equal(env[RAFT_CONVERSATION_FILE_ENV], fileOf(f));
    assert.equal(env[RAFT_CONVERSATION_ENV], undefined);
    assert.equal(read(f), "", "empty: Stamp records none, and does not fall back to RAFT_CONVERSATION");
    await call(f, "delegate", { worker: "w1", targets: [THREAD_B] });
    assert.equal(read(f), `${THREAD_B}\n`);
    // A delivery there reaches it, as before.
    const message = { ...inThread("b-1", "bbbb0001") } as AgentMessage;
    assert.equal(workers.deliverDelegated("agent-1", message)?.kind, "taken");
  } finally {
    f.release();
    await workers.stopAll();
    await f.cleanup();
  }
});

test("a Worker that ends itself: the file is emptied as its end begins (its last turn's stamp pr create records none), then removed", async () => {
  const f = await fixture();
  const workers = capableHost(f);
  try {
    await workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: task7 });
    await until(() => workers.listWorkers("agent-1")[0]?.state === "running", "it runs");
    assert.equal(read(f), "#general:#7\n");
    // Its own end waits for its turn (still HOLD): routing has ended, its process not yet.
    const ended = await proxyCall(f, f.workerLaunches.at(-1)!.token, "POST", "/internal/agent-api/worker/end", { how: "done", text: "Done.\n\nWorth remembering:\n- none" });
    assert.equal(ended.status, 200);
    assert.equal(read(f), "");
    f.release();
    await until(() => !existsSync(fileOf(f)), "removed with its state dir");
  } finally {
    f.release();
    await workers.stopAll();
    await f.cleanup();
  }
});

test("a write that fails removes the file (Tenny): Stamp then records none, with its warning, not the conversation it held before", async () => {
  const f = await fixture();
  let failing = false;
  const events: Array<{ name: string; attrs: Record<string, unknown> }> = [];
  const workers = new WorkerHost({
    ...f.deps,
    serverCapabilities: () => [SERVER_CAPABILITY_WORKER_HOLDINGS_V1],
    recordEvent: (name, attrs) => { events.push({ name, attrs }); },
    writeConversationFile: (file, text) => {
      if (failing) throw Object.assign(new Error("ENOSPC: no space left on device"), { name: "Error" });
      writeAgentStateText(file, text);
    },
  });
  setAgentProxyWorkerScope(workerProxyScopeProvider(workers));
  try {
    await workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: task7 });
    await until(() => workers.listWorkers("agent-1")[0]?.state === "running", "it runs");
    assert.equal(read(f), "#general:#7\n");
    // A second conversation: the file must go empty, and the write fails.
    failing = true;
    const answer = await call(f, "delegate", { worker: "w1", targets: [THREAD_B] });
    assert.equal((answer.json.results as Array<{ outcome: string }>)[0]!.outcome, "delegated", "the delegate itself goes on");
    assert.equal(existsSync(fileOf(f)), false, "no stale #general:#7 left for Stamp");
    assert.ok(events.some((event) => event.name === "daemon.worker.conversation_file_failed" && event.attrs.removed === true));
    // The next write that works puts it back.
    failing = false;
    await call(f, "undelegate", { worker: "w1", targets: [THREAD_B] });
    assert.equal(read(f), "#general:#7\n");
  } finally {
    f.release();
    await workers.stopAll();
    await f.cleanup();
  }
});

test("a channel with capitals (#Eng-Ops:#7): RAFT_CONVERSATION, the file, the start's answer and what the Worker is told name it as given; any spelling finds it", async () => {
  const f = await fixture();
  const workers = capableHost(f);
  try {
    const started = await call(f, "start", { target: "#Eng-Ops:#7", brief: "HOLD", taskSourceMessageId: SOURCE });
    assert.equal(started.status, 200);
    assert.equal(started.json.object, "#Eng-Ops:#7", "the start's answer");
    await until(() => workers.listWorkers("agent-1")[0]?.state === "running", "it runs");
    assert.equal(f.workerLaunches.at(-1)!.env[RAFT_CONVERSATION_ENV], "#Eng-Ops:#7");
    assert.equal(read(f), "#Eng-Ops:#7\n");
    assert.match(f.workerInputs[0]!, /one task conversation: #Eng-Ops:#7\b/u, "its frame");
    // From inside: its own task, in any spelling, is in scope; a read elsewhere names its task as given.
    for (const channel of ["%23Eng-Ops", "%23eng-ops"]) {
      const own = await proxyCall(f, worker(f), "GET", `/internal/agent-api/tasks/read?channel=${channel}&task_number=7`);
      assert.notEqual(own.status, 403, channel);
    }
    const outside = await proxyCall(f, worker(f), "GET", "/internal/agent-api/tasks/read?channel=%23Eng-Ops&task_number=8");
    assert.equal(outside.status, 403);
    assert.match(String(outside.json.error), /^You can only read #Eng-Ops:#7 while it is delegated to you\./u);
    // The parent's lookups ignore case; what they answer names it as given.
    const listed = await proxyCall(f, f.parentLaunch.token, "GET", "/internal/agent-api/worker/list");
    assert.equal((listed.json.workers as Array<{ object: string }>)[0]!.object, "#Eng-Ops:#7");
    const sent = await proxyCall(f, f.parentLaunch.token, "POST", "/internal/agent-api/worker/send", { to: "#ENG-OPS:#7", text: "x" });
    assert.deepEqual([sent.status, sent.json.object], [200, "#Eng-Ops:#7"]);
    const again = await call(f, "delegate", { worker: "w1", targets: ["#eng-ops:#7"], tasks: [{ target: "#eng-ops:#7", sourceMessageId: SOURCE }] });
    assert.deepEqual((again.json.results as Array<{ outcome: string; object: string }>).map((each) => [each.outcome, each.object]), [["already", "#Eng-Ops:#7"]]);
    // A delivery of the task's conversation reaches it.
    const message = { ...inThread("t-1", "7a5c0000", { task_conversation_number: 7 }), parent_channel_name: "eng-ops" } as AgentMessage;
    assert.equal(workers.deliverDelegated("agent-1", message)?.kind, "taken");
  } finally {
    f.release();
    await workers.stopAll();
    await f.cleanup();
  }
});

test("a task in a channel with capitals: its source thread is named as given (#Eng-Ops:aaaa1111) in the start's answer, the frame, the same-source note, a delegate and a refusal", async () => {
  const f = await fixture();
  const workers = capableHost(f);
  const source = `#Eng-Ops:${SOURCE.slice(0, 8)}`;
  try {
    const first = await call(f, "start", { target: "#Eng-Ops:#7", brief: "go", taskSourceMessageId: SOURCE });
    assert.deepEqual([first.status, first.json.sourceThread], [200, source], "the start's answer");
    await until(() => f.workerInputs.length >= 1, "w1's frame");
    assert.ok(f.workerInputs[0]!.includes(`The thread the task was created from, ${source}, is where it was asked`), f.workerInputs[0]);
    // A second task from the same message: its start names both as given; w1 hears of it the same way.
    const second = await call(f, "start", { target: "#Eng-Ops:#9", brief: "go", taskSourceMessageId: SOURCE });
    assert.deepEqual([second.json.sourceThread, second.json.sharesSourceWith], [source, [{ worker: "w1", object: "#Eng-Ops:#7" }]]);
    const note = `w2 now has #Eng-Ops:#9, a task from the same message, so it may post in your source thread ${source} too. Read it before you post there: raft message read --target "${source}"`;
    await until(() => f.workerInputs.some((input) => input.includes(note)), "w1's note");
    // The thread itself, in any spelling, is refused as part of w1's task, named as given.
    const refused = await call(f, "start", { target: "#ENG-OPS:AAAA1111", brief: "go" });
    assert.match(JSON.stringify(refused.json), new RegExp(`${source} is part of #Eng-Ops:#7, which is with w1\\.`), JSON.stringify(refused.json));
    // A task from the same message delegated to a running Worker: what it is told, and the parent's link.
    await call(f, "start", { target: "#Eng-Ops:Cccc0001", brief: "go" });
    await until(() => workers.listWorkers("agent-1").length === 3 && workers.listWorkers("agent-1").every((each) => each.state === "running"), "all run");
    const delegated = await call(f, "delegate", { worker: "w3", targets: ["#Eng-Ops:#11"], tasks: [{ target: "#Eng-Ops:#11", sourceMessageId: SOURCE, title: "Plan it" }] });
    assert.deepEqual((delegated.json.results as Array<{ linked?: unknown }>)[0]!.linked, [{ target: source, relation: "source_thread", holder: null }]);
    await until(() => f.workerInputs.some((input) => input.includes(`It was asked in ${source}: you may post there too`)), "w3 is told where it was asked");
  } finally {
    f.release();
    await workers.stopAll();
    await f.cleanup();
  }
});
