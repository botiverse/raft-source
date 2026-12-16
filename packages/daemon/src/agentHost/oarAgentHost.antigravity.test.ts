// Antigravity on the OAR host: a session OAR can't find (`ResumeCwdError`
// `not_listed`, a legacy driver id `agy` never lists) or one `agy` lists under
// another folder (`other_cwd`, #proj-raft-computer:#151) starts a new OAR
// session here; an unconfirmed or unexplained cwd refusal is handed back to the
// driver as before.
import assert from "node:assert/strict";
import { scriptedRuntime } from "@botiverse/oar/testing";
import { harness, makeConfig, message, request, until } from "../testing/oarAgentHostHarness";
import { ANTIGRAVITY_SESSION_ELSEWHERE_TEXT, ANTIGRAVITY_SESSION_NOT_LISTED_TEXT, modelCatalogTraceAttrs, modelConfirmationFailure, type OarAgentHostDeps } from "./oarAgentHost";
import { antigravityOarLaunch } from "./oarAntigravityLaunch";

/** The real Antigravity launch shape, with a fixed command and environment. */
const antigravityDeps: Partial<OarAgentHostDeps> = {
  prepareLaunch: async (ctx) => antigravityOarLaunch(ctx, { command: "/usr/local/bin/agy", env: {} }, {}),
};
const antigravityConfig = (overrides: Parameters<typeof makeConfig>[0] = {}) => makeConfig({ runtime: "antigravity", ...overrides });

/** OAR's `ResumeCwdError`: an `UnsupportedOptionError` on `cwd` (its name stays the base class's) with a reason. */
const resumeCwdError = (reason: string) => Object.assign(
  new Error(`cannot confirm the saved directory of session driver-1; this runtime resumes in its saved directory, so open a new session instead`),
  { name: "UnsupportedOptionError", option: "cwd", reason, sessionId: "driver-1", requestedCwd: "/work/agent-1" },
);

for (const [reason, text] of [["not_listed", ANTIGRAVITY_SESSION_NOT_LISTED_TEXT], ["other_cwd", ANTIGRAVITY_SESSION_ELSEWHERE_TEXT]] as const) test(`a session agy doesn't list (not_listed: the legacy driver's id) or lists under another folder (other_cwd) starts a new OAR session here, told in the Activity Log: ${reason}`, async () => {
  const opened: Array<string | undefined> = [];
  const inputs: string[] = [];
  const fresh = scriptedRuntime({ turn: (turn) => { inputs.push(turn.input); turn.say("ok"); } });
  const h = await harness({
    deps: {
      ...antigravityDeps,
      openSession: async (launch) => {
        opened.push(launch.options.resume);
        if (launch.options.resume) throw resumeCwdError(reason);
        return fresh.session({ kind: "available", via: "bundled" }, launch.options);
      },
    },
  });
  try {
    const outcome = await h.host.start(request({ config: antigravityConfig({ sessionId: "driver-1" }), wakeMessage: message("m-1") }));
    assert.deepEqual(outcome, { kind: "started" });
    assert.deepEqual(opened, ["driver-1", undefined], "one refused resume, then a fresh open");
    const event = h.events.find((e) => e.name === "daemon.agent.oar.resume_elsewhere_new_session");
    assert.equal(event?.attrs.runtime, "antigravity");
    assert.equal(event?.attrs.resume_cwd_reason, reason);
    assert.equal(h.events.some((e) => e.name === "daemon.agent.oar.fallback"), false, "not handed back");
    assert.deepEqual(h.framesOf("agent:session:invalidate").map((frame) => [frame.sessionId, frame.reason]), [["driver-1", "runtime_host_migration"]]);
    await until(() => inputs.length > 0, "the new session's first input");
    await until(() => h.framesOf("agent:activity").some((frame) => frame.entries?.some((entry) => entry.kind === "system" && entry.text === text)), "the Activity Log row");
    assert.ok(h.framesOf("agent:activity").every((frame) => frame.runtimeError === undefined), "not an error");
  } finally {
    await h.cleanup();
  }
});

