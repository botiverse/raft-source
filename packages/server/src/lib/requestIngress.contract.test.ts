// Repo-wide: only lib/requestIngress.ts may read CloudFront's viewer headers
// (a direct caller can send any of them; only requestIngress knows whether
// the request came through our CloudFront). Reads the source tree, so it is a
// contract test (scripts/ci/select-server-touched-tests.ts runs it on every PR).
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

test("no module but requestIngress.ts reads a CloudFront-Viewer-* header", () => {
  // A direct caller can send any of them; only requestIngress knows whether
  // this request came through our CloudFront.
  const src = join(dirname(fileURLToPath(import.meta.url)), "..");
  const files = (dir: string): string[] => readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === "node_modules" ? [] : files(path);
    return /\.ts$/.test(name) && !/\.test\.ts$/.test(name) ? [path] : [];
  });
  const readers = files(src)
    .filter((file) => relative(src, file) !== join("lib", "requestIngress.ts"))
    .filter((file) => /["']cloudfront-viewer-/i.test(readFileSync(file, "utf8")))
    .map((file) => relative(src, file));
  assert.deepEqual(readers, [], "read it from requestIngress(req)");
});
