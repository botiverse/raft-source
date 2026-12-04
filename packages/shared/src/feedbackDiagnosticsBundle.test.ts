import assert from "node:assert/strict";
import { test } from "vitest";

import {
  FEEDBACK_ATTACHMENT_KINDS,
  FEEDBACK_DIAGNOSTICS_BUNDLE_ATTACHMENT_KIND,
  FEEDBACK_DIAGNOSTICS_BUNDLE_MAX_BYTES,
  FEEDBACK_DIAGNOSTICS_BUNDLE_MAX_WINDOW_MS,
  isFeedbackDiagnosticsBundleRange,
  feedbackDiagnosticsBundleRequestFor,
  parseFeedbackDiagnosticsBundleRequest,
  type ServerToMachineMessage,
} from "./index";

test("diagnostics bundle request: exactly scope/from/to, rebuilt from those fields", () => {
  const parsed = parseFeedbackDiagnosticsBundleRequest({ scope: "full_bundle", from: "2026-11-24T00:00:00Z", to: "2026-11-24T08:00:00.000Z" });
  assert.deepEqual(parsed, { scope: "full_bundle", from: "2026-11-24T00:00:00.000Z", to: "2026-11-24T08:00:00.000Z" });
});

test("diagnostics bundle request: rejects paths, unknown scopes and bad windows", () => {
  const base = { scope: "full_bundle", from: "2026-11-24T00:00:00Z", to: "2026-11-24T08:00:00Z" };
  for (const bad of [
    { ...base, desktopLogs: ["/tmp/x"] },
    { ...base, serverId: "4995c5ea-1fd1-4631-92d0-460bb7ffa282" },
    { ...base, scope: "everything" },
    { ...base, from: "2026-11-24T00:00:00" },
    { ...base, from: "2026-11-24T00:00:00+08:00" },
    { ...base, to: base.from },
    { ...base, from: base.to, to: base.from },
    { ...base, from: new Date(Date.parse(base.to) - FEEDBACK_DIAGNOSTICS_BUNDLE_MAX_WINDOW_MS - 1000).toISOString() },
    null,
    [],
  ]) {
    assert.throws(() => parseFeedbackDiagnosticsBundleRequest(bad), Error, JSON.stringify(bad));
  }
});

test("diagnostics bundle: kind is a feedback attachment kind; cap is 10 MiB", () => {
  assert.equal((FEEDBACK_ATTACHMENT_KINDS as readonly string[]).includes(FEEDBACK_DIAGNOSTICS_BUNDLE_ATTACHMENT_KIND), true);
  assert.equal(FEEDBACK_DIAGNOSTICS_BUNDLE_MAX_BYTES, 10 * 1024 * 1024);
  assert.equal(isFeedbackDiagnosticsBundleRange("last_7d"), true);
  assert.equal(isFeedbackDiagnosticsBundleRange("last_30d"), false);
});

test("feedback_transcript carries the request as an optional field", () => {
  const msg: ServerToMachineMessage = {
    type: "agent:diagnostic:feedback_transcript",
    agentId: "a",
    feedbackReportId: "r",
    requestId: "q",
    diagnosticsBundle: { scope: "full_bundle", from: "2026-11-24T00:00:00.000Z", to: "2026-11-24T08:00:00.000Z" },
  };
  assert.equal(msg.type, "agent:diagnostic:feedback_transcript");
});

test("range presets become a bounded window around the report instant", () => {
  assert.deepEqual(feedbackDiagnosticsBundleRequestFor("last_24h", "2026-11-24T08:00:00.000Z"), {
    scope: "full_bundle", from: "2026-11-23T08:00:00.000Z", to: "2026-11-24T08:01:00.000Z",
  });
  assert.equal(feedbackDiagnosticsBundleRequestFor("report_window", "2026-11-24T08:00:00.000Z").from, "2026-11-24T07:00:00.000Z");
  assert.equal(feedbackDiagnosticsBundleRequestFor("last_7d", "2026-11-24T08:00:00.000Z").from, "2026-11-17T08:00:00.000Z");
  assert.throws(() => feedbackDiagnosticsBundleRequestFor("last_24h", "nope"), Error);
});
