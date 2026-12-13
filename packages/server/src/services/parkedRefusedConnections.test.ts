import assert from "node:assert/strict";
import { EventEmitter } from "node:events";

import { parkedRefusedConnectionEventsTotal, parkedRefusedConnections as parkedGauge } from "../metrics";
import {
  PARKED_REFUSED_INBOUND_TIMEOUT_MS,
  PARKED_REFUSED_PING_INTERVAL_MS,
  PARKED_REFUSED_STILL_REFUSED_INTERVAL_MS,
  PARKED_REFUSED_WS_PING_INTERVAL_MS,
  ParkedRefusedConnections,
  type ParkedRefusedClock,
} from "./parkedRefusedConnections";

// Computers below the version floor reconnect at once after any close (their
// backoff resets on open; close codes are ignored), so a version-refused
// socket is parked: kept open with JSON keepalives, everything else dropped.

class FakeSocket extends EventEmitter {
  readonly OPEN = 1;
  readyState = 1;
  sent: string[] = [];
  closes: Array<[number | undefined, string | undefined]> = [];
  terminated = false;
  wsPings = 0;
  send(data: string) { this.sent.push(data); }
  ping() { this.wsPings += 1; }
  close(code?: number, reason?: string) {
    this.closes.push([code, reason]);
    this.readyState = 3;
    this.emit("close", code ?? 1005, Buffer.from(reason ?? ""));
  }
  terminate() {
    this.terminated = true;
    this.readyState = 3;
    this.emit("close", 1006, Buffer.alloc(0));
  }
  pings() { return this.sent.filter((data) => JSON.parse(data).type === "ping").length; }
  pongs() { return this.sent.filter((data) => JSON.parse(data).type === "pong").length; }
}

class FakeClock implements ParkedRefusedClock {
  nowMs = 0;
  private nextId = 1;
  readonly timers = new Map<number, { fn: () => void; ms: number; due: number }>();
  now() { return this.nowMs; }
  scheduleRepeated(fn: () => void, ms: number) {
    const id = this.nextId++;
    this.timers.set(id, { fn, ms, due: this.nowMs + ms });
    return id;
  }
  cancelRepeated(timer: unknown) { this.timers.delete(timer as number); }
  advance(ms: number) {
    const end = this.nowMs + ms;
    for (;;) {
      const next = [...this.timers.entries()].filter(([, t]) => t.due <= end).sort((a, b) => a[1].due - b[1].due)[0];
      if (!next) break;
      const [, timer] = next;
      this.nowMs = timer.due;
      timer.due += timer.ms;
      timer.fn();
    }
    this.nowMs = end;
  }
}

async function outcomeCount(outcome: string): Promise<number> {
  const { values } = await parkedRefusedConnectionEventsTotal.get();
  return values.filter((v) => v.labels.outcome === outcome).reduce((sum, v) => sum + v.value, 0);
}

async function gaugeValue(): Promise<number> {
  return (await parkedGauge.get()).values[0]?.value ?? 0;
}

function setup(maxConnections?: number) {
  const clock = new FakeClock();
  const registry = new ParkedRefusedConnections({ clock, maxConnections });
  return { clock, registry };
}

test("a parked socket gets a JSON ping every 30 s and stays open while it answers", async () => {
  const { clock, registry } = setup();
  const ws = new FakeSocket();
  const gaugeBefore = await gaugeValue();
  assert.equal(registry.park(ws, { fingerprint: "fp-1", machineId: "m-1" }), "parked");
  assert.equal(registry.has(ws), true);
  assert.equal(await gaugeValue() - gaugeBefore, 1);

  for (let i = 1; i <= 10; i += 1) {
    clock.advance(PARKED_REFUSED_PING_INTERVAL_MS);
    assert.equal(ws.pings(), i);
    ws.emit("message", Buffer.from(JSON.stringify({ type: "pong" })), false);
  }
  assert.deepEqual(ws.closes, []);
  assert.equal(ws.terminated, false);
  assert.equal(ws.pongs(), 0, "a pong is not answered");
  registry.closeAll(1001, "server_draining");
  assert.equal(await gaugeValue(), gaugeBefore);
});

