// `raft ui guide` (#proj-chat:#74, docs/contracts/message-gen-ui.md "Agent
// guidance"): what an agent reads before it writes its first view. Raft's
// Host Manifest (shared messageUiGuide.ts) goes through Sprout's
// `buildHostContract`, and Raft's own text stands before it.
//
// `@sprout-build/core/ax` is text only: it imports the protocol's constants
// and nothing of the QuickJS sandbox, so the API process may load it (the
// check itself never runs here: messageUiCheck.ts).
import { buildHostContract, CONTRACT_V2_B2 } from "@sprout-build/core/ax";
import { formatMessageUiGuide, RAFT_MESSAGE_UI_HOST_MANIFEST } from "@botiverse/raft-shared";

/** The heading of the section Sprout writes for shared state and host actions; the guide never has it. */
export const SPROUT_SHARED_STATE_HEADING = "## Shared State & Host Actions";

/** Sprout's contract for Raft's Host Manifest, as Sprout writes it. */
export function buildRaftMessageUiHostContract(): string {
  return buildHostContract(RAFT_MESSAGE_UI_HOST_MANIFEST);
}

/**
 * Sprout's contract without its shared-state section. `buildHostContract`
 * writes its constant `CONTRACT_V2_B2` ("Shared State & Host Actions")
 * whenever the manifest declares no actions; phase 1 offers a view neither
 * shared state nor host actions, so exactly that section is taken out and the
 * blank lines around it are closed. messageUiGuide.test.ts fails when Sprout's
 * output no longer holds the constant.
 */
export function withoutSharedStateSection(contract: string): string {
  return contract.replace(CONTRACT_V2_B2, "").replace(/\n{3,}/gu, "\n\n");
}

let cachedGuide: string | null = null;

/** The guide's text. The same for every Server that has the feature, so it is built once. */
export function messageUiGuideText(): string {
  cachedGuide ??= formatMessageUiGuide(withoutSharedStateSection(buildRaftMessageUiHostContract()));
  return cachedGuide;
}
