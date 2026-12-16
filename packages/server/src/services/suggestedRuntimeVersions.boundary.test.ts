import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "vitest";

// The live suggested-versions copy only feeds the model field's hint
// (docs/contracts/suggested-runtime-versions.md): on the server it is read by
// the machine list and nothing else, and the daemon (which runs upgrades) never
// sees it.
const SERVER_SRC = join(import.meta.dirname, "..");
const PACKAGES = join(SERVER_SRC, "..", "..");

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === "dist") continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...sourceFiles(path));
    else if (/\.tsx?$/u.test(name) && !/\.test\.tsx?$/u.test(name)) out.push(path);
  }
  return out;
}

test("only the machine list reads the live suggested-versions service", () => {
  const readers = sourceFiles(SERVER_SRC)
    .filter((path) => /(?:from\s*|import\(\s*)["'][^"']*\/suggestedRuntimeVersionsService["']/u.test(readFileSync(path, "utf8")))
    .map((path) => relative(SERVER_SRC, path))
    .filter((path) => path !== "services/suggestedRuntimeVersionsService.ts");
  assert.deepEqual(readers, ["routes/servers.ts"]);
});

test("only the GET machine list handler reads it, not buildMachineList's other callers", () => {
  const source = readFileSync(join(SERVER_SRC, "routes", "servers.ts"), "utf8");
  const calls = [...source.matchAll(/getServedSuggestedRuntimeVersions\(/gu)].map((match) => match.index);
  assert.equal(calls.length, 1);
  const handler = source.indexOf('serverRouter.get("/:id/machines", ');
  assert.ok(handler > 0);
  const nextRoute = source.indexOf("serverRouter.", handler + 1);
  assert.ok(calls[0]! > handler && calls[0]! < nextRoute, "call sits inside GET /:id/machines");
  const builder = source.indexOf("export async function buildMachineList(");
  const builderEnd = source.indexOf("\n}\n", builder);
  assert.ok(builder > 0 && builderEnd > builder);
  assert.doesNotMatch(source.slice(builder, builderEnd), /suggestedRuntimeVersions/u);
});

test("the daemon never reads the live suggested versions or OAR's published URL", () => {
  const daemonSrc = join(PACKAGES, "daemon", "src");
  const hits = sourceFiles(daemonSrc)
    .filter((path) => /suggestedRuntimeVersions|SUGGESTED_VERSIONS_URL/u.test(readFileSync(path, "utf8")))
    .map((path) => relative(PACKAGES, path));
  assert.deepEqual(hits, []);
});