test("the daemon's own {type:ping} is answered with {type:pong}; other frames are dropped", () => {
  const { registry } = setup();
  const ws = new FakeSocket();
  registry.park(ws, { fingerprint: "fp-ping", machineId: "m-1" });
  ws.emit("message", Buffer.from(JSON.stringify({ type: "ping" })), false);
  assert.equal(ws.pongs(), 1);
  ws.emit("message", Buffer.from(JSON.stringify({ type: "ready", computerVersion: "1.0.40" })), false);
  ws.emit("message", Buffer.from("not json"), false);
  ws.emit("message", Buffer.from(JSON.stringify({ type: "ping", pad: "x".repeat(400) })), false);
  assert.deepEqual(ws.sent.map((data) => JSON.parse(data).type), ["pong"], "nothing else is answered");
  registry.closeAll(1001, "server_draining");
});

test("no inbound frame for 2 minutes terminates the socket (pong_timeout); any frame counts as alive", async () => {
  const { clock, registry } = setup();
  const before = await outcomeCount("pong_timeout");
  const silent = new FakeSocket();
  const chatty = new FakeSocket();
  registry.park(silent, { fingerprint: "fp-silent", machineId: "m-1" });
  registry.park(chatty, { fingerprint: "fp-chatty", machineId: "m-2" });
  for (let t = 0; t < PARKED_REFUSED_INBOUND_TIMEOUT_MS - PARKED_REFUSED_PING_INTERVAL_MS; t += PARKED_REFUSED_PING_INTERVAL_MS) {
    clock.advance(PARKED_REFUSED_PING_INTERVAL_MS);
    chatty.emit("message", Buffer.from(JSON.stringify({ type: "ping" })), false);
  }
  assert.equal(silent.terminated, false, "still within 2 minutes");
  clock.advance(PARKED_REFUSED_PING_INTERVAL_MS);
  assert.equal(silent.terminated, true);
  assert.equal(registry.has(silent), false);
  assert.equal(registry.wasParked(silent), true);
  assert.equal(chatty.terminated, false);
  assert.equal(registry.has(chatty), true);
  assert.equal(await outcomeCount("pong_timeout") - before, 1);
  registry.closeAll(1001, "server_draining");
});

test("one parked socket per key: a new park on the same key closes the older one", async () => {
  const { registry, clock } = setup();
  const replacedBefore = await outcomeCount("replaced");
  const closedBefore = await outcomeCount("closed");
  const older = new FakeSocket();
  const newer = new FakeSocket();
  const otherKey = new FakeSocket();
  registry.park(older, { fingerprint: "fp-same", machineId: "m-1" });
  registry.park(otherKey, { fingerprint: "fp-other", machineId: "m-1" });
  assert.equal(registry.park(newer, { fingerprint: "fp-same", machineId: "m-1" }), "parked");
  assert.deepEqual(older.closes, [[4005, "computer_version_unsupported"]]);
  assert.equal(registry.has(older), false);
  assert.equal(registry.has(newer), true);
  assert.equal(registry.has(otherKey), true, "another key is untouched");
  assert.equal(registry.size, 2);
  assert.equal(await outcomeCount("replaced") - replacedBefore, 1);
  assert.equal(await outcomeCount("closed") - closedBefore, 0, "the replaced socket's close is not counted again");
  clock.advance(PARKED_REFUSED_PING_INTERVAL_MS);
  assert.equal(older.pings(), 0, "its timer stopped");

  // Without a fingerprint the machine id is the key.
  const a = new FakeSocket();
  const b = new FakeSocket();
  registry.park(a, { fingerprint: null, machineId: "m-9" });
  registry.park(b, { fingerprint: null, machineId: "m-9" });
  assert.equal(registry.has(a), false);
  assert.equal(registry.has(b), true);
  registry.closeAll(1001, "server_draining");
});

