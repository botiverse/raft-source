import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { RawEvent } from "@botiverse/oar";
import { bottegaRuntime } from "@botiverse/oar/runtimes/bottega";
import { AGENT_SCREEN_MAX_WAIT_MS, AGENT_SCREEN_MIN_INTERVAL_MS, AGENT_SCREEN_QUIET_MS, type AgentScreenWire } from "@botiverse/raft-shared";
import { BottegaScreenRelay, readBottegaScreen } from "./oarBottegaScreen";
import { OarAgentHost } from "./oarAgentHost";

// docs/contracts/agent-screen.md, the daemon side: `bottega/screen` frames from
// OAR's record stream, read into the wire's windows, fitted to the byte cap,
// the latest of a burst sent once it is quiet 2 s, at most one per 10 s; sent
// only to a server that reads it while the server's flag is on.

/** A clock and timers the test moves by hand. */
function fakeClock() {
  let now = 1_000_000;
  const timers: Array<{ at: number; run: () => void; cancelled: boolean }> = [];
  return {
    now: () => now,
    schedule: (run: () => void, ms: number) => {
      const timer = { at: now + ms, run, cancelled: false };
      timers.push(timer);
      return () => { timer.cancelled = true; };
    },
    advance(ms: number) {
      const until = now + ms;
      for (;;) {
        const due = timers.filter((timer) => !timer.cancelled && timer.at <= until).sort((a, b) => a.at - b.at)[0];
        if (!due) break;
        now = due.at;
        due.cancelled = true;
        due.run();
      }
      now = until;
    },
  };
}

const SESSION = "bottega-session-1";
let seq = 0;
function screenFrame(lines: string[], extra: Partial<{ sessionId: string; agentPath: string[]; type: string; receivedAt: number }> = {}): RawEvent {
  seq += 1;
  return {
    kind: "frame",
    sessionId: extra.sessionId ?? SESSION,
    agentPath: extra.agentPath ?? [],
    seq,
    receivedAt: extra.receivedAt ?? 1_000_000,
    body: {
      type: extra.type ?? "bottega/screen",
      native: { type: "screen", step: seq, budget: 1000, promptTokens: 10, windows: [{ id: "w1", app: "notes", title: "Plan", holding: "", onScreen: true, focused: true, changedAt: 0, tokens: 3, lines }] },
      events: [],
    },
  } as RawEvent;
}

function relay(maxBytes?: number) {
  const clock = fakeClock();
  const sent: AgentScreenWire[] = [];
  let accept = true;
  const screens = new BottegaScreenRelay({ now: clock.now, schedule: clock.schedule, send: (screen) => { if (accept) sent.push(screen); return accept; }, ...(maxBytes ? { maxBytes } : {}) });
  return { clock, sent, screens, refuse: () => { accept = false; }, allow: () => { accept = true; } };
}

test("a burst is sent once it is quiet 2 s, only its latest screen", () => {
  const r = relay();
  r.screens.observe(screenFrame(["one"]), SESSION);
  r.clock.advance(1_500);
  r.screens.observe(screenFrame(["two"]), SESSION);
  r.clock.advance(1_500);
  r.screens.observe(screenFrame(["three"]), SESSION);
  r.clock.advance(AGENT_SCREEN_QUIET_MS - 1);
  assert.equal(r.sent.length, 0, "not before the burst is quiet");
  r.clock.advance(1);
  assert.equal(r.sent.length, 1);
  assert.deepEqual(r.sent[0]!.windows.map((win) => win.lines), [["three"]]);
  assert.equal(r.sent[0]!.windows[0]!.cut, undefined);
  assert.equal(r.sent[0]!.capturedAt, new Date(1_000_000).toISOString());
});

test("at most one send per 10 s: a quiet burst inside the interval waits for its end, then sends its latest", () => {
  const r = relay();
  r.screens.observe(screenFrame(["first"]), SESSION);
  r.clock.advance(AGENT_SCREEN_QUIET_MS);
  assert.equal(r.sent.length, 1);
  const firstAt = r.clock.now();
  r.screens.observe(screenFrame(["second"]), SESSION);
  r.clock.advance(AGENT_SCREEN_QUIET_MS);
  r.screens.observe(screenFrame(["third"]), SESSION);
  r.clock.advance(AGENT_SCREEN_QUIET_MS);
  assert.equal(r.sent.length, 1, "still inside the 10 s");
  r.clock.advance(AGENT_SCREEN_MIN_INTERVAL_MS);
  assert.equal(r.sent.length, 2);
  assert.deepEqual(r.sent[1]!.windows[0]!.lines, ["third"]);
  assert.ok(r.clock.now() - firstAt >= AGENT_SCREEN_MIN_INTERVAL_MS);
});

