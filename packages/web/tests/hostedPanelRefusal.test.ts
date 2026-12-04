import assert from "node:assert/strict";
import { isRefusalCode } from "@botiverse/raft-shared";
import { hostedPanelHidden } from "../src/components/agent/hostedPanelRefusal";

// A cloud-agent panel hides on a listed "not offered here" code, and, from an
// older Server (unlisted codes), on any 4xx but 429 and the panel's own shown
// statuses (#wg-ax:#13 P4 S2).
const refusal = (status: number, data?: unknown) => Object.assign(new Error(String(status)), { response: { status, data } });

test("the listed not-offered codes hide the panel whatever the status, even one the panel shows otherwise", () => {
  for (const code of ["hosted_runtime_not_offered", "agent_runtime_provider_disabled", "agent_runtime_provider_not_configured"]) {
    assert.ok(isRefusalCode(code), code);
    for (const status of [400, 403, 404, 409]) {
      assert.equal(hostedPanelHidden(refusal(status, { error: "Agent is not a cloud agent", code }), [400]), true, `${code} ${status}`);
    }
  }
});

test("an older Server's body (unlisted code or none): any 4xx but 429 and the shown statuses hides", () => {
  assert.equal(hostedPanelHidden(refusal(404, { error: "Agent is not a cloud agent", code: "hosted_runtime_missing" })), true);
  assert.equal(hostedPanelHidden(refusal(403, { error: "nope" })), true);
  assert.equal(hostedPanelHidden(refusal(409, { code: "hosted_runtime_model_not_ready" })), true, "not provisioned yet: nothing until it is");
  assert.equal(hostedPanelHidden(refusal(400, { code: "hosted_runtime_usage_bad_request" }), [400]), false, "a bad range is shown");
  assert.equal(hostedPanelHidden(refusal(429, { code: "hosted_runtime_not_offered" })), false, "a 429 is shown");
  assert.equal(hostedPanelHidden(refusal(502, { code: "hosted_runtime_not_offered" })), false, "a 5xx is shown");
  assert.equal(hostedPanelHidden(new Error("network")), false);
});
