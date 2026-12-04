// The offline copy of the Manual's `recovery` topic that the raft CLI prints
// when `raft manual get/search` gets no answer from the server
// (packages/cli/src/commands/knowledge/offlineRecovery.ts). The page itself is
// manual/agent-knowledge/recovery.md; the CLI bundle cannot read the repo, so
// the page is copied into manualRecoverySnapshot.generated.ts. Regenerate:
// pnpm --filter @botiverse/raft-shared generate:manual-recovery-snapshot
// manualRecoverySnapshot.test.ts fails when the copy is stale.

import { MANUAL_RECOVERY_PAGE } from "./manualRecoverySnapshot.generated";

export { MANUAL_RECOVERY_PAGE };

/** The repo path of the page the copy is made from. */
export const MANUAL_RECOVERY_SOURCE_PATH = "manual/agent-knowledge/recovery.md";

/**
 * What the agent reads: the page without its frontmatter and source-only
 * `{/* ... *\/}` comments (the server strips the same comments when it serves
 * the topic). The page has no code fences, so no fence handling is needed;
 * the test refuses a page that gains one.
 */
export function renderManualRecoverySnapshot(source: string): string {
  if (/^```/m.test(source)) throw new Error("recovery.md must not contain code fences: the offline copy strips comments without fence handling");
  return `${source
    .replace(/^---\n[\s\S]*?\n---\n/, "")
    .replace(/\{\/\*[\s\S]*?\*\/\}\n*/g, "")
    .trim()}\n`;
}
