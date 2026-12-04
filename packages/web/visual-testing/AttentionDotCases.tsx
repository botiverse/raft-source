import type { ReactNode } from "react";
import { SidebarRoot, SidebarSectionAttention, SidebarSectionCount, SidebarSectionTitle } from "@botiverse/raft-ui";
import { ArrowDownToLine } from "lucide-react";
import { TopBarUpdateButton } from "../src/components/topbar/TopBarUpdateButton";
import { WorkspaceStripButton } from "../src/components/topbar/WorkspaceStripButton";
import { SidebarSectionChevronIcon } from "../src/features/sidebar/sections/SidebarSectionChevronIcon";
import { SidebarSectionHeader } from "../src/features/sidebar/sections/SidebarSectionHeader";
import { SidebarSectionToggle } from "../src/features/sidebar/sections/SidebarSectionToggle";
import type { Server } from "../src/store/serverStore";

// The pink attention pixel where slock draws it (#proj-workspace:#454, the
// in-house AttentionDot moved to raft-ui Status variant="accent"), shot
// before and after: the top bar's workspace strip (its own unread, and another workspace's on
// the current one), the top bar's Update button, and a folded sidebar section
// with unread (as SidebarChatSections draws its head). React only, no parity gate.

export const ATTENTION_DOT_CASE_IDS = [
  "components.ui.attention-dot.surfaces",
  "components.ui.attention-dot.surfaces.dark",
] as const;

type AttentionDotCaseId = (typeof ATTENTION_DOT_CASE_IDS)[number];

const server = (id: string, name: string): Server => ({
  id,
  name,
  slug: name.toLowerCase(),
  avatarUrl: null,
  ownerId: "user-1",
  onboardingAgentId: null,
  hideHumansFromMembers: false,
  plan: "free",
  planDowngradedAt: null,
  role: "member",
  createdAt: "2026-01-01T00:00:00.000Z",
});

function noop() {}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-center gap-4">
      <span className="w-28 shrink-0 text-footnote">{label}</span>
      <div className="flex items-center gap-4">{children}</div>
    </div>
  );
}

function FoldedSection() {
  return (
    <SidebarSectionHeader sectionKey="channels" open={false} onToggleSection={noop}>
      <SidebarSectionToggle sectionKey="channels" onToggleSection={noop} aria-expanded={false}>
        <SidebarSectionChevronIcon open={false} />
        <SidebarSectionTitle>Channels</SidebarSectionTitle>
        <SidebarSectionCount>7</SidebarSectionCount>
        <SidebarSectionAttention data-testid="sidebar-section-unread-dot-channels" />
      </SidebarSectionToggle>
    </SidebarSectionHeader>
  );
}

export function AttentionDotCase({ caseId }: { caseId: AttentionDotCaseId }) {
  return (
    <main className="min-h-dvh bg-layer-canvas p-6 font-display text-foreground">
      <div data-visual-case={caseId} className="flex w-fit flex-col gap-6 p-2">
        <Row label="Workspaces">
          <WorkspaceStripButton server={server("s-1", "Design")} isCurrent={false} hasUnread shortcut={null} hideTooltip onPick={noop} />
          <WorkspaceStripButton server={server("s-2", "Visual")} isCurrent otherUnread shortcut={null} hideTooltip onPick={noop} />
        </Row>
        <Row label="Update">
          <TopBarUpdateButton label="Update" tooltip="Update" onClick={noop} testId="visual-update" dotTestId="visual-update-dot">Update</TopBarUpdateButton>
          <TopBarUpdateButton iconOnly label="Update" tooltip="Update" onClick={noop} testId="visual-update-icon" dotTestId="visual-update-icon-dot">
            <ArrowDownToLine size={16} />
          </TopBarUpdateButton>
        </Row>
        <Row label="Folded section">
          <SidebarRoot className="w-60 bg-layer-sidebar">
            <FoldedSection />
          </SidebarRoot>
        </Row>
      </div>
    </main>
  );
}
