// #proj-runtime:#93: freshly opened (and wake-recycled) OAR sessions are not
// reported (`agent:session`) or persisted as resumable (`lastSessions`,
// `sessionSpecs`, `sessionSummaries`) until they produce real model/turn
// progress. A session held at start for a provider limit (`heldFirstInput`) or
// failing turn 1 with zero model output never had a turn materialize on disk
// (e.g. Codex rollout in `~/.codex/sessions`), so stopping it (config change,
// explicit stop) must not leave a ghost session id that later fails resume with
// `SessionNotFoundError` (`session_needs_reset`).
import assert from "node:assert/strict";
import path from "node:path";
import { test } from "vitest";
import type { AgentConfig } from "@botiverse/raft-shared";
import { LastSessionStore } from "../lastSessionStore";
import type { CredentialAccount } from "../credentialSource";
import { ProviderLimitLedger } from "../providerLimitLedger";
import { WakeRecycleFailureMemory } from "../wakeSessionRecycle";
import { SessionSummaryStore } from "./oarSessionSummary";
import { codexShared, harness, limitEvents, message, request, startRequest, until, withFailure, type Harness } from "../testing/oarAgentHostHarness";

const HOUR_MS = 60 * 60_000;
const OLD_SESSION = "sess-codex-prior";
const SMALL_THRESHOLD = { RAFT_WAKE_RECYCLE_MIN_CONTEXT_TOKENS: "50" };

const codexRecycleConfig = (overrides: Partial<AgentConfig> = {}): AgentConfig =>
  codexShared({ sessionId: OLD_SESSION, envVars: SMALL_THRESHOLD, wakeRecycleOar: true, ...overrides });

async function seedColdSummary(h: Harness, offset: { ms: number }): Promise<void> {
  assert.deepEqual(
    await h.host.start(request({ agentId: "agent-1", config: codexRecycleConfig(), launchId: "launch-seed", wakeMessage: message("m-seed") })),
    { kind: "started" },
  );
  await until(() => h.framesOf("agent:turn:ended").length > 0, "seed turn ended");
  await until(() => h.sessions[0]!.status().value.kind === "idle", "seed idle");
  await h.host.stopAgent("agent-1", { wait: true, silent: true });
  offset.ms = 2 * HOUR_MS;
}

test("#proj-runtime:#93: wake-recycled start held for provider limit does not report empty session or wipe prior summary before config-change stop", async () => {
  const offset = { ms: 0 };
  const ledger = new ProviderLimitLedger();
  const failures = new WakeRecycleFailureMemory();
  let lastSessions!: LastSessionStore;
  let summaries!: SessionSummaryStore;
  const h = await harness({
    deps: {
      now: () => Date.now() + offset.ms,
      providerLimits: ledger,
      wakeRecycleFailures: failures,
    },
  });
  try {
    lastSessions = new LastSessionStore(h.dataDir);
    summaries = new SessionSummaryStore(path.join(h.dataDir, ".daemon-state", "agent-session-summaries"));
    await seedColdSummary(h, offset);
    const sessionsBeforeRecycle = h.framesOf("agent:session").length;
    assert.equal(summaries.read("agent-1")?.sessionId, OLD_SESSION, "precondition: prior summary stored");

    const now = Date.now() + offset.ms;
    ledger.record(
      "shared:codex",
      { attempts: 1, reason: "rate_limited", untilMs: now + 30 * 60_000, providerLimitKind: "quota_exhausted", recordedAtMs: now },
      { host: "legacy" },
    );

    h.waiting.set("agent-1", ["launch-recycle-held"]);
    assert.deepEqual(
      await h.host.start(request({ agentId: "agent-1", config: codexRecycleConfig(), launchId: "launch-recycle-held", wakeMessage: message("m-2") })),
      { kind: "started" },
    );
    assert.equal(h.opened[1]!.options.resume, undefined, "wake recycle opened a fresh session");
    assert.ok(h.events.some((e) => e.name === "daemon.agent.oar.first_input" && e.attrs.outcome === "held_for_provider_limit"));
    assert.equal(h.framesOf("agent:runtime:ready").length, 2, "runtime ready still reported while held");
    assert.equal(h.framesOf("agent:session").length, sessionsBeforeRecycle, "empty held recycled session is not reported to server");
    assert.equal(h.host.getAgentSessionId("agent-1"), null, "getAgentSessionId withholds unreported recycled session");

    // Config change arrives while held (Argus 06:00Z): idle session stops without ever reporting the empty session.
    h.host.applyConfig("agent-1", codexRecycleConfig({ envVars: { ...SMALL_THRESHOLD, EXTRA: "1" } }), 2);
    await until(() => h.events.some((e) => e.name === "daemon.agent.spec_restart_stop"), "spec stop");
    await h.host.unwound("agent-1");

    assert.equal(h.framesOf("agent:session").length, sessionsBeforeRecycle, "empty recycled session was never reported");
    assert.equal(lastSessions.read("agent-1")?.sessionId, OLD_SESSION, "lastSessions kept prior session");
    assert.equal(summaries.read("agent-1")?.sessionId, OLD_SESSION, "summary on disk kept prior session");
  } finally {
    await h.cleanup();
  }
});

