import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Scans the whole server source, so a change anywhere can break it: the
// `.contract.test.ts` name makes it run on every PR. The writer's behaviour
// tests stay in attachmentProjectionWriterService.test.ts.

test("production attachment inserts are limited to the projection writer and atomic forward copier", () => {
  const sourceRoot = fileURLToPath(new URL("../", import.meta.url));
  const directInsertFiles: string[] = [];
  const artifactInsertFiles: string[] = [];
  const visit = (directory: string) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        // src/test holds test-only fixtures (attachmentObjectFixture.ts seeds
        // projections directly); it never runs in production.
        if (absolute === path.join(sourceRoot, "test")) continue;
        visit(absolute);
      } else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) {
        const source = readFileSync(absolute, "utf8");
        if (/\.insert\s*\(\s*attachments\s*\)/.test(source)) {
          directInsertFiles.push(path.relative(sourceRoot, absolute));
        }
        if (/\.insert\s*\(\s*attachmentStorageArtifacts\s*\)/.test(source)) {
          artifactInsertFiles.push(path.relative(sourceRoot, absolute));
        }
      }
    }
  };
  visit(sourceRoot);
  assert.deepEqual(directInsertFiles, [
    "services/attachmentForwardService.ts",
    "services/attachmentProjectionWriterService.ts",
  ]);
  assert.deepEqual(artifactInsertFiles, [
    "services/attachmentArtifactOwnershipService.ts",
    "services/attachmentTransferIntentService.ts",
  ]);
});
