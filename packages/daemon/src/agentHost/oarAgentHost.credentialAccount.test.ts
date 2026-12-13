// Reconciler step 15 (task #48), on the OAR host as on the legacy host
// (agentProcessManager.credentialAccount.test.ts): a held credential released
// for a credentials change that now signs in as another account ends the
// idle session and starts the agent again on it with the held deliveries;
// the same account only releases (held deliveries go to the same session).
import assert from "node:assert/strict";
import path from "node:path";
import { ProviderLimitLedger } from "../providerLimitLedger";
import { ProviderLimitLedgerService } from "../providerLimitLedgerService";
import { StickyFailureRecords } from "../stickyFailureRecords";
import type { CredentialAccount } from "../credentialSource";
import { codexShared, harness, makeConfig, message, sleep, startRequest, until, withFailure, type Harness } from "../testing/oarAgentHostHarness";

async function accountHarness(account: { current: CredentialAccount }): Promise<{ h: Harness; ledger: ProviderLimitLedger; turnInputs: Map<string, string[]> }> {
  const ledger = new ProviderLimitLedger();
  const turnInputs = new Map<string, string[]>();
  const h = await harness({
    turn: (turn) => {
      const agentId = path.basename(String(turn.options.cwd));
      const seen = [...(turnInputs.get(agentId) ?? []), turn.input];
      turnInputs.set(agentId, seen);
      if (seen.length === 1) throw new Error("Your access token could not be refreshed. Please sign in again.");
      turn.say("ok");
    },
    wrapSession: (session) => withFailure(session, "auth"),
    deps: { providerLimits: ledger, credentialAccountReader: () => account.current },
  });
  return { h, ledger, turnInputs };
}

const known = (id: string): CredentialAccount => ({ kind: "known", digest: `digest-${id}` });
const eventsNamed = (h: Harness, name: string) => h.events.filter((event) => event.name === name);

async function heldOarAgent(h: Harness, turnInputs: Map<string, string[]>): Promise<void> {
  await h.host.start(startRequest("agent-1", codexShared({ sessionId: "sess-existing" })));
  await until(() => eventsNamed(h, "daemon.agent.credential_invalid.recorded").length > 0, "the invalid credential");
  assert.equal(await h.host.deliverMessage("agent-1", message("m-held")), true);
  await sleep(50);
  assert.equal(turnInputs.get("agent-1")?.length, 1, "held");
}

test("OAR: released for a credentials change as another account, the idle session ends and the agent starts again with the held delivery", async () => {
  const account = { current: known("A") };
  const { h, ledger, turnInputs } = await accountHarness(account);
  try {
    await heldOarAgent(h, turnInputs);
    const opens = h.opened.length;
    account.current = known("B");
    ledger.releaseInvalid("shared:codex", "credentials_changed", { host: "legacy" });

    await until(() => h.opened.length > opens, "a new session opened");
    assert.ok(h.opened.at(-1)?.options.resume, "it resumes the session");
    await until(() => (turnInputs.get("agent-1") ?? []).some((input) => input.includes("m-held")), "the held delivery in the new session");
    assert.deepEqual(eventsNamed(h, "daemon.agent.credential_account.restart").map((event) => event.attrs), [{
      agentId: "agent-1", runtime: "codex", launchId: "launch-agent-1", release_cause: "credentials_changed",
      account_changed: true, account_unknown: false, held_count: 1, host: "oar",
    }]);
    assert.equal(eventsNamed(h, "daemon.agent.spec_restart_stop").at(-1)?.attrs.drift, "credential_account");
    assert.equal(eventsNamed(h, "daemon.agent.oar.restart_scheduled").at(-1)?.attrs.cause, "credential_account");
  } finally {
    await h.cleanup();
  }
});