test("#proj-runtime:#93: wake-recycled start held for provider limit reports its new session once the limit releases and model produces output", async () => {
  const offset = { ms: 0 };
  const ledger = new ProviderLimitLedger();
  let releaseSecondTurn!: () => void;
  const secondTurnDone = new Promise<void>((resolve) => { releaseSecondTurn = resolve; });
  let turns = 0;
  const h = await harness({
    deps: {
      now: () => Date.now() + offset.ms,
      providerLimits: ledger,
    },
    turn: async (turn) => {
      turns += 1;
      turn.say("hello");
      if (turns === 2) await secondTurnDone;
    },
  });
  try {
    const lastSessions = new LastSessionStore(h.dataDir);
    await seedColdSummary(h, offset);
    const sessionsBeforeRecycle = h.framesOf("agent:session").length;
    const now = Date.now() + offset.ms;
    ledger.record(
      "shared:codex",
      { attempts: 1, reason: "rate_limited", untilMs: now + 30 * 60_000, providerLimitKind: "quota_exhausted", recordedAtMs: now },
      { host: "legacy" },
    );

    h.waiting.set("agent-1", ["launch-recycle-release"]);
    assert.deepEqual(
      await h.host.start(request({ agentId: "agent-1", config: codexRecycleConfig(), launchId: "launch-recycle-release", wakeMessage: message("m-2") })),
      { kind: "started" },
    );
    assert.equal(h.framesOf("agent:session").length, sessionsBeforeRecycle, "held until limit lifts and output arrives");

    ledger.release("shared:codex", "credentials_changed", { host: "legacy" });
    await until(() => h.framesOf("agent:session").length === sessionsBeforeRecycle + 1, "reported on first model output");
    const newSessionId = h.sessions[1]!.id;
    assert.equal(h.framesOf("agent:session").at(-1)!.sessionId, newSessionId);
    assert.equal(h.host.getAgentSessionId("agent-1"), newSessionId);
    assert.equal(lastSessions.read("agent-1")?.sessionId, newSessionId);
    releaseSecondTurn();
  } finally {
    releaseSecondTurn();
    await h.cleanup();
  }
});

test("#proj-runtime:#93: fresh non-recycled session held for provider limit is never reported or persisted across a config-change stop", async () => {
  const ledger = new ProviderLimitLedger();
  const h = await harness({ deps: { providerLimits: ledger } });
  try {
    const lastSessions = new LastSessionStore(h.dataDir);
    const now = Date.now();
    ledger.record(
      "shared:codex",
      { attempts: 1, reason: "rate_limited", untilMs: now + 30 * 60_000, providerLimitKind: "quota_exhausted", recordedAtMs: now },
      { host: "legacy" },
    );

    assert.deepEqual(await h.host.start(startRequest("agent-1", codexShared({ sessionId: null }))), { kind: "started" });
    assert.equal(h.framesOf("agent:runtime:ready").length, 1);
    assert.equal(h.framesOf("agent:session").length, 0, "fresh held session not reported");
    assert.equal(h.host.getAgentSessionId("agent-1"), null);
    assert.equal(lastSessions.read("agent-1"), null, "lastSessions not written");

    h.host.applyConfig("agent-1", codexShared({ sessionId: null, envVars: { EXTRA: "1" } }), 2);
    await until(() => h.events.some((e) => e.name === "daemon.agent.spec_restart_stop"), "spec stop");
    await h.host.unwound("agent-1");

    assert.equal(h.framesOf("agent:session").length, 0, "never reported before stop");
    assert.equal(lastSessions.read("agent-1"), null, "still not persisted on release");
  } finally {
    await h.cleanup();
  }
});

