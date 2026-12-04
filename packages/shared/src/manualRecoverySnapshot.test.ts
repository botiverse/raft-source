import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";

import { MANUAL_RECOVERY_PAGE, MANUAL_RECOVERY_SOURCE_PATH, renderManualRecoverySnapshot } from "./manualRecoverySnapshot";

const repoRoot = path.resolve(import.meta.dirname, "../../..");

test("the CLI's offline copy matches manual/agent-knowledge/recovery.md", () => {
  const source = readFileSync(path.join(repoRoot, MANUAL_RECOVERY_SOURCE_PATH), "utf8");
  assert.equal(
    MANUAL_RECOVERY_PAGE,
    renderManualRecoverySnapshot(source),
    "stale: run pnpm --filter @botiverse/raft-shared generate:manual-recovery-snapshot",
  );
});

test("the offline copy drops frontmatter and source-only comments, and stays small", () => {
  assert.doesNotMatch(MANUAL_RECOVERY_PAGE, /^---/);
  assert.doesNotMatch(MANUAL_RECOVERY_PAGE, /\{\/\*/);
  assert.match(MANUAL_RECOVERY_PAGE, /^# When Raft can't be reached/);
  // Read when nothing else can be: a page, not a manual.
  assert.ok(Buffer.byteLength(MANUAL_RECOVERY_PAGE, "utf8") < 4_096, "keep the recovery page under 4 KB");
});

test("a page with a code fence is refused rather than half-stripped", () => {
  assert.throws(() => renderManualRecoverySnapshot("# x\n```\n{/* kept */}\n```\n"), /code fences/);
});