test("over the cap a socket is not parked (cap_exceeded) and the caller closes it", async () => {
  const { registry } = setup(2);
  const before = await outcomeCount("cap_exceeded");
  registry.park(new FakeSocket(), { fingerprint: "c-1", machineId: "m-1" });
  registry.park(new FakeSocket(), { fingerprint: "c-2", machineId: "m-2" });
  const third = new FakeSocket();
  assert.equal(registry.park(third, { fingerprint: "c-3", machineId: "m-3" }), "cap_exceeded");
  assert.equal(registry.has(third), false);
  assert.equal(registry.wasParked(third), false);
  assert.equal(third.listenerCount("message"), 0, "no listener left behind");
  assert.equal(await outcomeCount("cap_exceeded") - before, 1);
  // Replacing on the same key at the cap still parks (the older one frees its slot).
  assert.equal(registry.park(new FakeSocket(), { fingerprint: "c-1", machineId: "m-1" }), "parked");
  registry.closeAll(1001, "server_draining");
});

test("a socket that closes or errors leaves the registry with its timer and listeners; a closed socket is not parked", async () => {
  const { registry, clock } = setup();
  const closedBefore = await outcomeCount("closed");
  const ws = new FakeSocket();
  registry.park(ws, { fingerprint: "fp-close", machineId: "m-1" });
  assert.equal(clock.timers.size, 2, "JSON ping + protocol ping");
  ws.emit("close", 1006, Buffer.alloc(0));
  assert.equal(registry.size, 0);
  assert.equal(clock.timers.size, 0);
  assert.equal(ws.listenerCount("message"), 0);
  assert.equal(ws.listenerCount("close"), 0);
  assert.equal(await outcomeCount("closed") - closedBefore, 1);

  const errored = new FakeSocket();
  registry.park(errored, { fingerprint: "fp-error", machineId: "m-1" });
  errored.emit("error", new Error("boom"));
  errored.emit("close", 1006, Buffer.alloc(0));
  assert.equal(registry.size, 0);
  assert.equal(clock.timers.size, 0);
  assert.equal(await outcomeCount("closed") - closedBefore, 2, "error then close counts once");

  const gone = new FakeSocket();
  gone.readyState = 2;
  assert.equal(registry.park(gone, { fingerprint: "fp-gone", machineId: "m-1" }), "not_open");
  assert.equal(registry.size, 0);
});

test("closeAll closes every parked socket and stops all timers; snapshot lists them for the drain", () => {
  const { registry, clock } = setup();
  const sockets = [new FakeSocket(), new FakeSocket(), new FakeSocket()];
  sockets.forEach((ws, i) => registry.park(ws, { fingerprint: `all-${i}`, machineId: `m-${i}` }));
  assert.deepEqual(registry.snapshot().map(({ machineId }) => machineId), ["m-0", "m-1", "m-2"]);
  assert.equal(registry.closeAll(1001, "server_draining"), 3);
  for (const ws of sockets) assert.deepEqual(ws.closes, [[1001, "server_draining"]]);
  assert.equal(registry.size, 0);
  assert.equal(clock.timers.size, 0);
});

test("a parked socket gets a WebSocket protocol ping every 5 s and a JSON ping every 20 s; both stop once it is gone", () => {
  const clock = new FakeClock();
  const registry = new ParkedRefusedConnections({ clock });
  const ws = new FakeSocket();
  assert.equal(registry.park(ws, { fingerprint: "c-ws", machineId: "m-ws" }), "parked");
  assert.equal(PARKED_REFUSED_WS_PING_INTERVAL_MS, 5_000);
  assert.equal(PARKED_REFUSED_PING_INTERVAL_MS, 20_000);
  clock.advance(20_000);
  assert.equal(ws.wsPings, 4);
  assert.equal(ws.pings(), 1);
  ws.close(1000, "bye");
  clock.advance(20_000);
  assert.equal(ws.wsPings, 4);
  assert.equal(ws.pings(), 1);
  assert.equal(clock.timers.size, 0);
});

