import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { isRuntimeRetired, RUNTIMES } from "@botiverse/raft-shared";
import {
  ALLOWED_RUNTIMES_ENV,
  isRuntimeAllowed,
  parseAllowedRuntimes,
  reportAllowedRuntimes,
  resetAllowedRuntimesForTests,
  runtimeNotAllowedReason,
} from "./allowedRuntimes";
import { detectRuntimes } from "./core";
import { getDriver, runtimeIdsShippedWithComputer, tryGetDriver } from "./drivers/index";

function withAllowlist<T>(value: string | undefined, run: () => T): T {
  const previous = process.env[ALLOWED_RUNTIMES_ENV];
  if (value === undefined) delete process.env[ALLOWED_RUNTIMES_ENV];
  else process.env[ALLOWED_RUNTIMES_ENV] = value;
  resetAllowedRuntimesForTests();
  try {
    return run();
  } finally {
    if (previous === undefined) delete process.env[ALLOWED_RUNTIMES_ENV];
    else process.env[ALLOWED_RUNTIMES_ENV] = previous;
    resetAllowedRuntimesForTests();
  }
}

test("parse: unset or nothing listed is every runtime; ids are trimmed, lower-cased, empties ignored, unknown kept", () => {
  assert.equal(parseAllowedRuntimes(undefined), null);
  assert.equal(parseAllowedRuntimes(""), null);
  assert.equal(parseAllowedRuntimes(" , ,, "), null);
  assert.deepEqual([...parseAllowedRuntimes(" Claude , antigravity,,DSH ,nope")!], ["claude", "antigravity", "dsh", "nope"]);
});

test("unset: every runtime allowed, no refusal sentence, no start report", () => {
  withAllowlist(undefined, () => {
    assert.equal(isRuntimeAllowed("cursor"), true);
    assert.equal(runtimeNotAllowedReason("cursor"), null);
    const events: unknown[] = [];
    const lines: string[] = [];
    assert.equal(reportAllowedRuntimes((name, attrs) => events.push({ name, attrs }), (line) => lines.push(line)), false);
    assert.deepEqual(events, []);
    assert.deepEqual(lines, []);
  });
  withAllowlist(" ", () => assert.equal(isRuntimeAllowed("cursor"), true));
});

test("set: listed runtimes only (case-insensitive), the refusal names the variable, the start reports once with unknown ids", () => {
  withAllowlist("claude, Antigravity,dsh,nope", () => {
    assert.equal(isRuntimeAllowed("claude"), true);
    assert.equal(isRuntimeAllowed("antigravity"), true);
    assert.equal(isRuntimeAllowed("CLAUDE"), true);
    assert.equal(isRuntimeAllowed("cursor"), false);
    assert.equal(runtimeNotAllowedReason("claude"), null);
    assert.equal(
      runtimeNotAllowedReason("cursor"),
      'Runtime "cursor" is not allowed on this Computer (RAFT_DAEMON_ALLOWED_RUNTIMES=claude,antigravity,dsh,nope).',
    );
    const events: Array<{ name: string; attrs: Record<string, unknown> }> = [];
    const lines: string[] = [];
    assert.equal(reportAllowedRuntimes((name, attrs) => events.push({ name, attrs }), (line) => lines.push(line)), true);
    assert.deepEqual(events, [{ name: "daemon.runtimes.allowlist", attrs: { allowed: "claude,antigravity,dsh,nope", unknown: "nope" } }]);
    assert.equal(lines.length, 1);
    assert.match(lines[0]!, /RAFT_DAEMON_ALLOWED_RUNTIMES: only claude, antigravity, dsh, nope .*nope/);
  });
});

test("getDriver refuses an unlisted runtime with the sentence; a retired one keeps its own; tryGetDriver is the plain lookup", () => {
  withAllowlist("claude,antigravity,dsh", () => {
    assert.throws(() => getDriver("cursor"), /^Error: Runtime "cursor" is not allowed on this Computer \(RAFT_DAEMON_ALLOWED_RUNTIMES=claude,antigravity,dsh\)\.$/);
    assert.equal(getDriver("claude").id, "claude");
    assert.ok(tryGetDriver("cursor"));
    // Not refused for the allowlist: nothing else in the daemon breaks on it.
    assert.doesNotThrow(() => runtimeIdsShippedWithComputer());
  });
  withAllowlist("claude,gemini", () => {
    assert.throws(() => getDriver("gemini"), /is no longer supported/);
  });
  withAllowlist(undefined, () => {
    assert.equal(getDriver("cursor").id, "cursor");
  });
});

test("detection: an unlisted runtime is never probed (nor its driver taken) and never detected; unset probes every active runtime", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "slock-allowed-runtimes-detect-"));
  const oldPath = process.env.PATH;
  const oldHome = process.env.HOME;
  try {
    process.env.PATH = tmp;
    process.env.HOME = tmp;
    const checkedWith = (value: string | undefined) => withAllowlist(value, () => {
      const checked: string[] = [];
      const detection = detectRuntimes(undefined, { onRuntimeChecked: (row) => checked.push(row.runtime) });
      return { checked, ids: detection.ids };
    });
    const limited = checkedWith("builtin,nope");
    assert.deepEqual(limited.checked, ["builtin"]);
    assert.ok(limited.ids.every((id) => id === "builtin"), `only builtin may be detected: ${limited.ids.join(",")}`);
    const all = checkedWith(undefined);
    assert.deepEqual(all.checked.sort(), RUNTIMES.map((runtime) => runtime.id).filter((id) => !isRuntimeRetired(id)).sort());
  } finally {
    if (oldPath === undefined) delete process.env.PATH;
    else process.env.PATH = oldPath;
    if (oldHome === undefined) delete process.env.HOME;
    else process.env.HOME = oldHome;
    await rm(tmp, { recursive: true, force: true });
  }
});