test("#proj-runtime:#93: fresh non-recycled session whose first turn fails on quota with zero output is not reported; next start with output reports normally", async () => {
  const ledger = new ProviderLimitLedger();
  let failQuota = true;
  const h = await harness({
    deps: { providerLimits: ledger },
    wrapSession: (session) => withFailure(session, "quota"),
    turn: (turn) => {
      if (failQuota) throw new Error("You have reached your usage limit.");
      turn.say("hello");
    },
  });
  try {
    const lastSessions = new LastSessionStore(h.dataDir);
    const summaries = new SessionSummaryStore(path.join(h.dataDir, ".daemon-state", "agent-session-summaries"));
    assert.deepEqual(await h.host.start(startRequest("agent-1", codexShared({ sessionId: null }))), { kind: "started" });
    await until(() => limitEvents(h, "agent-1").length > 0, "quota recorded");
    await until(() => h.sessions[0]!.status().value.kind === "idle", "idle after failed turn");

    assert.equal(h.framesOf("agent:session").length, 0, "zero-output failed fresh session not reported");
    assert.equal(h.host.getAgentSessionId("agent-1"), null);
    assert.equal(h.host.hostedSession("agent-1")?.sessionId, null, "hostedSession withholds unmaterialized session id");
    assert.equal(lastSessions.read("agent-1"), null);
    assert.equal(summaries.read("agent-1"), null, "session summary not written to disk before model progress");

    // Config change stops the idle zero-output session; server still has sessionId=null.
    h.host.applyConfig("agent-1", codexShared({ sessionId: null, envVars: { EXTRA: "1" } }), 2);
    await until(() => h.events.some((e) => e.name === "daemon.agent.spec_restart_stop"), "spec stop");
    await h.host.unwound("agent-1");
    assert.equal(h.framesOf("agent:session").length, 0);
    assert.equal(lastSessions.read("agent-1"), null);
    assert.equal(summaries.read("agent-1"), null);

    // Quota clears; next fresh start produces output and reports its session id.
    failQuota = false;
    ledger.release("shared:codex", "credentials_changed", { host: "legacy" });
    h.waiting.set("agent-1", ["launch-2"]);
    assert.deepEqual(await h.host.start(request({ launchId: "launch-2", config: codexShared({ sessionId: null, envVars: { EXTRA: "1" } }) })), { kind: "started" });
    await until(() => h.framesOf("agent:session").length === 1, "reported once turn 1 outputs");
    assert.equal(h.framesOf("agent:session")[0]!.sessionId, h.sessions[1]!.id);
    assert.equal(h.host.getAgentSessionId("agent-1"), h.sessions[1]!.id);
    assert.equal(lastSessions.read("agent-1")?.sessionId, h.sessions[1]!.id);
    assert.equal(summaries.read("agent-1")?.sessionId, h.sessions[1]!.id, "session summary flushed on model progress");
  } finally {
    await h.cleanup();
  }
});