test("an unconfirmed or unexplained cwd refusal (listing_unavailable, cwd_unreported, no reason) is handed back to the driver on the same session", async () => {
  for (const reason of ["listing_unavailable", "cwd_unreported", undefined]) {
    const opened: Array<string | undefined> = [];
    const h = await harness({
      deps: {
        ...antigravityDeps,
        openSession: async (launch) => {
          opened.push(launch.options.resume);
          throw reason ? resumeCwdError(reason) : Object.assign(new Error("cwd refused"), { name: "UnsupportedOptionError", option: "cwd" });
        },
      },
    });
    try {
      const outcome = await h.host.start(request({ config: antigravityConfig({ sessionId: "driver-1" }) }));
      assert.equal(outcome.kind, "fallback", String(reason));
      if (outcome.kind !== "fallback") continue;
      assert.equal(outcome.reason, "resume_failed:UnsupportedOptionError");
      assert.equal(outcome.request.config.sessionId, "driver-1");
      assert.deepEqual(opened, ["driver-1"]);
      assert.deepEqual(h.framesOf("agent:session:invalidate"), []);
      // The fallback says which option OAR refused and, for a cwd refusal, why.
      const fallback = h.events.find((e) => e.name === "daemon.agent.oar.fallback");
      assert.equal(fallback?.attrs.refused_option, "cwd");
      assert.equal(fallback?.attrs.resume_cwd_reason, reason);
      assert.equal(fallback?.attrs.requestedCwd, undefined, "no path in the trace");
      assert.equal(fallback?.attrs.sessionId, undefined);
    } finally {
      await h.cleanup();
    }
  }
});

// #oar-raft:#25: the agent's model left the agy account (OAR `ModelConfirmationError`).
test("a model agy no longer confirms fails the start here as an unusable model, naming the models agy offers", async () => {
  const modelGone = Object.assign(new Error("agy reported a different model"), {
    name: "ModelConfirmationError",
    requested: "gemini-4-hydrogen",
    reported: "gemini-3.8-flash",
    catalogSelectorIds: ["gemini-3.8-flash", "gemini-4-carbon-medium"],
  });
  const h = await harness({ deps: { ...antigravityDeps, openSession: async () => { throw modelGone; } } });
  try {
    const outcome = await h.host.start(request({ config: antigravityConfig({ model: "gemini-4-hydrogen" }) }));
    assert.equal(outcome.kind, "fallback");
    if (outcome.kind !== "fallback") return;
    assert.equal(outcome.reason, "open_failed:ModelConfirmationError");
    assert.equal(outcome.failHereReason, "model_unsupported", "not handed to the legacy driver, which passes the same model");
    assert.equal(
      outcome.failHere,
      "Antigravity CLI on this Computer no longer offers the model \"gemini-4-hydrogen\". Choose another model in the agent's settings. Available: gemini-3.8-flash, gemini-4-carbon-medium.",
    );
    const fallback = h.events.find((e) => e.name === "daemon.agent.oar.fallback");
    assert.equal(fallback?.attrs.model_catalog_state, "excludes_model");
    assert.equal(JSON.stringify(fallback?.attrs).includes("gemini-4-carbon-medium"), false, "no catalog ids in the trace");
  } finally {
    await h.cleanup();
  }
});

// #proj-runtime:#109: an empty catalog (signed out, network issue, or older CLI) is not evidence the model is gone.
test("an empty agy model catalog falls back instead of failing as model_unsupported", async () => {
  const emptyCatalog = Object.assign(new Error("Antigravity could not confirm model gemini-4-neon; native model=unreported, thought_level=unreported"), {
    name: "ModelConfirmationError",
    requested: "gemini-4-neon",
    reported: null,
    catalogSelectorIds: [],
  });
  const h = await harness({ deps: { ...antigravityDeps, openSession: async () => { throw emptyCatalog; } } });
  try {
    const outcome = await h.host.start(request({ config: antigravityConfig({ model: "gemini-4-neon" }) }));
    assert.equal(outcome.kind, "fallback");
    if (outcome.kind !== "fallback") return;
    assert.equal(outcome.reason, "open_failed:ModelConfirmationError");
    assert.equal(outcome.failHere, undefined, "falls back to legacy driver rather than blaming the model");
    assert.equal(outcome.failHereReason, undefined);
    // #proj-raft-computer:#151: the fallback says which catalog case it was.
    const fallback = h.events.find((e) => e.name === "daemon.agent.oar.fallback");
    assert.equal(fallback?.attrs.model_catalog_state, "empty");
  } finally {
    await h.cleanup();
  }
});

