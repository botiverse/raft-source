// Where feedback attachments are signed and uploaded, for every agent host
// (feedbackUploadService.ts). The upload hops are faked at fetch: the
// attachments' own content is covered in
// agentProcessManager.feedbackTranscriptHonesty.test.ts and
// feedbackAgentEventTail.test.ts; core's wiring in core.test.ts.
//
// RED proof: upload without a worker URL (or count a blank one as configured)
// and the not-configured assertions fail; sign with anything but the server
// URL and daemon key, or drop the fetch passed in, and the hop assertions
// fail; read the tracer once at construction instead of per upload and the
// span assertions fail.

import assert from "node:assert/strict";
import { noopTracer, type Tracer } from "@botiverse/raft-shared";
import { feedbackTranscriptCollectorErrorResult } from "./feedbackTranscriptCollector";
import { FeedbackUploadService } from "./feedbackUploadService";

const SERVER_URL = "https://daemon.example.com";
const KEY = "sk_machine_feedback_test";
const WORKER_URL = "https://worker.example.com";
const REPORT_TIME = "2026-11-27T08:00:00.000Z";
// The agent event tail object only takes UUIDs for the report and the agent;
// other ids fail its own validation before any hop.
const TAIL_AGENT_ID = "0b7e4f9a-5c21-4d36-8e1f-a2c94d7b6e15";
const TAIL_REPORT_ID = "6f1c2a52-0d4e-4c8b-9a51-3e2f7b9d1c40";

type Hop = { url: string; authorization: string | null; kind: unknown };

/** Records each hop and refuses it (503), so an upload stops at its first hop. */
function refusingFetch() {
  const hops: Hop[] = [];
  const fetchImpl = async (input: string, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    let kind: unknown = null;
    try {
      kind = (JSON.parse(String(init?.body)) as { metadata?: { feedbackAttachmentKind?: unknown } }).metadata?.feedbackAttachmentKind ?? null;
    } catch {
      kind = null;
    }
    hops.push({ url: String(input), authorization: headers.get("authorization"), kind });
    return new Response("unavailable", { status: 503 });
  };
  return { fetchImpl, hops };
}

function recordingTracer(): { tracer: Tracer; spans: string[] } {
  const spans: string[] = [];
  const tracer = Object.create(noopTracer) as Tracer;
  tracer.startSpan = ((name: string, opts?: unknown) => {
    spans.push(name);
    return (noopTracer.startSpan as (n: string, o?: unknown) => ReturnType<Tracer["startSpan"]>)(name, opts);
  }) as Tracer["startSpan"];
  return { tracer, spans };
}

test("without a worker URL (or a blank one) nothing is configured and no upload is attempted", async () => {
  for (const workerUrl of [undefined, null, "", "   "]) {
    const { fetchImpl, hops } = refusingFetch();
    const service = new FeedbackUploadService({ serverUrl: SERVER_URL, daemonApiKey: KEY, workerUrl, fetchImpl });
    assert.equal(service.configured, false, `workerUrl=${JSON.stringify(workerUrl)}`);
    assert.equal(service.target().workerUrl, null);
    assert.equal(await service.uploadTranscriptOutcome("agent-1", "report-1", "request-1", feedbackTranscriptCollectorErrorResult("x"), "1.0.0"), "not_attempted");
    assert.equal(await service.uploadAgentEventTail("agent-1", "report-1", "request-1", REPORT_TIME), "not_attempted");
    assert.deepEqual(hops, []);
  }
});

test("the target carries the server URL, daemon key, trimmed worker URL, fetch and the tracer set last", () => {
  const { fetchImpl } = refusingFetch();
  const first = recordingTracer();
  const service = new FeedbackUploadService({ serverUrl: SERVER_URL, daemonApiKey: KEY, workerUrl: `  ${WORKER_URL}  `, fetchImpl, tracer: first.tracer });
  assert.equal(service.configured, true);
  assert.deepEqual(service.target(), { serverUrl: SERVER_URL, daemonApiKey: KEY, workerUrl: WORKER_URL, tracer: first.tracer, fetchImpl });
  const later = recordingTracer();
  service.setTracer(later.tracer);
  assert.equal(service.target().tracer, later.tracer);
});

test("the transcript outcome and the agent event tail are signed by the server with the daemon key, through the fetch passed in, traced on the tracer set last", async () => {
  const { fetchImpl, hops } = refusingFetch();
  const service = new FeedbackUploadService({ serverUrl: SERVER_URL, daemonApiKey: KEY, workerUrl: WORKER_URL, fetchImpl });
  const { tracer, spans } = recordingTracer();
  service.setTracer(tracer);
  service.setMachineDir(null);

  const outcome = await service.uploadTranscriptOutcome("agent-1", "report-1", "request-1", feedbackTranscriptCollectorErrorResult("lookup failed"), "1.0.0");
  assert.equal(outcome, "failed");
  const tail = await service.uploadAgentEventTail(TAIL_AGENT_ID, TAIL_REPORT_ID, "request-2", REPORT_TIME);
  assert.notEqual(tail, "not_attempted");
  assert.equal(typeof tail === "object" && tail.status !== "uploaded", true, "refused at its first hop");

  assert.deepEqual(hops.map((hop) => [new URL(hop.url).origin, hop.authorization, hop.kind]), [
    [SERVER_URL, `Bearer ${KEY}`, "transcript_outcome"],
    [SERVER_URL, `Bearer ${KEY}`, "agent_event_tail"],
  ]);
  assert.deepEqual(spans, ["daemon.feedback_transcript_outcome.upload", "daemon.feedback_agent_event_tail.upload"]);
});