test("a parked socket refreshes its machine's refusal at most hourly while it stays alive, never at park", async () => {
  const clock = new FakeClock();
  const refreshed: string[] = [];
  const registry = new ParkedRefusedConnections({ clock, onStillRefused: (machineId) => { refreshed.push(machineId); } });
  assert.equal(PARKED_REFUSED_STILL_REFUSED_INTERVAL_MS, 60 * 60 * 1000);
  const ws = new FakeSocket();
  registry.park(ws, { fingerprint: "fp-refresh", machineId: "m-refresh" });
  const alive = (ms: number) => {
    for (let left = ms; left > 0; left -= PARKED_REFUSED_PING_INTERVAL_MS) {
      clock.advance(Math.min(PARKED_REFUSED_PING_INTERVAL_MS, left));
      ws.emit("message", Buffer.from(JSON.stringify({ type: "pong" })), false);
    }
  };
  assert.deepEqual(refreshed, [], "not at park: the refusal just wrote it");
  alive(PARKED_REFUSED_STILL_REFUSED_INTERVAL_MS - PARKED_REFUSED_PING_INTERVAL_MS);
  assert.deepEqual(refreshed, []);
  alive(PARKED_REFUSED_PING_INTERVAL_MS);
  assert.deepEqual(refreshed, ["m-refresh"], "one refresh after an hour, not one per 20 s tick");
  alive(PARKED_REFUSED_STILL_REFUSED_INTERVAL_MS);
  assert.deepEqual(refreshed, ["m-refresh", "m-refresh"]);

  ws.close(1000, "bye");
  clock.advance(3 * PARKED_REFUSED_STILL_REFUSED_INTERVAL_MS);
  assert.equal(refreshed.length, 2, "no refresh once the socket is gone");
});

test("a parked socket whose daemon went silent is terminated, not refreshed", () => {
  const clock = new FakeClock();
  const refreshed: string[] = [];
  const registry = new ParkedRefusedConnections({ clock, stillRefusedIntervalMs: PARKED_REFUSED_INBOUND_TIMEOUT_MS, onStillRefused: (machineId) => { refreshed.push(machineId); } });
  const ws = new FakeSocket();
  registry.park(ws, { fingerprint: "fp-silent", machineId: "m-silent" });
  clock.advance(PARKED_REFUSED_INBOUND_TIMEOUT_MS + PARKED_REFUSED_PING_INTERVAL_MS);
  assert.equal(ws.terminated, true);
  assert.deepEqual(refreshed, []);
});

test("a failed refresh (rejected or thrown) is swallowed: the socket stays parked and keeps its keepalives", async () => {
  const clock = new FakeClock();
  let calls = 0;
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    const registry = new ParkedRefusedConnections({
      clock,
      stillRefusedIntervalMs: PARKED_REFUSED_PING_INTERVAL_MS,
      onStillRefused: () => {
        calls += 1;
        if (calls === 1) return Promise.reject(new Error("db down"));
        throw new Error("sync boom");
      },
    });
    const ws = new FakeSocket();
    registry.park(ws, { fingerprint: "fp-fail", machineId: "m-fail" });
    clock.advance(PARKED_REFUSED_PING_INTERVAL_MS);
    clock.advance(PARKED_REFUSED_PING_INTERVAL_MS);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(calls, 2);
    assert.equal(registry.has(ws), true);
    assert.equal(ws.pings(), 2);
    assert.equal(warn.mock.calls.length, 2);
    assert.match(String(warn.mock.calls[0]?.[0]), /m-fail/);
  } finally {
    warn.mockRestore();
  }
});