test("OAR: the same account signed in again only releases: the held delivery goes to the same session", async () => {
  const account = { current: known("A") };
  const { h, ledger, turnInputs } = await accountHarness(account);
  try {
    await heldOarAgent(h, turnInputs);
    const opens = h.opened.length;
    ledger.releaseInvalid("shared:codex", "credentials_changed", { host: "legacy" });
    await until(() => (turnInputs.get("agent-1")?.length ?? 0) === 2, "the held delivery's turn");
    assert.equal(h.opened.length, opens, "no new session");
    assert.deepEqual(eventsNamed(h, "daemon.agent.credential_account.restart"), []);
    assert.equal(eventsNamed(h, "daemon.agent.credential_invalid.released").at(-1)?.attrs.account_check, "same_account");
  } finally {
    await h.cleanup();
  }
});

// #triage:#263: a delivery held for the old runtime's credential or usage limit
// kept the session "not idle", so a switch to another runtime waited for that
// hold to lift. A drift that drops the session ends it now; the server's next
// start takes the held delivery to the new runtime.
test("OAR: a held delivery does not hold a switch to another runtime; the session ends and leaves the host", async () => {
  const account = { current: known("A") };
  const { h, turnInputs } = await accountHarness(account);
  try {
    await heldOarAgent(h, turnInputs);
    h.host.applyConfig("agent-1", makeConfig({ runtime: "claude", model: "sonnet" }), 2);
    await until(() => eventsNamed(h, "daemon.agent.spec_restart_stop").length > 0, "the spec stop");
    assert.ok(String(eventsNamed(h, "daemon.agent.spec_restart_stop").at(-1)?.attrs.drift).split(",").includes("runtime"));
    assert.equal(h.host.owns("agent-1"), false, "handed to the server's next start");
  } finally {
    await h.cleanup();
  }
});

const antigravityShared = (overrides: Partial<ReturnType<typeof makeConfig>> = {}) =>
  makeConfig({ runtime: "antigravity", model: "gemini-3.8-flash", ...overrides });

test("#triage:#699 OAR Antigravity (headless Linux): outside account switch releases quota hold and restarts all live sessions on the shared sign-in", async () => {
  const account: { current: CredentialAccount | null } = { current: known("A") };
  const ledger = new ProviderLimitLedger();
  const turnInputs = new Map<string, string[]>();
  const resetsAt = new Date(Date.now() + 4 * 60 * 60_000).toISOString();
  const h = await harness({
    turn: (turn) => {
      const agentId = path.basename(String(turn.options.cwd));
      const seen = [...(turnInputs.get(agentId) ?? []), turn.input];
      turnInputs.set(agentId, seen);
      if (agentId === "agent-1" && seen.length === 1) {
        throw new Error("Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 4h.");
      }
      turn.say("ok");
    },
    wrapSession: (session) => withFailure(session, "quota", { resetsAt }),
    deps: { providerLimits: ledger, credentialAccountReader: () => account.current },
  });
  try {
    // Start agent-2 first so it completes turn 1 cleanly before agent-1 triggers the shared quota hold.
    await h.host.start(startRequest("agent-2", antigravityShared({ sessionId: "agy-sess-2" })));
    await until(() => (turnInputs.get("agent-2")?.length ?? 0) === 1, "agent-2 finished turn 1");
    await h.host.start(startRequest("agent-1", antigravityShared({ sessionId: "agy-sess-1" })));
    await until(() => ledger.get("shared:antigravity", Date.now(), "gemini") !== undefined, "shared quota recorded");
    assert.equal(await h.host.deliverMessage("agent-1", message("m-held-1")), true);
    assert.equal(await h.host.deliverMessage("agent-2", message("m-held-2")), true);
    await sleep(50);
    assert.equal(turnInputs.get("agent-1")?.length, 1, "agent-1 held");
    assert.equal(turnInputs.get("agent-2")?.length, 1, "agent-2 held on shared quota");

    const opensBefore = h.opened.length;
    // Simulate outside terminal login switching account A -> B, then an incoming delivery.
    account.current = known("B");
    assert.equal(await h.host.deliverMessage("agent-1", message("m-after1", { content: "after-switch-body" })), true);

    await until(() => h.opened.length >= opensBefore + 2, "both sessions restarted");
    await until(() => (turnInputs.get("agent-1")?.length ?? 0) >= 2, "agent-1 ran held messages on new session");
    await until(() => (turnInputs.get("agent-2")?.length ?? 0) >= 2, "agent-2 ran held message on new session");
    assert.ok((turnInputs.get("agent-1")?.[1] ?? "").includes("m-after1") || (turnInputs.get("agent-1")?.[1] ?? "").includes("after-switch-body") || (turnInputs.get("agent-1")?.[1] ?? "").includes("general"), "agent-1 new session received carried delivery");
    assert.ok((turnInputs.get("agent-2")?.[1] ?? "").includes("m-held-2"), "agent-2 new session received held message");
    assert.equal(ledger.get("shared:antigravity", Date.now(), "gemini"), undefined, "shared quota released");
    const restarts = eventsNamed(h, "daemon.agent.credential_account.restart");
    assert.equal(restarts.length, 2);
    assert.deepEqual(restarts.map((e) => e.attrs.agentId).sort(), ["agent-1", "agent-2"]);
    assert.ok(restarts.every((e) => e.attrs.account_changed === true));
  } finally {
    await h.cleanup();
  }
});

