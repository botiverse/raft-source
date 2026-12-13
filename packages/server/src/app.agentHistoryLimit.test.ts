import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import { afterEach, test, vi } from "vitest";
import { AGENT_API_RATE_LIMITED_CODE, parseAgentApiRateLimitedBody } from "@botiverse/raft-shared";
import {
  AGENT_HISTORY_RATE_LIMIT_PER_HOUR_DEFAULT,
  agentHistoryRateLimitConfigFromEnv,
  createAgentHistoryReadLimiter,
  isAgentHistoryReadRequest,
  type AgentHistoryRateLimitConfig,
} from "./app";
import * as redis from "./redis";
import { installFakeRedis } from "./test/fakeRedis";

// The per-agent hourly limit on agent history reads (app.ts
// createAgentHistoryReadLimiter), mounted after agent credential auth on
// /internal/agent-api: keyed by the acting agent, one count across replicas.
// `log` answers every read and traces one past the budget; `enforce` answers
// it 429 RATE_LIMITED with Retry-After; `off` or a limit of 0 counts nothing.

/** Every trace event and every 429's limiter name while these tests run (the real ones still run). */
const traced = vi.hoisted(() => ({ events: [] as Array<{ name: string; attrs: any }>, limiters: [] as string[] }));
vi.mock("./tracing/semanticTrace", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./tracing/semanticTrace")>();
  return {
    ...actual,
    addTraceEvent: (name: string, attrs?: Parameters<typeof actual.addTraceEvent>[1]) => {
      traced.events.push({ name, attrs });
      actual.addTraceEvent(name, attrs);
    },
  };
});
vi.mock("./middleware/requestObservability", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./middleware/requestObservability")>();
  return {
    ...actual,
    setRequestTraceRateLimiter: (res: Parameters<typeof actual.setRequestTraceRateLimiter>[0], limiter: string) => {
      traced.limiters.push(limiter);
      actual.setRequestTraceRateLimiter(res, limiter);
    },
  };
});

const LIMIT = 3;

let cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
  cleanups = [];
  traced.events.length = 0;
  traced.limiters.length = 0;
});

