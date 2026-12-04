// #proj-o11y:#47: the third-party event delivery report is the daemon's one
// retry loop with an agent key of its own; a 429 is waited out for its whole
// Retry-After, and new reports do not cut that wait short.
import assert from "node:assert/strict";
import { createThirdPartyEventDeliveryReporter } from "./thirdPartyEventDeliveryReporter";

const EVENT_A = "0f3b6c2e-8d41-4a7b-9c55-1e2f3a4b5c6d";
const EVENT_B = "0f3b6c2e-8d41-4a7b-9c55-1e2f3a4b5c6e";

afterEach(() => { vi.useRealTimers(); });

function json(status: number, headers: Record<string, string> = {}): Response {
  return new Response("{}", { status, headers: { "content-type": "application/json", ...headers } });
}

test("a 429 waits its Retry-After even past the backoff ceiling, and new reports wait with it", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  const calls: Array<{ apiKey: string }> = [];
  let answer: Response = json(429, { "retry-after": "600" });
  const reporter = createThirdPartyEventDeliveryReporter({
    resolveTarget: () => ({ serverUrl: "https://raft.example.com", apiKey: "sk_agent_launch" }),
    fetch: async (_url, _init, apiKey) => { calls.push({ apiKey }); return answer; },
    retryBaseMs: () => 5_000,
  });
  reporter.report("agent-1", [EVENT_A]);
  await vi.advanceTimersByTimeAsync(0);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.apiKey, "sk_agent_launch", "the launch's key, resolved to its current one by the fetch");

  reporter.report("agent-1", [EVENT_B]);
  await vi.advanceTimersByTimeAsync(5 * 60_000);
  assert.equal(calls.length, 1, "neither a new report nor the 5-minute backoff ceiling cuts the 10 minutes short");

  answer = json(200);
  await vi.advanceTimersByTimeAsync(5 * 60_000);
  assert.equal(calls.length, 2);
  assert.deepEqual(reporter.pendingEventIds("agent-1"), []);
  reporter.reset();
});