test("#proj-runtime:#93: wake-recycled turn-1 zero-output failure preserves prior summary on disk and hides session id from stop profile report", async () => {
  const offset = { ms: 0 };
  const ledger = new ProviderLimitLedger();
  const profileReports: Array<{ reason: string; sessionId: string | null }> = [];
  let failTurn = false;
  const h = await harness({
    deps: {
      now: () => Date.now() + offset.ms,
      providerLimits: ledger,
      sendRuntimeProfileReport: (_agentId, hosted, reason) => {
        profileReports.push({ reason, sessionId: hosted.sessionId });
      },
    },
    wrapSession: (session) => withFailure(session, "quota"),
    turn: (turn) => {
      if (failTurn) throw new Error("You have reached your usage limit.");
      turn.say("hello");
    },
  });
  try {
    const lastSessions = new LastSessionStore(h.dataDir);
    const summaries = new SessionSummaryStore(path.join(h.dataDir, ".daemon-state", "agent-session-summaries"));
    await seedColdSummary(h, offset);
    const sessionsBeforeRecycle = h.framesOf("agent:session").length;
    profileReports.length = 0;

    // Prompted (not held) wake-recycled turn 1 fails with zero output.
    failTurn = true;
    h.waiting.set("agent-1", ["launch-recycle-fail-turn1"]);
    assert.deepEqual(
      await h.host.start(request({ agentId: "agent-1", config: codexRecycleConfig(), launchId: "launch-recycle-fail-turn1", wakeMessage: message("m-2") })),
      { kind: "started" },
    );
    // Align clock with scriptedRuntime's Date.now() after the 2h cold-gap start so turn-end cold-idle does not auto-stop before we inspect hostedSession.
    offset.ms = 0;
    await until(() => limitEvents(h, "agent-1").length > 0, "quota recorded");
    await until(() => h.sessions[1]!.status().value.kind === "idle", "idle after failed recycled turn 1");

    assert.equal(h.framesOf("agent:session").length, sessionsBeforeRecycle, "unmaterialized recycled session not reported");
    assert.equal(h.host.hostedSession("agent-1")?.sessionId, null, "hostedSession hides unmaterialized recycled session");
    assert.equal(lastSessions.read("agent-1")?.sessionId, OLD_SESSION, "lastSessions preserves prior session");
    assert.equal(summaries.read("agent-1")?.sessionId, OLD_SESSION, "disk summary preserves prior session across prompted turn-1 failure");
    assert.equal(profileReports.filter((r) => r.reason === "session_init").length, 0, "session_init profile report deferred until progress");

    await h.host.stopAgent("agent-1", { wait: true });
    assert.equal(summaries.read("agent-1")?.sessionId, OLD_SESSION, "stop does not overwrite prior summary");
    const stopReports = profileReports.filter((r) => r.reason === "stop");
    assert.ok(stopReports.length > 0, "stop profile report emitted");
    assert.equal(stopReports.at(-1)!.sessionId, null, "stop profile report does not leak unmaterialized session id");
  } finally {
    await h.cleanup();
  }
});

test("#proj-runtime:#93: fresh non-recycled session restarting after a zero-output turn-1 failure opens a fresh session instead of resuming", async () => {
  const ledger = new ProviderLimitLedger();
  const account: { current: CredentialAccount } = { current: { kind: "known", digest: "digest-A" } };
  let failTurn = true;
  const h = await harness({
    deps: { providerLimits: ledger, credentialAccountReader: () => account.current },
    wrapSession: (session) => withFailure(session, "auth"),
    turn: (turn) => {
      if (failTurn) throw new Error("Your access token could not be refreshed. Please sign in again.");
      turn.say("recovered");
    },
  });
  try {
    assert.deepEqual(
      await h.host.start(request({
        agentId: "agent-1",
        launchId: "launch-1",
        config: codexShared({ sessionId: null }),
        wakeMessage: message("m-1"),
      })),
      { kind: "started" },
    );
    await until(() => h.events.some((e) => e.name === "daemon.agent.credential_invalid.recorded"), "auth failure recorded");
    await until(() => h.sessions[0]!.status().value.kind === "idle", "idle after zero-output failure");

    // Queue a delivery while invalid, then switch credential account (`restartAfterEnd`).
    failTurn = false;
    await h.host.deliverMessage("agent-1", message("m-2"), {});
    account.current = { kind: "known", digest: "digest-B" };
    ledger.releaseInvalid("shared:codex", "credentials_changed", { host: "legacy" });

    await until(() => h.opened.length === 2, "restarted session opened");
    assert.equal(h.opened[1]!.options.resume, undefined, "restartAfterEnd must not resume an unmaterialized fresh session");
    await until(() => h.framesOf("agent:session").length === 1, "restarted session reported once it outputs");
    assert.equal(h.framesOf("agent:session")[0]!.sessionId, h.sessions[1]!.id);
  } finally {
    await h.cleanup();
  }
});
