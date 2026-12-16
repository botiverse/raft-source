// #triage:#824: one person's read mutations in flight on a task are capped; the
// one past the cap is refused 429 read_mutation_busy before its handler runs
// (so before any database connection), and a finished or closed response gives
// its slot back exactly once.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import type { NextFunction, Request, Response } from "express";
import { register } from "../metrics";
import {
  capReadMutationInFlight,
  DEFAULT_READ_MUTATION_IN_FLIGHT_CAP,
  RECOMMENDED_READ_MUTATION_IN_FLIGHT_CAP,
  READ_MUTATION_IN_FLIGHT_CAP_ENV,
  readMutationsInFlight,
  resetReadMutationInFlightForTests,
  resolveReadMutationInFlightCap,
  tryTakeReadMutationSlot,
} from "./readMutationInFlightCap";

type FakeResponse = EventEmitter & {
  statusCode: number;
  headers: Record<string, string>;
  body: unknown;
  locals: Record<string, unknown>;
};

function fakeResponse(): FakeResponse {
  const res = new EventEmitter() as FakeResponse;
  res.statusCode = 200;
  res.headers = {};
  res.body = undefined;
  res.locals = {};
  Object.assign(res, {
    setHeader(name: string, value: string) {
      res.headers[name.toLowerCase()] = value;
      return res;
    },
    status(code: number) {
      res.statusCode = code;
      return res;
    },
    json(body: unknown) {
      res.body = body;
      return res;
    },
  });
  return res;
}

function run(userId: string | undefined, route: Parameters<typeof capReadMutationInFlight>[0] = "thread_done") {
  const res = fakeResponse();
  let nextCalls = 0;
  const next: NextFunction = () => {
    nextCalls += 1;
  };
  capReadMutationInFlight(route)({ userId } as unknown as Request, res as unknown as Response, next);
  return { res, nextCalled: nextCalls === 1 };
}

async function refusedCount(route: string): Promise<number> {
  const metric = await register.getSingleMetric("slock_read_mutation_in_flight_refused_total")?.get();
  return metric?.values.find((value) => value.labels.route === route)?.value ?? 0;
}

beforeEach(() => {
  resetReadMutationInFlightForTests();
  vi.unstubAllEnvs();
  // Off by default; these tests run with the cap production turns on.
  vi.stubEnv(READ_MUTATION_IN_FLIGHT_CAP_ENV, String(RECOMMENDED_READ_MUTATION_IN_FLIGHT_CAP));
});

afterAll(() => {
  resetReadMutationInFlightForTests();
  vi.unstubAllEnvs();
});

test("the cap is off by default, reads a non-negative integer from the environment, and ignores anything else", () => {
  assert.equal(DEFAULT_READ_MUTATION_IN_FLIGHT_CAP, 0);
  assert.equal(RECOMMENDED_READ_MUTATION_IN_FLIGHT_CAP, 4);
  assert.equal(resolveReadMutationInFlightCap({}), 0);
  assert.equal(resolveReadMutationInFlightCap({ [READ_MUTATION_IN_FLIGHT_CAP_ENV]: "" }), 0);
  assert.equal(resolveReadMutationInFlightCap({ [READ_MUTATION_IN_FLIGHT_CAP_ENV]: "4" }), 4);
  assert.equal(resolveReadMutationInFlightCap({ [READ_MUTATION_IN_FLIGHT_CAP_ENV]: "2" }), 2);
  assert.equal(resolveReadMutationInFlightCap({ [READ_MUTATION_IN_FLIGHT_CAP_ENV]: "0" }), 0);
  assert.equal(resolveReadMutationInFlightCap({ [READ_MUTATION_IN_FLIGHT_CAP_ENV]: "-1" }), 0);
  assert.equal(resolveReadMutationInFlightCap({ [READ_MUTATION_IN_FLIGHT_CAP_ENV]: "1.5" }), 0);
  assert.equal(resolveReadMutationInFlightCap({ [READ_MUTATION_IN_FLIGHT_CAP_ENV]: "many" }), 0);
});