test("a burst that never goes quiet is still sent: at most 10 s after its first unsent screen, its latest, and still at most one per 10 s", () => {
  const r = relay();
  const startedAt = r.clock.now();
  const sentAt: number[] = [];
  let n = 0;
  // A screen every second for 35 s: never 2 s quiet.
  for (let second = 0; second < 35; second += 1) {
    n += 1;
    r.screens.observe(screenFrame([`screen ${n}`]), SESSION);
    const before = r.sent.length;
    r.clock.advance(1_000);
    if (r.sent.length > before) sentAt.push(r.clock.now() - startedAt);
  }
  assert.ok(sentAt.length >= 3, `sent while never quiet: ${JSON.stringify(sentAt)}`);
  assert.ok(sentAt[0]! <= AGENT_SCREEN_MAX_WAIT_MS, "the first at most 10 s after the burst's first screen");
  for (let i = 1; i < sentAt.length; i += 1) {
    assert.ok(sentAt[i]! - sentAt[i - 1]! >= AGENT_SCREEN_MIN_INTERVAL_MS, `one per 10 s: ${JSON.stringify(sentAt)}`);
    // The next burst starts with the first screen after a send: sent within 10 s of it (a second after the send), or as soon as the interval allows.
    assert.ok(sentAt[i]! - sentAt[i - 1]! <= AGENT_SCREEN_MAX_WAIT_MS + 1_000, `no starvation: ${JSON.stringify(sentAt)}`);
  }
  // Each send is the latest screen at that moment.
  assert.deepEqual(r.sent[0]!.windows[0]!.lines, [`screen ${AGENT_SCREEN_MAX_WAIT_MS / 1_000}`]);
});

test("only the root's bottega/screen frames of this session count; a refused send does not start the interval; dispose drops what waits", () => {
  const r = relay();
  r.screens.observe(screenFrame(["child"], { agentPath: ["sub"] }), SESSION);
  r.screens.observe(screenFrame(["other"], { sessionId: "another" }), SESSION);
  r.screens.observe(screenFrame(["step"], { type: "bottega/step" }), SESSION);
  r.clock.advance(AGENT_SCREEN_QUIET_MS * 2);
  assert.equal(r.sent.length, 0);
  r.refuse();
  r.screens.observe(screenFrame(["refused"]), SESSION);
  r.clock.advance(AGENT_SCREEN_QUIET_MS);
  r.allow();
  r.screens.observe(screenFrame(["after"]), SESSION);
  r.clock.advance(AGENT_SCREEN_QUIET_MS);
  assert.equal(r.sent.length, 1, "no 10 s wait after a send that did not happen");
  r.screens.observe(screenFrame(["late"]), SESSION);
  r.screens.dispose();
  r.clock.advance(AGENT_SCREEN_MIN_INTERVAL_MS * 2);
  assert.equal(r.sent.length, 1);
});

test("a screen over the cap loses lines from the middle of its window, and says how many and where", () => {
  const r = relay(1_024);
  const lines = Array.from({ length: 60 }, (_, i) => `line ${i} ${"é".repeat(20)}`);
  r.screens.observe(screenFrame(lines), SESSION);
  r.clock.advance(AGENT_SCREEN_QUIET_MS);
  const [screen] = r.sent;
  assert.ok(screen);
  assert.ok(Buffer.byteLength(JSON.stringify(screen)) <= 1_024);
  const [win] = screen.windows;
  assert.ok(win?.cut);
  assert.equal(win.lines[0], lines[0]);
  assert.equal(win.lines.at(-1), lines.at(-1));
  assert.equal(win.lines.length + win.cut.lines, lines.length);
});

test("a screen still over the cap with every line gone is not sent", () => {
  const r = relay(200);
  r.screens.observe(screenFrame(["a line"]), SESSION);
  r.clock.advance(AGENT_SCREEN_QUIET_MS);
  assert.equal(r.sent.length, 0);
});