test("#triage:#699 OAR Antigravity (desktop keyring, account not_read): web Sign in restarts held and idle shared sessions, leaving own GEMINI_HOME untouched", async () => {
  const service = new ProviderLimitLedgerService({ sticky: new StickyFailureRecords() });
  const turnInputs = new Map<string, string[]>();
  const resetsAt = new Date(Date.now() + 4 * 60 * 60_000).toISOString();
  const h = await harness({
    turn: (turn) => {
      const agentId = path.basename(String(turn.options.cwd));
      const seen = [...(turnInputs.get(agentId) ?? []), turn.input];
      turnInputs.set(agentId, seen);
      if (agentId === "agent-1" && seen.length === 1) {
        throw new Error("Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 4h.");
      }
      turn.say("ok");
    },
    wrapSession: (session) => withFailure(session, "quota", { resetsAt }),
    deps: { providerLimits: service.ledger, credentialAccountReader: () => null },
  });
  try {
    // Start agent-2 (shared, idle) and agent-3 (own GEMINI_HOME) before agent-1 triggers the shared quota hold.
    await h.host.start(startRequest("agent-2", antigravityShared({ sessionId: "agy-2" })));
    await h.host.start(startRequest("agent-3", antigravityShared({ sessionId: "agy-3", envVars: { GEMINI_HOME: "/tmp/own-agy" } })));
    await until(() => (turnInputs.get("agent-2")?.length ?? 0) === 1 && (turnInputs.get("agent-3")?.length ?? 0) === 1, "agent-2 and agent-3 finished turn 1");
    await h.host.start(startRequest("agent-1", antigravityShared({ sessionId: "agy-1" })));
    await until(() => service.ledger.get("shared:antigravity", Date.now(), "gemini") !== undefined, "quota recorded");
    assert.equal(await h.host.deliverMessage("agent-1", message("m-heldk1", { content: "held-keyring-body" })), true);
    await sleep(50);
    assert.equal(turnInputs.get("agent-1")?.length, 1, "agent-1 held");

    // Logout changes nothing.
    service.noteRuntimeCredentialsChanged("antigravity", "logout");
    await sleep(30);
    assert.equal(eventsNamed(h, "daemon.agent.credential_account.restart").length, 0);

    // Web Sign in from Raft's Computer page.
    const opensBefore = h.opened.length;
    service.noteRuntimeCredentialsChanged("antigravity", "login");

    // agent-1 restarts immediately with its held delivery; agent-2 ends cleanly for the next wake; agent-3 stays running.
    await until(() => h.opened.length > opensBefore, "agent-1 restarted on new session");
    await until(() => (turnInputs.get("agent-1") ?? []).some((input) => input.includes("held-keyring-body")), "agent-1 delivered held message on new session");
    await until(() => !h.host.owns("agent-2"), "idle agent-2 ended so next wake starts fresh");
    assert.equal(h.host.owns("agent-3"), true, "agent-3 with own GEMINI_HOME was not restarted");
    const restartIds = eventsNamed(h, "daemon.agent.credential_account.restart").map((e) => e.attrs.agentId).sort();
    assert.deepEqual(restartIds, ["agent-1", "agent-2"]);
  } finally {
    await h.cleanup();
  }
});

