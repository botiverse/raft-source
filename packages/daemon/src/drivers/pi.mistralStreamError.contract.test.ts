import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { AssistantMessage, Model } from "@earendil-works/pi-ai";
import { isRetryableAssistantError } from "@earendil-works/pi-ai/utils/retry";
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript";
import { streamSimple } from "@earendil-works/pi-ai/api/mistral-conversations";
import { createProviderHttpClient } from "../daemonFetch";
import { buildRuntimeErrorDiagnosticEnvelope } from "../runtimeErrorDiagnostics";

async function runMistralStreamFrame(ssePayload: string): Promise<{
  requestCount: number;
  result: AssistantMessage;
}> {
  let requestCount = 0;
  const server = createServer((req, res) => {
    requestCount += 1;
    req.resume();
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(ssePayload);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const transport = createProviderHttpClient({}, "mistral-stream-error-contract");
  try {
    const model: Model<"mistral-conversations"> = {
      id: "mistral-large-latest",
      name: "Mistral Large",
      api: "mistral-conversations",
      provider: "mistral",
      baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 128000,
      maxTokens: 4096,
    };
    const stream = streamSimple(
      model,
      normalizeContext({ messages: [{ role: "user", content: "hello", timestamp: 1 }] }),
      { apiKey: "test-key", fetch: transport.fetch, timeoutMs: 2000 },
    );
    for await (const _event of stream) {
      // drain events until stream.result() settles
    }
    const result = await stream.result();
    return { requestCount, result };
  } finally {
    transport.dispose();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test("#triage:#744 patched pi-ai preserves upstream error detail on non-choices Mistral SSE frames without changing retry rules", async () => {
  const upstreamError = await runMistralStreamFrame(
    `data: ${JSON.stringify({
      object: "error",
      type: "server_error",
      code: "upstream_error",
      message: "backend   disconnected\nmid-stream",
    })}\n\n`,
  );
  assert.equal(upstreamError.requestCount, 1);
  assert.equal(upstreamError.result.stopReason, "error");
  assert.equal(
    upstreamError.result.errorMessage,
    "Invalid Mistral streaming event: [type=server_error, code=upstream_error] backend disconnected mid-stream",
  );
  assert.equal(
    buildRuntimeErrorDiagnosticEnvelope(upstreamError.result.errorMessage ?? "").spanAttrs.runtime_error_class,
    "ProviderStreamError",
  );

  const nestedRateLimit = await runMistralStreamFrame(
    `data: ${JSON.stringify({
      error: {
        type: "rate_limit_error",
        code: 429,
        message: "Too many requests",
      },
    })}\n\n`,
  );
  assert.equal(nestedRateLimit.requestCount, 1);
  assert.equal(nestedRateLimit.result.stopReason, "error");
  assert.equal(
    nestedRateLimit.result.errorMessage,
    "Invalid Mistral streaming event: [type=rate_limit_error, code=429] Too many requests",
  );
  assert.equal(
    buildRuntimeErrorDiagnosticEnvelope(nestedRateLimit.result.errorMessage ?? "").spanAttrs.runtime_error_class,
    "RateLimitError",
  );

  const authFailure = await runMistralStreamFrame(
    `data: ${JSON.stringify({
      type: "authentication_error",
      message: "Invalid API key Bearer abcdefghijklmnopqrstuvwxyz sk-1234567890abcdef",
    })}\n\n`,
  );
  assert.equal(authFailure.requestCount, 1);
  assert.equal(authFailure.result.stopReason, "error");
  assert.equal(isRetryableAssistantError(authFailure.result), false);
  const authEnvelope = buildRuntimeErrorDiagnosticEnvelope(authFailure.result.errorMessage ?? "");
  assert.equal(authEnvelope.spanAttrs.runtime_error_class, "AuthError");
  assert.equal(String(authEnvelope.eventAttrs.runtime_error_message_excerpt).includes("abcdefghijklmnopqrstuvwxyz"), false);
  assert.equal(String(authEnvelope.eventAttrs.runtime_error_message_excerpt).includes("sk-1234567890abcdef"), false);

  const stringError = await runMistralStreamFrame(
    `data: ${JSON.stringify({ error: "gateway hiccup" })}\n\n`,
  );
  assert.equal(stringError.result.errorMessage, "Invalid Mistral streaming event: gateway hiccup");
  assert.equal(isRetryableAssistantError(stringError.result), false);

  const detailError = await runMistralStreamFrame(
    `data: ${JSON.stringify({ detail: "upstream stream aborted" })}\n\n`,
  );
  assert.equal(detailError.result.errorMessage, "Invalid Mistral streaming event: upstream stream aborted");

  for (const frame of [`data: {}\n\n`, `data: []\n\n`, `data: null\n\n`]) {
    const empty = await runMistralStreamFrame(frame);
    assert.equal(empty.requestCount, 1);
    assert.equal(empty.result.stopReason, "error");
    assert.equal(empty.result.errorMessage, "Invalid Mistral streaming event");
    assert.equal(isRetryableAssistantError(empty.result), false);
    assert.equal(
      buildRuntimeErrorDiagnosticEnvelope(empty.result.errorMessage ?? "").spanAttrs.runtime_error_class,
      "ProviderStreamError",
    );
  }

  // Truncation trims back to a whitespace boundary before 500 chars so a trailing
  // secret token is never cut in half and missed by downstream redaction.
  const paddedPrefix = "word ".repeat(99).trimEnd(); // 494 chars
  const secretNearBoundary = `${paddedPrefix} sk-1234567890abcdef trailing`;
  const longError = await runMistralStreamFrame(
    `data: ${JSON.stringify({ message: secretNearBoundary })}\n\n`,
  );
  assert.equal(longError.result.stopReason, "error");
  assert.ok(longError.result.errorMessage?.endsWith("..."));
  assert.equal(longError.result.errorMessage?.includes("sk-"), false);

  const prematureDone = await runMistralStreamFrame(`data: [DONE]\n\n`);
  assert.equal(prematureDone.requestCount, 1);
  assert.equal(prematureDone.result.stopReason, "error");
  assert.equal(prematureDone.result.errorMessage, "Mistral stream ended without a finish reason");
  assert.equal(
    buildRuntimeErrorDiagnosticEnvelope(prematureDone.result.errorMessage ?? "").spanAttrs.runtime_error_class,
    "ProviderStreamError",
  );
});