test("reads each window as the wire has it, within its limits; anything that is not a screen reads as nothing", () => {
  assert.deepEqual(readBottegaScreen({ type: "screen", step: 2, budget: 64_000, promptTokens: 9_100, windows: [
    { id: "t1", app: "terminal", title: "~/repo", holding: "2 runs", onScreen: true, focused: true, changedAt: 2, tokens: 40, lines: ["$ ls", "a b"], extra: "dropped" },
    { id: "n1", app: "notes", title: "", collapsed: true, onScreen: false, changedAt: 1, tokens: 0, lines: [] },
    { app: "no id", lines: ["dropped"] },
    { id: "x", app: "editor", title: "t".repeat(600), holding: 7, changedAt: -1, tokens: 1.5, lines: ["a" + "😀".repeat(2_001), 3] },
  ] }), { step: 2, budget: 64_000, promptTokens: 9_100, windows: [
    { id: "t1", app: "terminal", title: "~/repo", holding: "2 runs", onScreen: true, focused: true, changedAt: 2, tokens: 40, lines: ["$ ls", "a b"] },
    { id: "n1", app: "notes", title: "", holding: "", onScreen: false, focused: false, collapsed: true, changedAt: 1, tokens: 0, lines: [] },
    { id: "x", app: "editor", title: `${"t".repeat(511)}…`, holding: "", onScreen: true, focused: false, changedAt: 0, tokens: 0, lines: [`a${"😀".repeat(1_999)}…`, ""] },
  ] });
  assert.equal(readBottegaScreen({ type: "step" }), null);
  assert.equal(readBottegaScreen("screen"), null);
  const many = readBottegaScreen({ type: "screen", windows: Array.from({ length: 70 }, (_, i) => ({ id: `w${i}`, app: "notes", lines: [] })) });
  assert.equal(many?.windows.length, 64);
  // Those past the cap are counted (a window without an id is not), so the page can say so; none past it, no count.
  const past = readBottegaScreen({ type: "screen", windows: [...Array.from({ length: 70 }, (_, i) => ({ id: `w${i}`, app: "notes", lines: [] })), { app: "notes" }] });
  assert.equal(past?.windowsLeftOut, 6);
  assert.equal("windowsLeftOut" in (readBottegaScreen({ type: "screen", windows: [{ id: "w1", app: "notes" }] }) ?? {}), false);
});

/** A `bottega serve` test double: says ready, opens a session, then says one screen that shows a session env value. */
function fakeBottega(dir: string): string {
  const file = path.join(dir, "bottega");
  writeFileSync(file, `#!${process.execPath}
if (process.argv.includes("--help")) { process.stdout.write("bottega — test double\\n"); process.exit(0); }
if (!process.argv.includes("serve")) { process.stdout.write("0.3.4\\n"); process.exit(0); }
const say = (line) => process.stdout.write(JSON.stringify(line) + "\\n");
say({ type: "ready", protocol: 1, version: "0.3.4" });
let buffer = "";
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let at;
  while ((at = buffer.indexOf("\\n")) >= 0) {
    const command = JSON.parse(buffer.slice(0, at));
    buffer = buffer.slice(at + 1);
    if (command.method === "open") {
      say({ type: "response", id: command.id, result: { sessionId: "fake-session", root: command.cwd, provider: "openai", model: "gpt-5.5", thinking: "low", apps: [] } });
      say({ type: "screen", step: 1, budget: 1000, promptTokens: 10, windows: [{ id: "t1", app: "terminal", title: "env", holding: "", onScreen: true, focused: true, changedAt: 0, tokens: 5, lines: ["$ echo $SERVICE_TOKEN", process.env.SERVICE_TOKEN] }] });
    } else {
      say({ type: "response", id: command.id, result: {} });
      if (command.method === "dispose") process.exit(0);
    }
  }
});
process.stdin.on("end", () => process.exit(0));
`);
  chmodSync(file, 0o755);
  return file;
}

