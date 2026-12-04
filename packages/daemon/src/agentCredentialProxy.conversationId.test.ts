import assert from "node:assert/strict";
import http from "node:http";
import { beforeEach, test } from "vitest";
import { INBOX_READ_PATH, registerAgentCredentialProxy, setAgentProxyServerChecksTaskWriteLanding } from "./agentCredentialProxy";
import { AgentVisibleDeliveryLedger } from "./agentVisibleDeliveryLedger";

// A send is checked against what the model saw of a conversation, whatever
// spelling the agent typed: the daemon files `inbox read` pages by the
// conversation id the Server names (or, from an older Server, under the
// typed target too), so a v2 send forwards the page's seqs.

beforeEach(() => { setAgentProxyServerChecksTaskWriteLanding(true); });

const SEND_V2 = "/internal/agent-api/v2/send";
const CONVERSATION_ID = "0b6a3c1e-5d2f-4a8b-9c7d-1e2f3a4b5c6d";
const PAGE_SEQS = [41, 42, 43];

type Step = { read: string } | { send: string } | { history: string } | { taskRead: { channel: string; taskNumber: number } };

type Scenario = {
  /** The inbox read page's `target` (the Server's spelling). */
  pageTarget: string;
  /** Omitted: an older Server that names no conversation id. */
  conversationId?: string;
  /** First-touch `/history` answer per call (0-based); undefined answers 404. */
  history?: (call: number) => Record<string, unknown> | undefined;
  /** Whether send answers carry `conversationId`. */
  sendAnswerNamesConversation?: boolean;
  /** The send answer's state (default `sent`). */
  sendAnswerState?: "sent" | "held";
  /** `/tasks/read` answer. */
  taskRead?: Record<string, unknown>;
  steps: Step[];
  contextId?: string;
};

