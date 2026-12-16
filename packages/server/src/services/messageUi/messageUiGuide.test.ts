import { describe, expect, it } from "vitest";
import { CONTRACT_V2_B2 } from "@sprout-build/core/ax";
import { MESSAGE_UI_GUIDE_EXAMPLE } from "@botiverse/raft-shared";
import { buildRaftMessageUiHostContract, messageUiGuideText, SPROUT_SHARED_STATE_HEADING, withoutSharedStateSection } from "./messageUiGuide";

describe("raft ui guide text", () => {
  it("Sprout's contract still holds the shared-state section as its constant, and the guide takes exactly that out", () => {
    const contract = buildRaftMessageUiHostContract();
    expect(CONTRACT_V2_B2.startsWith(SPROUT_SHARED_STATE_HEADING)).toBe(true);
    // A Sprout that words the section another way would leave it in the guide: fail here first.
    expect(contract.includes(CONTRACT_V2_B2)).toBe(true);
    const without = withoutSharedStateSection(contract);
    expect(without).not.toContain(SPROUT_SHARED_STATE_HEADING);
    expect(without).not.toMatch(/\n{3,}/u);
    expect(without.length).toBeLessThan(contract.length - CONTRACT_V2_B2.length + 1);
  });

  it("says when to send a view, then how to write one, without shared state or host actions", () => {
    const guide = messageUiGuideText();
    expect(guide).not.toContain(SPROUT_SHARED_STATE_HEADING);
    for (const part of [
      "**When to send a view**",
      "## When to Use UI vs Plain Text (Host Policy)",
      "## Registered Host Components",
      "- Chart(no-events)",
      "## Deterministic Workload Limits",
      "- VNode tree: <= 2,000 nodes, depth <= 32",
      "## Example",
      MESSAGE_UI_GUIDE_EXAMPLE,
      "**Writing the text**",
      "**Size**",
      "**On Raft**",
      "**Chart**",
    ]) {
      expect(guide, part).toContain(part);
    }
    expect(guide.startsWith("# Views in a message\n\n**When to send a view**")).toBe(true);
    expect(guide.indexOf("**When to send a view**")).toBeLessThan(guide.indexOf("## When to Use UI vs Plain Text (Host Policy)"));
    expect(guide.length).toBeLessThan(12_000);
    expect(guide).not.toMatch(/\n{3,}/u);
  });

  it("is built once", () => {
    expect(messageUiGuideText()).toBe(messageUiGuideText());
  });
});
