import assert from "node:assert/strict";
import test from "node:test";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_LOCAL_TEST_CONCURRENCY,
  TEST_CONCURRENCY_ENV,
  buildNodeTestArgs,
  discoverTestFiles,
  hasPositionalTestArgs,
  isCi,
  positiveIntegerEnv,
  resolveTestConcurrency,
} from "../scripts/run-tests";

const DISCOVERED = ["test/a.test.ts", "test/b.test.ts"];

test("isCi matches repo CI rules (CI=true/1 or GITHUB_ACTIONS=true)", () => {
  assert.equal(isCi({}), false);
  assert.equal(isCi({ CI: "false" }), false);
  assert.equal(isCi({ CI: "0" }), false);
  assert.equal(isCi({ CI: "true" }), true);
  assert.equal(isCi({ CI: "1" }), true);
  assert.equal(isCi({ GITHUB_ACTIONS: "true" }), true);
});

test("resolveTestConcurrency defaults to 1 locally and honors RAFT_TEST_MAX_WORKERS", () => {
  assert.equal(DEFAULT_LOCAL_TEST_CONCURRENCY, 1);
  assert.equal(resolveTestConcurrency([], {}), 1);
  assert.equal(resolveTestConcurrency([], { CI: "false" }), 1);
  assert.equal(resolveTestConcurrency([], { CI: "0" }), 1);
  assert.equal(resolveTestConcurrency([], { [TEST_CONCURRENCY_ENV]: "4" }), 4);
});

test("positiveIntegerEnv rejects non-positive and non-integer overrides", () => {
  for (const invalid of ["0", "-2", "abc", "1.5", " 2"]) {
    assert.throws(
      () => positiveIntegerEnv(TEST_CONCURRENCY_ENV, { [TEST_CONCURRENCY_ENV]: invalid }),
      /positive integer/,
    );
  }
  assert.equal(positiveIntegerEnv(TEST_CONCURRENCY_ENV, { [TEST_CONCURRENCY_ENV]: "" }), undefined);
});

test("resolveTestConcurrency leaves CI on Node default unless RAFT_TEST_MAX_WORKERS is set", () => {
  assert.equal(resolveTestConcurrency([], { CI: "true" }), undefined);
  assert.equal(resolveTestConcurrency([], { CI: "1" }), undefined);
  assert.equal(resolveTestConcurrency([], { GITHUB_ACTIONS: "true" }), undefined);
  assert.equal(resolveTestConcurrency([], { CI: "true", [TEST_CONCURRENCY_ENV]: "2" }), 2);
});

test("resolveTestConcurrency respects explicit --test-concurrency CLI flags", () => {
  assert.equal(resolveTestConcurrency(["--test-concurrency=3"], {}), undefined);
  assert.equal(resolveTestConcurrency(["--test-concurrency", "3"], {}), undefined);
  // A filename after `--` does not suppress local concurrency injection.
  assert.equal(resolveTestConcurrency(["--", "--test-concurrency=3"], {}), 1);
  // A value consumed by another option does not suppress local concurrency injection.
  assert.equal(resolveTestConcurrency(["--test-name-pattern", "--test-concurrency=2"], {}), 1);
  // Flags after a positional file are positional args to `node --test`, not test-runner options.
  assert.equal(resolveTestConcurrency(["test/a.test.ts", "--test-concurrency=2"], {}), 1);
});

test("hasPositionalTestArgs distinguishes flags, value flags, separators, and file args", () => {
  assert.equal(hasPositionalTestArgs([]), false);
  assert.equal(hasPositionalTestArgs(["--test-name-pattern", "foo"]), false);
  assert.equal(hasPositionalTestArgs(["--test-random-seed", "42"]), false);
  assert.equal(hasPositionalTestArgs(["--test-concurrency=2", "--test-timeout", "5000"]), false);
  assert.equal(hasPositionalTestArgs(["--"]), false);
  assert.equal(hasPositionalTestArgs(["test/a.test.ts"]), true);
  assert.equal(hasPositionalTestArgs(["--test-name-pattern", "foo", "test/a.test.ts"]), true);
  assert.equal(hasPositionalTestArgs(["--", "test/a.test.ts"]), true);
});

test("buildNodeTestArgs injects concurrency and discovered files only when needed", () => {
  assert.deepEqual(buildNodeTestArgs([], {}, DISCOVERED), [
    "--import",
    "tsx",
    "--test",
    "--test-concurrency=1",
    "test/a.test.ts",
    "test/b.test.ts",
  ]);
  assert.deepEqual(buildNodeTestArgs(["--", "test/only.test.ts"], {}, DISCOVERED), [
    "--import",
    "tsx",
    "--test",
    "--test-concurrency=1",
    "test/only.test.ts",
  ]);
  assert.deepEqual(buildNodeTestArgs(["--test-name-pattern", "foo"], {}, DISCOVERED), [
    "--import",
    "tsx",
    "--test",
    "--test-concurrency=1",
    "--test-name-pattern",
    "foo",
    "test/a.test.ts",
    "test/b.test.ts",
  ]);
  assert.deepEqual(buildNodeTestArgs(["--test-random-seed", "42"], {}, DISCOVERED), [
    "--import",
    "tsx",
    "--test",
    "--test-concurrency=1",
    "--test-random-seed",
    "42",
    "test/a.test.ts",
    "test/b.test.ts",
  ]);
  assert.deepEqual(buildNodeTestArgs(["--test-concurrency=3"], {}, DISCOVERED), [
    "--import",
    "tsx",
    "--test",
    "--test-concurrency=3",
    "test/a.test.ts",
    "test/b.test.ts",
  ]);
  assert.deepEqual(buildNodeTestArgs([], { CI: "true" }, DISCOVERED), [
    "--import",
    "tsx",
    "--test",
    "test/a.test.ts",
    "test/b.test.ts",
  ]);
});

test("discoverTestFiles finds sorted test/*.test.ts files in the package", () => {
  const packageRoot = resolve(dirnamePath(), "..");
  const files = discoverTestFiles(packageRoot);
  assert.ok(files.includes("test/run-tests.test.ts"));
  assert.ok(files.includes("test/workspace-porthole.test.ts"));
  assert.deepEqual(files, [...files].sort());
});

function dirnamePath(): string {
  return resolve(fileURLToPath(import.meta.url), "..");
}