async function withUpstream(handler: http.RequestListener, fn: (baseUrl: string) => Promise<void>): Promise<void> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  try {
    await fn(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

// History rows as the Server sends them on a conversation page: no channel identity fields.
function row(seq: number) {
  return { seq, id: `m-${seq}`, channelId: "ch-1", senderType: "human", senderName: "richard", content: `m-${seq}`, createdAt: "2026-11-09T10:00:00.000Z" };
}

/** Runs the steps through the proxy; returns each forwarded v2 send body in order. */
async function run(scenario: Scenario): Promise<Array<Record<string, unknown>>> {
  return (await runWithLedger(scenario)).forwarded;
}

async function runWithLedger(scenario: Scenario): Promise<{ forwarded: Array<Record<string, unknown>>; ledger: AgentVisibleDeliveryLedger }> {
  const ledger = new AgentVisibleDeliveryLedger();
  const context = scenario.contextId === undefined ? undefined : { contextId: scenario.contextId };
  const view = () => ledger.freshnessView("agent-1", context);
  const forwarded: Array<Record<string, unknown>> = [];
  let historyCalls = 0;
  await withUpstream((req, res) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => { raw += chunk; });
    req.on("end", () => {
      if (req.url?.startsWith("/internal/agent-api/history")) {
        const body = scenario.history?.(historyCalls++);
        res.writeHead(body ? 200 : 404, { "content-type": "application/json" });
        res.end(JSON.stringify(body ?? { error: "not found" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      if (req.url?.startsWith("/internal/agent-api/tasks/read")) {
        res.end(JSON.stringify(scenario.taskRead ?? {}));
        return;
      }
      if (req.url === INBOX_READ_PATH) {
        res.end(JSON.stringify({
          target: scenario.pageTarget,
          kind: "conversation",
          entries: PAGE_SEQS.map(row),
          unreadBefore: 3,
          remaining: 0,
          remainingCapped: false,
          consumed: true,
          nextCursor: null,
          ...(scenario.conversationId && { conversation_id: scenario.conversationId }),
        }));
        return;
      }
      if (req.url === SEND_V2) forwarded.push(JSON.parse(raw) as Record<string, unknown>);
      res.end(JSON.stringify({
        ...scenario.sendAnswerState === "held"
          ? { ok: true, state: "held", heldMessages: [], newMessageCount: 0, shownMessageCount: 0 }
          : { state: "sent", messageId: `sent-${forwarded.length}`, messageSeq: 100 + forwarded.length },
        ...(scenario.sendAnswerNamesConversation && { conversationId: CONVERSATION_ID }),
      }));
    });
  }, async (serverUrl) => {
    const handle = await registerAgentCredentialProxy({
      agentId: "agent-1",
      launchId: `launch-${Math.random()}`,
      serverUrl,
      apiKey: "sk_agent_server_side",
      activeCapabilities: "send,read",
      inboxCoordinator: {
        getBoundary: (target) => view().getBoundary(target),
        getPendingMessages: () => [],
        isMessageModelSeen: ({ target, message }) => view().isModelSeen(target, message),
        getExactSeenSeqs: (target) => view().getExactSeenSeqs(target),
        consumeVisibleMessages: (input) => { ledger.recordConsumed("agent-1", { ...input, contextId: scenario.contextId }); },
        learnConversationId: ({ conversationId, targets, name }) => ledger.learnConversationId("agent-1", conversationId, targets, name),
      },
    });
    const headers = { Authorization: `Bearer ${handle.proxyToken}`, "content-type": "application/json" };
    for (const step of scenario.steps) {
      const response = "read" in step
        ? await fetch(`${handle.proxyUrl}${INBOX_READ_PATH}`, { method: "POST", headers, body: JSON.stringify({ target: step.read }) })
        : "history" in step
          ? await fetch(`${handle.proxyUrl}/internal/agent-api/history?${new URLSearchParams({ channel: step.history })}`, { headers })
          : "taskRead" in step
            ? await fetch(`${handle.proxyUrl}/internal/agent-api/tasks/read?${new URLSearchParams({ channel: step.taskRead.channel, task_number: String(step.taskRead.taskNumber) })}`, { headers })
            : await fetch(`${handle.proxyUrl}${SEND_V2}`, { method: "POST", headers, body: JSON.stringify({ target: step.send, content: "reply" }) });
      assert.equal(response.status, 200);
      await response.text();
    }
  });
  return { forwarded, ledger };
}

function assertAttestsPage(body: Record<string, unknown> | undefined): void {
  assert.ok(body, "the send was forwarded");
  const upTo = typeof body.seenUpToSeq === "number" ? body.seenUpToSeq : 0;
  const exact = Array.isArray(body.seenExactSeqs) ? body.seenExactSeqs as number[] : [];
  for (const seq of PAGE_SEQS) {
    assert.ok(seq <= upTo || exact.includes(seq), `seq ${seq} attested: ${JSON.stringify({ seenUpToSeq: body.seenUpToSeq, seenExactSeqs: body.seenExactSeqs })}`);
  }
}

const FULL_THREAD = "#general:3ae9bd99-1111-4222-8333-444455556666";

for (const contextId of [undefined, "ctx-1"]) {
  const label = contextId ? " (context scope)" : "";

  test(`a thread read by its full id, paged under its short id, attests the page to a send typed the same way${label}`, async () => {
    const [send] = await run({
      pageTarget: "#general:3ae9bd99",
      conversationId: CONVERSATION_ID,
      steps: [{ read: FULL_THREAD }, { send: FULL_THREAD }],
      contextId,
    });
    assertAttestsPage(send);
  });

  test(`a thread read and sent in another letter case than the page's attests the page${label}`, async () => {
    const [send] = await run({
      pageTarget: "#general:3ae9bd99",
      conversationId: CONVERSATION_ID,
      steps: [{ read: "#General:3ae9bd99" }, { send: "#General:3ae9bd99" }],
      contextId,
    });
    assertAttestsPage(send);
  });

  test(`a DM read as dm:@alice, paged as dm:@alice~human, attests the page${label}`, async () => {
    const [send] = await run({
      pageTarget: "dm:@alice~human",
      conversationId: CONVERSATION_ID,
      steps: [{ read: "dm:@alice" }, { send: "dm:@alice" }],
      contextId,
    });
    assertAttestsPage(send);
  });

  test(`the id learned from a send's first-touch fetch reaches an inbox read typed differently${label}`, async () => {
    const [, second] = await run({
      pageTarget: "#general:3ae9bd99",
      conversationId: CONVERSATION_ID,
      // Only the first fetch names the conversation: the second send must not learn it again.
      history: (call) => ({ target: "#general:3ae9bd99", messages: [], ...(call === 0 && { conversation_id: CONVERSATION_ID }) }),
      steps: [{ send: FULL_THREAD }, { read: "#GENERAL:3ae9bd99" }, { send: FULL_THREAD }],
      contextId,
    });
    assertAttestsPage(second);
  });

  test(`the id a send answer names reaches a later inbox read typed differently${label}`, async () => {
    const [, second] = await run({
      pageTarget: "dm:@alice~human",
      conversationId: CONVERSATION_ID,
      sendAnswerNamesConversation: true,
      steps: [{ send: "dm:@alice" }, { read: "dm:@alice~human" }, { send: "dm:@alice" }],
      contextId,
    });
    assertAttestsPage(second);
  });

  test(`an older Server without conversation_id: the typed read and the typed send match${label}`, async () => {
    for (const [read, page] of [["#General:3ae9bd99", "#general:3ae9bd99"], [FULL_THREAD, "#general:3ae9bd99"], ["dm:@alice", "dm:@alice~human"]]) {
      const [send] = await run({ pageTarget: page!, steps: [{ read: read! }, { send: read! }], contextId });
      assertAttestsPage(send);
    }
  });
}

test("a held send answer naming the conversation teaches the typed spelling", async () => {
  const [, second] = await run({
    pageTarget: "dm:@alice~human",
    conversationId: CONVERSATION_ID,
    sendAnswerNamesConversation: true,
    sendAnswerState: "held",
    steps: [{ send: "dm:@alice" }, { read: "dm:@alice~human" }, { send: "dm:@alice" }],
  });
  assertAttestsPage(second);
});

/** Files `probe` under the conversation too: it then reads whatever the ledger filed by the id. */
function probeConversation(ledger: AgentVisibleDeliveryLedger): number[] {
  ledger.learnConversationId("agent-1", CONVERSATION_ID, ["dm:@probe"]);
  return ledger.getExactSeenSeqs("agent-1", "dm:@probe");
}

test("a history page naming the conversation files its rows by the id", async () => {
  const { ledger } = await runWithLedger({
    pageTarget: "#general:3ae9bd99",
    history: (call) => (call === 0 ? { target: "#general:3ae9bd99", conversation_id: CONVERSATION_ID, messages: PAGE_SEQS.map(row) } : undefined),
    steps: [{ history: "#General:3ae9bd99" }],
  });
  assert.deepEqual(ledger.getExactSeenSeqs("agent-1", "#general:3ae9bd99"), PAGE_SEQS, "the Server's spelling reaches the typed read's rows");
  assert.deepEqual(probeConversation(ledger), PAGE_SEQS);
});

test("a task read files its rows by the id under the task ref, never the board channel", async () => {
  const { ledger } = await runWithLedger({
    pageTarget: "#proj:#7",
    taskRead: { target: "#proj:#7", conversation_id: CONVERSATION_ID, messages: PAGE_SEQS.map(row) },
    steps: [{ taskRead: { channel: "#proj", taskNumber: 7 } }],
  });
  assert.deepEqual(probeConversation(ledger), PAGE_SEQS);
  assert.deepEqual(ledger.getExactSeenSeqs("agent-1", "#proj"), [], "the board is another conversation");
});

for (const conversationId of [CONVERSATION_ID, undefined]) {
  test(`a history read typed with a thread's full id books its page for sends typed by full or short id${conversationId ? "" : " (older Server, no id)"}`, async () => {
    const page = { target: "#general:3ae9bd99", messages: PAGE_SEQS.map(row), ...(conversationId && { conversation_id: conversationId }) };
    // Every /history answer (the read and any first-touch fetch) is the same page.
    const sends = await run({
      pageTarget: "#general:3ae9bd99",
      history: () => page,
      steps: [{ history: FULL_THREAD }, { send: FULL_THREAD }, { send: "#general:3ae9bd99" }],
    });
    assert.equal(sends.length, 2);
    for (const send of sends) assertAttestsPage(send);
  });
}