test("a session env secret a screen shows arrives already replaced: the relay reads OAR's record stream, where OAR replaced it", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "oar-bottega-screen-"));
  const previous = process.env.OAR_BOTTEGA_BIN;
  process.env.OAR_BOTTEGA_BIN = fakeBottega(dir);
  const secret = "svc-7f3a9c1e5b2d4086";
  try {
    const installation = await bottegaRuntime.installation!();
    assert.equal(installation.kind, "available");
    const session = await bottegaRuntime.session(installation as never, { cwd: dir, env: { SERVICE_TOKEN: secret } });
    try {
      const sent: AgentScreenWire[] = [];
      const clock = fakeClock();
      const screens = new BottegaScreenRelay({ now: clock.now, schedule: clock.schedule, send: (screen) => { sent.push(screen); return true; } });
      const seen = new Promise<void>((resolve) => {
        session.rawEvents((record) => {
          screens.observe(record, session.id);
          if (record.kind === "frame" && record.body.type === "bottega/screen") resolve();
        }, { sessionId: session.id, afterSeq: -1 });
      });
      await seen;
      clock.advance(AGENT_SCREEN_QUIET_MS);
      assert.equal(sent.length, 1);
      const shown = JSON.stringify(sent[0]);
      assert.match(shown, /\$ echo \$SERVICE_TOKEN/);
      assert.ok(!shown.includes(secret), `the secret is replaced: ${shown}`);
    } finally {
      await session.dispose();
    }
  } finally {
    if (previous === undefined) delete process.env.OAR_BOTTEGA_BIN; else process.env.OAR_BOTTEGA_BIN = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});

/** OarAgentHost.sendAgentScreen on a stand-in host. */
function sendThrough(options: { capable: boolean; feature: boolean | undefined; current?: boolean }) {
  const sent: unknown[] = [];
  const traces: Array<{ name: string; attrs: Record<string, unknown> }> = [];
  const session = { id: SESSION };
  const agent = { agentId: "agent-1", runtimeId: "bottega", launchId: "launch-1", session, serverFeatures: options.feature === undefined ? null : { bottegaScreen: options.feature }, request: { config: {} } };
  const self = {
    serverReadsAgentScreen: options.capable,
    isCurrent: () => options.current ?? true,
    now: () => Date.parse("2026-11-30T10:00:03.000Z"),
    deps: { sendToServer: (msg: unknown) => sent.push(msg), recordEvent: (name: string, attrs: Record<string, unknown>) => traces.push({ name, attrs }) },
  };
  const screen: AgentScreenWire = { step: 1, budget: 1000, promptTokens: 10, capturedAt: "2026-11-30T10:00:00.000Z", windows: [
    { id: "w1", app: "notes", title: "Plan", holding: "", onScreen: true, focused: true, changedAt: 1, tokens: 3, lines: ["the screen's own words"] },
  ] };
  const send = (OarAgentHost.prototype as unknown as { sendAgentScreen: (...args: unknown[]) => boolean }).sendAgentScreen;
  const result = send.call(self, agent, session, screen);
  return { result, sent, traces };
}

test("the host sends agent:screen only to a server that reads it, only while the server's bottegaScreen is on, only for the current session; traced by size, never by text", () => {
  const ok = sendThrough({ capable: true, feature: true });
  assert.equal(ok.result, true);
  assert.equal(ok.sent.length, 1);
  const [message] = ok.sent as Array<{ screen: AgentScreenWire }>;
  assert.deepEqual(message, { type: "agent:screen", agentId: "agent-1", launchId: "launch-1", sessionId: SESSION, screen: message!.screen });
  assert.deepEqual(message!.screen.windows[0]!.lines, ["the screen's own words"]);
  assert.deepEqual(ok.traces.map((trace) => [trace.name, trace.attrs.bytes, trace.attrs.windows, trace.attrs.truncated, trace.attrs.delay_ms]), [["daemon.agent.screen.sent", Buffer.byteLength(JSON.stringify(message!.screen)), 1, false, 3_000]]);
  assert.doesNotMatch(JSON.stringify(ok.traces), /own words/);
  for (const refused of [
    sendThrough({ capable: false, feature: true }),
    sendThrough({ capable: true, feature: false }),
    sendThrough({ capable: true, feature: undefined }),
    sendThrough({ capable: true, feature: true, current: false }),
  ]) {
    assert.equal(refused.result, false);
    assert.deepEqual(refused.sent, []);
  }
});
