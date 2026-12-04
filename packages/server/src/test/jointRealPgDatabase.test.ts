import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "vitest";
import { createJointRealPgClient, createJointRealPgPool } from "./jointRealPgDatabase";

test("createJointRealPgPool handles pool and connected-client 57P01 errors without uncaught exceptions", async () => {
  const pool = createJointRealPgPool({ connectionString: "postgresql://127.0.0.1:1/unused", max: 1 }, "unit-test-pool");
  try {
    const adminShutdown = Object.assign(new Error("terminating connection due to administrator command"), { code: "57P01" });
    // Idle-client / pg-pool.end() race: pg-pool's idleListener forwards 57P01 to pool.emit('error').
    assert.doesNotThrow(() => {
      pool.emit("error", adminShutdown);
    });
    // Checked-out client race: attachPoolClientErrorHandler listens on pool 'connect'.
    const fakeClient = new EventEmitter();
    pool.emit("connect", fakeClient);
    assert.doesNotThrow(() => {
      fakeClient.emit("error", adminShutdown);
    });
  } finally {
    await pool.end();
  }
});

test("createJointRealPgClient handles 57P01 errors without uncaught exceptions", () => {
  const client = createJointRealPgClient({ connectionString: "postgresql://127.0.0.1:1/unused" }, "unit-test-client");
  const adminShutdown = Object.assign(new Error("terminating connection due to administrator command"), { code: "57P01" });
  assert.doesNotThrow(() => {
    client.emit("error", adminShutdown);
  });
});

test("every pg.Pool/pg.Client in test:joint-source-preview-real-pg has an error listener", () => {
  const serverDir = fileURLToPath(new URL("../..", import.meta.url));
  const pkg = JSON.parse(readFileSync(path.join(serverDir, "package.json"), "utf8")) as {
    scripts: Record<string, string>;
  };
  const files = pkg.scripts["test:joint-source-preview-real-pg"]?.match(/src\/[^\s]+/g) ?? [];
  assert.ok(files.length > 0, "test:joint-source-preview-real-pg must list test files");

  const unguarded: string[] = [];
  for (const rel of files) {
    const lines = readFileSync(path.join(serverDir, rel), "utf8").split("\n");
    lines.forEach((line, index) => {
      if (!/new\s+(?:pg\.)?(?:Pool|Client)\b/.test(line)) return;
      const nearby = lines.slice(index, index + 6).join("\n");
      if (!/\.on\(\s*["']error["']/.test(nearby)) {
        unguarded.push(`${rel}:${index + 1}: ${line.trim()}`);
      }
    });
  }
  assert.deepEqual(unguarded, [], `unguarded pg Pool/Client instances found:\n${unguarded.join("\n")}`);
});