test("#triage:#699 OAR Codex quota hold: web login to same account releases without restart; different account restarts", async () => {
  const account: { current: CredentialAccount } = { current: known("A") };
  const service = new ProviderLimitLedgerService({ sticky: new StickyFailureRecords() });
  const turnInputs = new Map<string, string[]>();
  const resetsAt = new Date(Date.now() + 4 * 60 * 60_000).toISOString();
  const h = await harness({
    turn: (turn) => {
      const agentId = path.basename(String(turn.options.cwd));
      const seen = [...(turnInputs.get(agentId) ?? []), turn.input];
      turnInputs.set(agentId, seen);
      if (seen.length === 1) throw new Error("You've hit your usage limit. Try again later.");
      turn.say("ok");
    },
    wrapSession: (session) => withFailure(session, "quota", { resetsAt }),
    deps: { providerLimits: service.ledger, credentialAccountReader: () => account.current },
  });
  try {
    await h.host.start(startRequest("agent-1", codexShared({ sessionId: "codex-1" })));
    await until(() => service.ledger.get("shared:codex", Date.now()) !== undefined, "quota recorded");
    assert.equal(await h.host.deliverMessage("agent-1", message("m-same")), true);
    await sleep(50);

    // Same account web login: releases without restarting.
    const opensBefore = h.opened.length;
    service.noteRuntimeCredentialsChanged("codex", "login");
    await until(() => (turnInputs.get("agent-1")?.length ?? 0) === 2, "delivered in same session");
    assert.equal(h.opened.length, opensBefore, "no restart on same account");
    assert.equal(eventsNamed(h, "daemon.agent.credential_account.restart").length, 0);

    // Different account web login while idle: ends session so next wake starts fresh.
    account.current = known("B");
    service.noteRuntimeCredentialsChanged("codex", "login");
    await until(() => !h.host.owns("agent-1"), "idle session ended after account switch");
    assert.equal(eventsNamed(h, "daemon.agent.credential_account.restart").length, 1);
  } finally {
    await h.cleanup();
  }
});

test("OAR: explicit web sign-in restarts an Antigravity session whose token file had no readable email at start (started_unknown), while Codex stays release-only", async () => {
  const service = new ProviderLimitLedgerService({ sticky: new StickyFailureRecords() });
  const account: { current: CredentialAccount } = { current: { kind: "unknown" } };
  let completed = 0;
  const h = await harness({
    turn: (turn) => {
      turn.say("ok");
      completed += 1;
    },
    deps: { providerLimits: service.ledger, credentialAccountReader: () => account.current },
  });
  try {
    await h.host.start(startRequest("agy-unknown", makeConfig({ runtime: "antigravity", model: "gemini-3-pro", sessionId: "sess-agy-u" })));
    await h.host.start(startRequest("codex-unknown", codexShared({ sessionId: "sess-codex-u" })));
    await until(() => completed === 2, "both initial turns finished");
    await sleep(30);

    account.current = known("new-account");
    service.noteRuntimeCredentialsChanged("codex", "login");
    await sleep(50);
    assert.equal(h.host.owns("codex-unknown"), true, "Codex started_unknown stays release-only");

    service.noteRuntimeCredentialsChanged("antigravity", "login");
    await until(() => !h.host.owns("agy-unknown"), "Antigravity started_unknown session restarts on explicit sign-in");
    assert.equal(h.host.owns("codex-unknown"), true, "Codex remains untouched");
    const restarts = eventsNamed(h, "daemon.agent.credential_account.restart");
    assert.equal(restarts.length, 1);
    assert.equal(restarts[0]?.attrs.agentId, "agy-unknown");
  } finally {
    await h.cleanup();
  }
});
