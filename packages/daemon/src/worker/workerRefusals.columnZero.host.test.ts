// The column-0 rule for the refusals a real Worker host answers (#wg-ax:#81):
// the start checks (another model, effort or runtime, `--also`, a top level),
// and the refused rows of `raft worker delegate`. A value that is refused
// without being repeated (a target that is no conversation, a conversation a
// Worker does not hold: `not_a_conversation`, `not_held`) has no row: nothing
// of it is printed. Each row sends a
// request with a hostile value in one field through the Worker API of a host
// on the fixture, and reads the answer as the CLI prints it (`Error: <error>`;
// a delegate row's `error` after Raft's own words). The same check and
// hostile texts as columnZeroGuard.test.ts (testing/columnZeroRows.ts), whose
// "Refusals" rows cover the text builders and the handler on their own.
import { hydrateRuntimeConfig, SERVER_CAPABILITY_WORKER_HOLDINGS_V1, type AgentConfig, type RuntimeModelSet } from "@botiverse/raft-shared";

import { assertStartsNoLineAsync, type AsyncRow } from "../testing/columnZeroRows";
import { until } from "../testing/oarAgentHostHarness";
import { fixture, task7, type Fixture } from "../testing/workerHost.fixture";
import { handleWorkerApiRequest } from "./workerApi";
import { WorkerHost, type WorkerHostDeps } from "./workerHost";

const GROK_MODELS: RuntimeModelSet = {
  models: [
    { id: "grok-4", label: "Grok 4", supportedReasoningEfforts: ["low", "high"], defaultReasoningEffort: "high" },
    { id: "grok-4-fast", label: "Grok 4 Fast", supportedReasoningEfforts: ["low"] },
  ],
  default: "grok-4",
};
const grokParent = (): Partial<AgentConfig> => ({ model: "grok-4", reasoningEffort: "high", runtimeConfig: hydrateRuntimeConfig({ runtime: "grok", model: "grok-4", reasoningEffort: "high" }) });

const api = async (workers: WorkerHost, verb: string, body: Record<string, unknown>) => (await handleWorkerApiRequest(workers, { owner: "agent-1", agentId: "agent-1", method: "POST", verb, query: new URLSearchParams(), body })).body;
const asError = (error: unknown) => `Error: ${typeof error === "string" ? error : JSON.stringify(error)}`;
/** A delegate or undelegate answer as its rows' sentences: each refused row's `error` after Raft's own word. */
const rowErrors = (body: Record<string, unknown>) => typeof body.error === "string"
  ? asError(body.error)
  : (body.results as Array<{ outcome: string; error?: string }>).map((row) => `refused: ${row.error ?? row.outcome}`).join("\n");

async function withHost(extra: Partial<WorkerHostDeps>, rows: (workers: WorkerHost, f: Fixture) => AsyncRow[] | Promise<AsyncRow[]>): Promise<void> {
  const f = await fixture({ parentConfig: grokParent() });
  const workers = new WorkerHost({ ...f.deps, runtimeModels: (runtime) => (runtime === "grok" ? GROK_MODELS : null), ...extra });
  try {
    for (const row of await rows(workers, f)) await assertStartsNoLineAsync(row);
  } finally {
    f.release();
    await workers.stopAll();
    await f.cleanup();
  }
}

test("a start the checks refuse: a hostile model, effort, runtime, rule, --also or conversation starts no line of the refusal", async () => {
  await withHost({}, (workers) => {
    const start = (body: Record<string, unknown>) => async () => asError((await api(workers, "start", { target: "#general:aaaa1111", brief: "go", ...body })).error);
    const row = (name: string, body: (text: string) => Record<string, unknown>): AsyncRow => ({ name, render: (text) => start(body(text))() });
    return [
      row("worker start refused, a model the runtime does not list: the model", (text) => ({ model: text })),
      row("worker start refused, an effort the model does not take: the effort", (text) => ({ reasoningEffort: text })),
      row("worker start refused, a runtime Raft does not run: the runtime", (text) => ({ runtime: text })),
      row("worker start refused, a runtime Raft does not run: the rule in the command", (text) => ({ runtime: "nope", rule: text })),
      row("worker start refused, a runtime Raft does not run: the conversation in the command", (text) => ({ runtime: "nope", target: text })),
      row("worker start refused, --also that is no conversation: what was given", (text) => ({ also: [text] })),
      row("worker start refused, a channel's top level: its name", (text) => ({ target: `#${text}` })),
    ];
  });
});

test("delegate rows: a hostile conversation starts no line of a refused row's sentence", async () => {
  // A server that reads holdings: a second conversation is refused for what it is, not for the gate.
  await withHost({ serverCapabilities: () => [SERVER_CAPABILITY_WORKER_HOLDINGS_V1] }, async (workers) => {
    await workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: task7 });
    await until(() => workers.listWorkers("agent-1")[0]?.state === "running", "it runs");
    return [
      { name: "worker delegate row refused: a channel's top level", render: async (text) => rowErrors(await api(workers, "delegate", { worker: "w1", targets: [`#${text}`] })) },
      { name: "worker delegate --post-only row refused: what is no conversation", render: async (text) => rowErrors(await api(workers, "delegate", { worker: "w1", targets: [text], postOnly: true })) },
    ];
  });
  // A server that does not: the gate's refusal repeats the conversation in its command.
  await withHost({ serverCapabilities: () => [] }, async (workers) => {
    await workers.startWorker({ parentAgentId: "agent-1", brief: "HOLD", object: task7 });
    await until(() => workers.listWorkers("agent-1")[0]?.state === "running", "it runs");
    return [
      { name: "worker delegate --post-only row refused by the gate: the conversation in the command", render: async (text) => rowErrors(await api(workers, "delegate", { worker: "w1", targets: [`#${text}`], postOnly: true })) },
    ];
  });
});
