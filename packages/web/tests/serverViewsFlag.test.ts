// Raft Desktop's per-person switch for one page per server (host/serverViewsFlag.ts, #proj-desktop:#56):
// what the page reports to the shell, when, and that every sign-out makes the shell forget it.
import assert from "node:assert/strict";
import type { DesktopServerViewsBridge, DesktopServerViewsFlagBridge } from "@botiverse/raft-shared";

class MemoryStorage {
  private readonly values = new Map<string, string>();
  get length() { return this.values.size; }
  key(index: number) { return [...this.values.keys()][index] ?? null; }
  getItem(key: string) { return this.values.get(key) ?? null; }
  setItem(key: string, value: string) { this.values.set(key, value); }
  removeItem(key: string) { this.values.delete(key); }
  clear() { this.values.clear(); }
}
const fakeWindow = Object.assign(new EventTarget(), {
  location: { pathname: "/", search: "", hash: "" },
});
Object.defineProperty(globalThis, "localStorage", { configurable: true, value: new MemoryStorage() });
Object.defineProperty(globalThis, "window", { configurable: true, value: fakeWindow });

const { DESKTOP_SERVER_VIEWS_FEATURE_FLAG_KEY } = await import("@botiverse/raft-shared");
const { createServerViewsFlagReporter, definiteServerViewsFlag, serverViewsFlagReason, SERVER_VIEWS_FLAG_STALE_MS, startDesktopServerViewsFlagReport } = await import("../src/host/serverViewsFlag");
const { getServerViewsFlagBridge, notifyRootServerSignedOut } = await import("../src/host/serverViews");

const KEY = DESKTOP_SERVER_VIEWS_FEATURE_FLAG_KEY;