test("only a gone model with a non-empty catalog that does not name it is a model-gone failure (any OAR runtime, e.g. Antigravity or Qoder)", () => {
  const gone = (details: Record<string, unknown>) => Object.assign(new Error("x"), { name: "ModelConfirmationError", ...details });
  // Empty catalog says nothing about the model (signed out, network issue, or older CLI without ACP model options).
  assert.equal(modelConfirmationFailure("antigravity", "m-1", gone({ requested: "m-1", catalogSelectorIds: [] })), null);
  assert.equal(modelConfirmationFailure("antigravity", "m-1", gone({ requested: "m-1", catalogSelectorIds: ["", 123] })), null);
  assert.equal(modelConfirmationFailure("qoder", "ultimate", gone({ requested: "ultimate", catalogSelectorIds: [] })), null);
  // Qoder also populates catalogSelectorIds on ModelConfirmationError (#oar-raft:#50 D8).
  const qoderGone = modelConfirmationFailure("qoder", "old-model", gone({ requested: "old-model", catalogSelectorIds: ["ultimate", "qfmodel"] }));
  assert.ok(qoderGone?.includes('no longer offers the model "old-model"'), String(qoderGone));
  assert.ok(qoderGone?.includes("Available: ultimate, qfmodel."), String(qoderGone));
  // No catalog read (e.g. Codex keeping its own model), or one that still lists the model (or the model a level-suffixed id names): not evidence it is gone.
  assert.equal(modelConfirmationFailure("antigravity", "m-1", gone({ requested: "m-1" })), null);
  assert.equal(modelConfirmationFailure("codex", "gpt-x", gone({ requested: "gpt-x", reported: "gpt-y" })), null);
  assert.equal(modelConfirmationFailure("antigravity", "m-1", gone({ requested: "m-1", catalogSelectorIds: ["m-1", "m-2"] })), null);
  assert.equal(modelConfirmationFailure("antigravity", "m-1-xhigh", gone({ requested: "m-1-xhigh", catalogSelectorIds: ["m-1"] })), null);
  assert.equal(modelConfirmationFailure("antigravity", "m-1", new Error("boom")), null);
});

// #proj-raft-computer:#151: the catalog case of a ModelConfirmationError, for the fallback trace.
test("model_catalog_state says absent, empty, names_model or excludes_model, by the same match as the model-gone failure", () => {
  const gone = (details: Record<string, unknown>) => Object.assign(new Error("x"), { name: "ModelConfirmationError", ...details });
  assert.deepEqual(modelCatalogTraceAttrs("m-1", gone({ requested: "m-1" })), { model_catalog_state: "absent" });
  assert.deepEqual(modelCatalogTraceAttrs(undefined, gone({})), { model_catalog_state: "absent" });
  assert.deepEqual(modelCatalogTraceAttrs("m-1", gone({ requested: "m-1", catalogSelectorIds: [] })), { model_catalog_state: "empty" });
  assert.deepEqual(modelCatalogTraceAttrs("m-1", gone({ requested: "m-1", catalogSelectorIds: ["", 123] })), { model_catalog_state: "empty" });
  assert.deepEqual(modelCatalogTraceAttrs("m-1", gone({ requested: "m-1", catalogSelectorIds: ["m-1", "m-2"] })), { model_catalog_state: "names_model" });
  // A requested id with a level suffix is the listed base model's, as in modelConfirmationFailure.
  assert.deepEqual(modelCatalogTraceAttrs("m-1-xhigh", gone({ requested: "m-1-xhigh", catalogSelectorIds: ["m-1"] })), { model_catalog_state: "names_model" });
  assert.deepEqual(modelCatalogTraceAttrs("old", gone({ requested: "old", catalogSelectorIds: ["m-1"] })), { model_catalog_state: "excludes_model" });
  // The launch's model stands in when the error does not name one.
  assert.deepEqual(modelCatalogTraceAttrs("old", gone({ catalogSelectorIds: ["m-1"] })), { model_catalog_state: "excludes_model" });
  // Nothing names the requested model and the catalog is not empty: no claim.
  assert.deepEqual(modelCatalogTraceAttrs(undefined, gone({ catalogSelectorIds: ["m-1"] })), {});
  assert.deepEqual(modelCatalogTraceAttrs("m-1", new Error("boom")), {});
  // excludes_model is exactly the case modelConfirmationFailure names.
  assert.ok(modelConfirmationFailure("antigravity", "old", gone({ requested: "old", catalogSelectorIds: ["m-1"] })));
});