test("unset, the guard is off: a burst all passes and nothing is counted", () => {
  vi.unstubAllEnvs();
  vi.stubEnv(READ_MUTATION_IN_FLIGHT_CAP_ENV, undefined);
  for (let i = 0; i < 20; i += 1) assert.equal(run("alice").nextCalled, true);
  assert.equal(readMutationsInFlight("alice"), 0);
});

test("up to the cap pass; the next is refused 429 read_mutation_busy with Retry-After and never reaches the handler", async () => {
  const before = await refusedCount("thread_done");
  const passed = Array.from({ length: 4 }, () => run("alice"));
  assert.ok(passed.every((call) => call.nextCalled));
  assert.equal(readMutationsInFlight("alice"), 4);

  const refused = run("alice");
  assert.equal(refused.nextCalled, false, "the handler (and its database work) never runs");
  assert.equal(refused.res.statusCode, 429);
  assert.equal(refused.res.headers["retry-after"], "1");
  assert.equal(refused.res.headers["cache-control"], "no-store");
  assert.deepEqual(refused.res.body, {
    error: "Too many read or Done changes are still in progress for you; send this one again in a moment.",
    code: "read_mutation_busy",
    errorCode: "read_mutation_busy",
    retryAfterSeconds: 1,
  });
  assert.equal(readMutationsInFlight("alice"), 4, "a refusal takes no slot");
  assert.equal(await refusedCount("thread_done"), before + 1);

  // Another person is not affected by alice's burst.
  assert.equal(run("bob").nextCalled, true);
});

test("a finished or closed response gives its slot back once, even when both events fire", () => {
  const calls = Array.from({ length: 4 }, () => run("alice"));
  calls[0].res.emit("finish");
  calls[0].res.emit("close");
  assert.equal(readMutationsInFlight("alice"), 3, "finish then close releases one slot, not two");
  calls[1].res.emit("close");
  assert.equal(readMutationsInFlight("alice"), 2, "a client that went away releases its slot");

  assert.equal(run("alice").nextCalled, true);
  assert.equal(run("alice").nextCalled, true);
  assert.equal(run("alice").nextCalled, false, "back at the cap");

  for (const call of calls) {
    call.res.emit("finish");
    call.res.emit("close");
  }
  assert.equal(readMutationsInFlight("alice"), 2, "the two later requests still hold theirs");
});

test("a cap of 0 turns the guard off; a request without a user passes through untouched", () => {
  vi.stubEnv(READ_MUTATION_IN_FLIGHT_CAP_ENV, "0");
  for (let i = 0; i < 20; i += 1) assert.equal(run("alice").nextCalled, true);
  assert.equal(readMutationsInFlight("alice"), 0, "nothing is counted while off");
  vi.unstubAllEnvs();

  const anonymous = run(undefined);
  assert.equal(anonymous.nextCalled, true);
  assert.equal(anonymous.res.statusCode, 200);
});

test("the env cap applies per request: lowering it refuses the next request past the new cap", () => {
  vi.stubEnv(READ_MUTATION_IN_FLIGHT_CAP_ENV, "1");
  assert.equal(run("alice", "channel_read_all").nextCalled, true);
  const refused = run("alice", "channel_read_all");
  assert.equal(refused.nextCalled, false);
  assert.equal(refused.res.statusCode, 429);
});

test("tryTakeReadMutationSlot: a release is idempotent and the count never goes below zero", () => {
  const release = tryTakeReadMutationSlot("carol", 1);
  assert.ok(release);
  assert.equal(tryTakeReadMutationSlot("carol", 1), null);
  release();
  release();
  assert.equal(readMutationsInFlight("carol"), 0);
  assert.ok(tryTakeReadMutationSlot("carol", 1));
});