function setDesktop(bridge: { serverViews?: Partial<DesktopServerViewsBridge>; serverViewsFlag?: Partial<DesktopServerViewsFlagBridge> } | null) {
  if (!bridge) {
    delete (fakeWindow as { raftDesktop?: unknown }).raftDesktop;
    return;
  }
  (fakeWindow as { raftDesktop?: unknown }).raftDesktop = { isDesktop: true, facts: {}, platform: "darwin", titleBar: undefined, versions: { electron: "1", chrome: "1" }, ...bridge };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

function harness(initialUser: string | null) {
  const reports: [string, boolean][] = [];
  let clears = 0;
  let user = initialUser;
  let userHandler: ((id: string | null) => void) | null = null;
  let returnHandler: (() => void) | null = null;
  const pending: ReturnType<typeof deferred<unknown>>[] = [];
  let now = 1_000;
  const stop = createServerViewsFlagReporter({
    bridge: { report: (userId, enabled) => { reports.push([userId, enabled]); }, clear: () => {} },
    currentUserId: () => user,
    onUserChange: (handler) => { userHandler = handler; return () => { userHandler = null; }; },
    evaluate: () => { const d = deferred<unknown>(); pending.push(d); return d.promise; },
    onReturn: (handler) => { returnHandler = handler; return () => { returnHandler = null; }; },
    now: () => now,
    clearCount: () => clears,
  });
  return {
    clear() { clears += 1; },
    reports,
    pending,
    signIn(id: string | null) { user = id; userHandler?.(id); },
    back(ms: number) { now += ms; returnHandler?.(); },
    stop,
  };
}

const answer = (enabled: boolean, extra: Record<string, unknown> = {}) => [{ key: KEY, enabled, decision: enabled ? "enabled" : "disabled", reason: "user_rule", ...extra }];

test("only a definite answer for the flag is reported", () => {
  assert.equal(definiteServerViewsFlag(answer(true)), true);
  assert.equal(definiteServerViewsFlag(answer(false)), false);
  assert.equal(definiteServerViewsFlag([{ key: KEY, enabled: false, reason: "default" }]), false, "an older server without decision");
  assert.equal(definiteServerViewsFlag([{ key: KEY, enabled: false, decision: "undetermined", reason: "lab_read_failed" }]), null);
  assert.equal(definiteServerViewsFlag([{ key: KEY, enabled: false, decision: "disabled", reason: "missing_flag" }]), null, "a server without the flag says nothing");
  assert.equal(definiteServerViewsFlag([{ key: KEY, enabled: true, decision: "disabled" }]), null, "inconsistent");
  assert.equal(definiteServerViewsFlag([{ key: "other", enabled: true }]), null);
  assert.equal(definiteServerViewsFlag(undefined), null);
});

test("the server's reason goes to the shell with the answer: a Lab's on (lab_rule) apart from a user rule's (user_rule)", async () => {
  assert.equal(serverViewsFlagReason(answer(true, { reason: "lab_rule" })), "lab_rule");
  assert.equal(serverViewsFlagReason([{ key: KEY, enabled: true }]), undefined, "an older server without reason");
  assert.equal(serverViewsFlagReason([{ key: KEY, enabled: true, reason: 7 }]), undefined);
  assert.equal(serverViewsFlagReason(undefined), undefined);

  for (const [evaluations, expected] of [
    [answer(true, { reason: "lab_rule" }), [["alice", true, "lab_rule"]]],
    [answer(true), [["alice", true, "user_rule"]]],
    [answer(false, { reason: "default" }), [["alice", false, "default"]]],
    [[{ key: KEY, enabled: true, decision: "enabled" }], [["alice", true]]],
  ] as [unknown, unknown[][]][]) {
    const calls: unknown[][] = [];
    let resolve!: (value: unknown) => void;
    const stop = createServerViewsFlagReporter({
      bridge: { report: (...args: unknown[]) => { calls.push(args); }, clear: () => {} } as DesktopServerViewsFlagBridge,
      currentUserId: () => "alice",
      onUserChange: () => () => {},
      evaluate: () => new Promise((res) => { resolve = res; }),
      onReturn: () => () => {},
      now: () => 0,
    });
    resolve(evaluations);
    await flush();
    assert.deepEqual(calls, expected, "no reason from the server: none sent (the shell reads it as a user rule)");
    stop();
  }
});

test("evaluates once for the signed-in person and reports their answer", async () => {
  const h = harness("alice");
  assert.equal(h.pending.length, 1);
  h.pending[0]!.resolve(answer(true));
  await flush();
  assert.deepEqual(h.reports, [["alice", true]]);
  h.back(1_000);
  assert.equal(h.pending.length, 1, "not again before it is stale");
  h.back(SERVER_VIEWS_FLAG_STALE_MS);
  assert.equal(h.pending.length, 2, "again when the page comes back after a while");
  h.pending[1]!.resolve(answer(false));
  await flush();
  assert.deepEqual(h.reports, [["alice", true], ["alice", false]]);
  h.stop();
});

test("a failed evaluation reports nothing; the page's next return tries again", async () => {
  const h = harness("alice");
  h.pending[0]!.reject(new Error("offline"));
  await flush();
  assert.deepEqual(h.reports, []);
  h.back(1);
  assert.equal(h.pending.length, 2);
  h.stop();
});

test("an undetermined answer reports nothing and is retried on the page's next return", async () => {
  const h = harness("alice");
  h.pending[0]!.resolve([{ key: KEY, enabled: false, decision: "undetermined", reason: "lab_read_failed" }]);
  await flush();
  assert.deepEqual(h.reports, []);
  h.back(1);
  assert.equal(h.pending.length, 2);
  h.stop();
});

test("an answer for someone who signed out or was replaced meanwhile is never reported, and the next person gets their own", async () => {
  const h = harness("alice");
  h.signIn(null);
  h.signIn("bob");
  assert.equal(h.pending.length, 2);
  h.pending[0]!.resolve(answer(true)); // alice's on, late
  h.pending[1]!.resolve(answer(false));
  await flush();
  assert.deepEqual(h.reports, [["bob", false]]);
  h.stop();
});

test("a sign-out's clear while the store still names the person drops their late answer", async () => {
  const h = harness("alice");
  h.clear(); // clearAuthAndRedirect: the clear goes out before the store forgets alice
  h.pending[0]!.resolve(answer(true));
  await flush();
  assert.deepEqual(h.reports, []);
  h.stop();
});

test("a server without the flag is not asked again on every return", async () => {
  const h = harness("alice");
  h.pending[0]!.resolve([{ key: KEY, enabled: false, decision: "disabled", reason: "missing_flag" }]);
  await flush();
  h.back(1);
  assert.equal(h.pending.length, 1);
  h.back(SERVER_VIEWS_FLAG_STALE_MS);
  assert.equal(h.pending.length, 2);
  h.stop();
});

test("signed out at start: nothing until someone signs in", async () => {
  const h = harness(null);
  assert.equal(h.pending.length, 0);
  h.back(SERVER_VIEWS_FLAG_STALE_MS);
  assert.equal(h.pending.length, 0);
  h.signIn("carol");
  h.pending[0]!.resolve(answer(true));
  await flush();
  assert.deepEqual(h.reports, [["carol", true]]);
  h.stop();
});

test("bridge contract: feature-detected; every sign-out clears the kept answer from any page, signedOut stays root-only", () => {
  setDesktop(null);
  assert.equal(getServerViewsFlagBridge(), null, "browser");
  notifyRootServerSignedOut(); // no throw
  assert.equal(typeof startDesktopServerViewsFlagReport(), "function", "a no-op outside Desktop");

  setDesktop({});
  assert.equal(getServerViewsFlagBridge(), null, "a Desktop that predates it");
  notifyRootServerSignedOut();

  let clears = 0;
  let signedOut = 0;
  const flag = { report: () => {}, clear: () => { clears += 1; } };
  setDesktop({ serverViewsFlag: flag });
  notifyRootServerSignedOut();
  assert.equal(clears, 1, "cleared even while this launch runs one page for all servers");

  setDesktop({ serverViewsFlag: flag, serverViews: { serverId: null, signedOut: () => { signedOut += 1; } } });
  notifyRootServerSignedOut();
  assert.deepEqual([clears, signedOut], [2, 1]);

  setDesktop({ serverViewsFlag: flag, serverViews: { serverId: "s2", signedOut: () => { signedOut += 1; } } });
  notifyRootServerSignedOut();
  assert.deepEqual([clears, signedOut], [3, 1], "a secondary page clears too, but never sends signedOut");

  setDesktop({ serverViewsFlag: { report: () => {}, clear: () => { throw new Error("gone"); } } });
  notifyRootServerSignedOut(); // a shell that went away never breaks sign-out
  setDesktop(null);
});
