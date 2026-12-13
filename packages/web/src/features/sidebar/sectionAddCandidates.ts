import type { SidebarSectionCandidate } from "../../components/layout/SidebarSectionAddConversationsDialog";
import { sidebarItemSectionKey } from "../../store/sidebarSections";
import type { SidebarCustomSection, SidebarSectionPlacement } from "../../store/sidebarSections";
import { hasSidebarPinnedRef } from "../../utils/sidebarPinnedRefs";
import type { SidebarPinnedRef } from "../../utils/sidebarPinnedRefs";

/**
 * A custom section's own Add conversations… (task #589): every conversation
 * that is shown elsewhere, each saying which section it is in now (`where`),
 * since adding it moves it out of there. What is in the section already is
 * not listed. `placeOf` is the section a candidate is shown in: its key as in
 * sectionOrder (`system:pinned`, a custom section's id, or its home section)
 * and that section's name.
 */
export function sectionAddCandidatesFor(
  candidates: readonly SidebarSectionCandidate[],
  sectionId: string,
  placeOf: (candidate: SidebarSectionCandidate) => { key: string; label: string } | null,
): SidebarSectionCandidate[] {
  const out: SidebarSectionCandidate[] = [];
  for (const candidate of candidates) {
    const place = placeOf(candidate);
    if (place?.key === sectionId) continue;
    out.push(place ? { ...candidate, where: place.label } : candidate);
  }
  return out;
}

/**
 * The section a conversation is shown in, as a sectionOrder key, as the
 * sidebar decides it: Pinned by its own pin (a DM's is its peer's, never a
 * legacy pin of the DM's channel id), else the custom section it is placed in
 * (a placement in a deleted section is home), else its home section. An
 * agent DM may be placed as the agent (an agent with no DM yet when it was
 * placed); that placement counts as the DM's.
 */
export function sidebarConversationSectionKey({ channelId, homeKey, pinnedRef, agentPeerId, pinnedRefs, sectionPlacements, customSections }: {
  channelId: string;
  homeKey: string;
  pinnedRef: SidebarPinnedRef | null;
  agentPeerId: string | null;
  pinnedRefs: readonly SidebarPinnedRef[];
  sectionPlacements: readonly SidebarSectionPlacement[];
  customSections: SidebarCustomSection[];
}): string {
  const placement = sectionPlacements.find((p) => p.kind === "channel" && p.id === channelId)
    ?? (agentPeerId ? sectionPlacements.find((p) => p.kind === "agent" && p.id === agentPeerId) : undefined);
  return sidebarItemSectionKey({
    pinned: !!pinnedRef && hasSidebarPinnedRef([...pinnedRefs], pinnedRef),
    placementSectionId: placement?.sectionId ?? null,
    customSections,
    homeKey,
  });
}
