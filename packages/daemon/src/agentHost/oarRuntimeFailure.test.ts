import assert from "node:assert/strict";
import { harness, makeConfig, request } from "../testing/oarAgentHostHarness";
import {
  describeOarRuntimeFailure,
  oarRuntimeFailureFields,
  oarRuntimeFailureStartFailure,
  oarRuntimeFailureTraceAttrs,
} from "./oarRuntimeFailure";

/** What OAR 0.141.x throws for opencode 1.18.30 with a model it does not have (oar#1270). */
function runtimeFailure(failure: string, reason = "Invalid params: model not found: magpie/auto/gpt-6-luna"): Error {
  const error = new Error(reason, {
    cause: {
      method: "session/set_config_option",
      native: { code: -32602, message: "Invalid params", data: { providerId: "magpie", modelId: "auto/gpt-6-luna" } },
    },
  });
  error.name = "RuntimeFailureError";
  return Object.assign(error, { failure, reason });
}

test("the fields of a RuntimeFailureError are read, message and cause included (non-enumerable on an Error)", () => {
  const fields = oarRuntimeFailureFields(runtimeFailure("model_unavailable"));
  assert.deepEqual(fields, {
    failure: "model_unavailable",
    reason: "Invalid params: model not found: magpie/auto/gpt-6-luna",
    method: "session/set_config_option",
    nativeCode: -32602,
  });
  assert.equal(
    describeOarRuntimeFailure(fields!),
    "model_unavailable: Invalid params: model not found: magpie/auto/gpt-6-luna (session/set_config_option -32602)",
  );
  assert.deepEqual(oarRuntimeFailureTraceAttrs(runtimeFailure("model_unavailable")), {
    oar_failure: "model_unavailable",
    oar_native_method: "session/set_config_option",
    oar_native_code: -32602,
  });
  assert.equal(oarRuntimeFailureFields(new Error("boom")), null);
  assert.deepEqual(oarRuntimeFailureTraceAttrs(new Error("boom")), {});
});

test("the runtime's words in the sentence are redacted", () => {
  const secret = "sk-ant-api03-" + "a".repeat(40);
  const failHere = oarRuntimeFailureStartFailure("opencode", "m", runtimeFailure("model_unavailable", `model not found (key ${secret})`))?.failHere ?? "";
  assert.ok(!failHere.includes(secret), failHere);
});

test("model_unavailable and auth fail on the OAR host; any other failure hands back as before", () => {
  assert.deepEqual(oarRuntimeFailureStartFailure("opencode", "magpie/auto/gpt-6-luna", runtimeFailure("model_unavailable")), {
    failHere: "OpenCode on this Computer cannot use the agent's model \"magpie/auto/gpt-6-luna\" (Invalid params: model not found: magpie/auto/gpt-6-luna). Choose another model in the agent's settings, then retry.",
    failHereReason: "model_unsupported",
  });
  assert.equal(oarRuntimeFailureStartFailure("opencode", undefined, runtimeFailure("auth", "not logged in"))?.failHereReason, "runtime_login_required");
  assert.equal(oarRuntimeFailureStartFailure("cursor", undefined, runtimeFailure("auth", "not logged in")), null, "the Cursor CLI has its own login (#118)");
  assert.equal(oarRuntimeFailureStartFailure("kimi", undefined, runtimeFailure("auth", "not logged in")), null);
  assert.equal(oarRuntimeFailureStartFailure("opencode", undefined, runtimeFailure("unknown", "crashed")), null);
  assert.equal(oarRuntimeFailureStartFailure("opencode", undefined, new Error("spawn opencode ENOENT")), null);
});

test("an open that OAR fails as model_unavailable is kept on the OAR host with the model sentence (oar#1270)", async () => {
  const h = await harness({ openSession: async () => { throw runtimeFailure("model_unavailable"); } });
  try {
    const outcome = await h.host.start(request({ config: makeConfig({ model: "magpie/auto/gpt-6-luna" }) }));
    assert.equal(outcome.kind, "fallback");
    if (outcome.kind !== "fallback") return;
    assert.equal(outcome.reason, "open_failed:RuntimeFailureError");
    assert.equal(outcome.failHereReason, "model_unsupported", "not handed to the legacy host, which passes the same model");
    assert.match(outcome.failHere ?? "", /cannot use the agent's model "magpie\/auto\/gpt-6-luna"/);
  } finally {
    await h.cleanup();
  }
});