/** One server task: the limiter as createApp mounts it; `x-agent` stands in for requireAgentCredentialAuth. */
async function replica(config: AgentHistoryRateLimitConfig) {
  const app = express();
  app.use("/internal/agent-api", (req, _res, next) => {
    const agent = req.headers["x-agent"];
    if (typeof agent === "string") req.actingAgentId = agent;
    next();
  }, createAgentHistoryReadLimiter({ config, validate: false }), (_req, res) => {
    res.status(200).json({ ok: true });
  });
  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/internal/agent-api`;
  return (agent: string | null = "agent-a", path = "/history?target=%23general") =>
    fetch(`${base}${path}`, { headers: agent ? { "x-agent": agent } : {} });
}

const overEvents = () => traced.events.filter((event) => event.name === "agent_api.history_rate_limit.over");

test("the environment sets the limit and the mode; the defaults are 5000 an hour, logged", () => {
  assert.equal(AGENT_HISTORY_RATE_LIMIT_PER_HOUR_DEFAULT, 5_000);
  assert.deepEqual(agentHistoryRateLimitConfigFromEnv({}), { perHour: 5_000, mode: "log" });
  assert.deepEqual(agentHistoryRateLimitConfigFromEnv({ AGENT_HISTORY_RATE_LIMIT_PER_HOUR: "1200", AGENT_HISTORY_RATE_LIMIT_MODE: "enforce" }), { perHour: 1_200, mode: "enforce" });
  assert.deepEqual(agentHistoryRateLimitConfigFromEnv({ AGENT_HISTORY_RATE_LIMIT_PER_HOUR: "0", AGENT_HISTORY_RATE_LIMIT_MODE: " OFF " }), { perHour: 0, mode: "off" });
  // Anything else keeps the default.
  assert.deepEqual(agentHistoryRateLimitConfigFromEnv({ AGENT_HISTORY_RATE_LIMIT_PER_HOUR: "-5", AGENT_HISTORY_RATE_LIMIT_MODE: "ban" }), { perHour: 5_000, mode: "log" });
  assert.deepEqual(agentHistoryRateLimitConfigFromEnv({ AGENT_HISTORY_RATE_LIMIT_PER_HOUR: "1e3" }), { perHour: 5_000, mode: "log" });
});

test("only GET/HEAD /history under the agent API mount is counted", () => {
  assert.equal(isAgentHistoryReadRequest({ method: "GET", path: "/history" }), true);
  assert.equal(isAgentHistoryReadRequest({ method: "HEAD", path: "/history/" }), true);
  assert.equal(isAgentHistoryReadRequest({ method: "POST", path: "/history" }), false);
  assert.equal(isAgentHistoryReadRequest({ method: "GET", path: "/tasks/history" }), false);
  assert.equal(isAgentHistoryReadRequest({ method: "GET", path: "/events" }), false);
});

test("enforce: under the limit passes; past it 429 RATE_LIMITED with Retry-After and the limiter's name, counted across replicas", async () => {
  const fake = installFakeRedis({ bounded: true });
  cleanups.push(fake.restore);
  const config = { perHour: LIMIT, mode: "enforce" } as const;
  const [a, b] = [await replica(config), await replica(config)];

  for (let i = 0; i < LIMIT; i += 1) {
    const res = await (i % 2 ? b : a)();
    assert.equal(res.status, 200, `read ${i + 1}`);
  }
  for (const [name, read] of [["a", a], ["b", b]] as const) {
    const refused = await read();
    assert.equal(refused.status, 429, `the ${LIMIT + 1}th on task ${name}`);
    const body = await refused.json();
    const parsed = parseAgentApiRateLimitedBody(body);
    assert.ok(parsed, "the agent API's 429 body");
    assert.equal(parsed.code, AGENT_API_RATE_LIMITED_CODE);
    assert.equal(parsed.details.operation, "historyRead");
    assert.equal(parsed.details.limit, LIMIT);
    assert.equal(parsed.details.windowSeconds, 3600);
    assert.match(parsed.error, /^This agent is reading message history too often: the limit is 3 history reads an hour\. Wait \d+ (seconds?|minutes) before reading history again\.$/);
    const retryAfter = Number(refused.headers.get("retry-after"));
    assert.ok(retryAfter > 0 && retryAfter <= 3600, `Retry-After: ${refused.headers.get("retry-after")}`);
    assert.equal(retryAfter, parsed.details.retryAfterSeconds);
  }
  assert.deepEqual(traced.limiters, ["agent-history", "agent-history"]);
  assert.equal(overEvents().length, 2);
  assert.equal(overEvents()[0]!.attrs.enforced, true);
  assert.deepEqual([...fake.counters.keys()], ["rl:agent-history:agent-a"], "one Redis counter, per agent, never per address");

  // Another agent has its own budget; other routes are never counted.
  assert.equal((await a("agent-b")).status, 200);
  assert.equal((await a("agent-a", "/events")).status, 200);
  assert.equal((await a("agent-a", "/tasks/history")).status, 200);
});

test("log: past the limit the read is still answered and traced naming the limiter, without rate-limit headers", async () => {
  const fake = installFakeRedis({ bounded: true });
  cleanups.push(fake.restore);
  const read = await replica({ perHour: LIMIT, mode: "log" });

  for (let i = 0; i < LIMIT; i += 1) assert.equal((await read()).status, 200);
  assert.equal(overEvents().length, 0, "nothing traced under the limit");
  const over = await read();
  assert.equal(over.status, 200, "log mode never refuses");
  assert.equal(over.headers.get("retry-after"), null);
  assert.equal(over.headers.get("ratelimit-limit"), null);
  const [event] = overEvents();
  assert.ok(event, "the would-be refusal is traced");
  assert.equal(event.attrs.limiter, "agent-history");
  assert.equal(event.attrs.limit, LIMIT);
  assert.equal(event.attrs.enforced, false);
  assert.ok(!Object.values(event.attrs).includes("agent-a"), "never the raw agent id (the span carries agent_id_hash)");
  assert.deepEqual(traced.limiters, [], "no rate_limiter on a span that was answered");
  assert.equal((await read("agent-b")).status, 200);
});

test("off, or a limit of 0, counts nothing", async () => {
  const fake = installFakeRedis({ bounded: true });
  cleanups.push(fake.restore);
  for (const config of [{ perHour: LIMIT, mode: "off" }, { perHour: 0, mode: "enforce" }, { perHour: 0, mode: "log" }] as const) {
    const read = await replica(config);
    for (let i = 0; i < LIMIT * 3; i += 1) assert.equal((await read()).status, 200);
  }
  assert.equal(fake.counters.size, 0);
  assert.equal(overEvents().length, 0);
});

test("a request with no agent (auth answered it) is not counted", async () => {
  const fake = installFakeRedis({ bounded: true });
  cleanups.push(fake.restore);
  const read = await replica({ perHour: 1, mode: "enforce" });
  for (let i = 0; i < 3; i += 1) assert.equal((await read(null)).status, 200);
  assert.equal(fake.counters.size, 0);
});

test("when Redis errors or hangs, each task still counts in its own memory and never waits on Redis", async () => {
  const fake = installFakeRedis({ failing: true, bounded: true });
  cleanups.push(fake.restore);
  const failing = await replica({ perHour: LIMIT, mode: "enforce" });
  for (let i = 0; i < LIMIT; i += 1) assert.equal((await failing()).status, 200);
  assert.equal((await failing()).status, 429, "never admits everything");

  const hang = vi.spyOn(redis, "getBoundedRedis").mockReturnValue({ eval: () => new Promise(() => {}) } as unknown as ReturnType<typeof redis.getBoundedRedis>);
  cleanups.push(() => hang.mockRestore());
  const hanging = await replica({ perHour: LIMIT, mode: "enforce" });
  const started = Date.now();
  for (let i = 0; i < LIMIT; i += 1) assert.equal((await hanging()).status, 200);
  assert.equal((await hanging()).status, 429);
  assert.ok(Date.now() - started < 4 * 1000, "each count gives up on Redis after its deadline");
});
