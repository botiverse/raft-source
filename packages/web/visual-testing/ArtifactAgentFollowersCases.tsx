import { useEffect, useState } from "react";
import { PanelActions, PanelHeader, PanelHeaderContent, PanelHeading, PanelStatus, PanelTitle, ToastProvider } from "@botiverse/raft-ui";
import { asArtifactId } from "@botiverse/raft-shared";
import type { ArtifactAgentFollower, ArtifactViewerData } from "@botiverse/raft-shared";

import { ArtifactSurfaceActions, ArtifactSurfaceProvider } from "../src/apps/artifacts/ArtifactSurface";
import { setArtifactShareHost } from "../src/apps/artifacts/artifactShareHost";
import { setArtifactSourceForTests } from "../src/apps/artifacts/artifactSource";
import { fakeArtifactSource } from "../src/apps/artifacts/fakeArtifactSource";
import { coreArtifactShareHost } from "../src/components/message/artifactShareHost";
import { useServerStore } from "../src/store/serverStore";
import { ChineseIntl } from "./ChineseIntl";

export const ARTIFACT_AGENT_FOLLOWERS_CASE_IDS = [
  "components.artifacts.agent-followers.desktop",
  "components.artifacts.agent-followers.narrow",
  "components.artifacts.agent-followers.phone",
  "components.artifacts.agent-followers.zh-cn",
] as const;

type CaseId = (typeof ARTIFACT_AGENT_FOLLOWERS_CASE_IDS)[number];

const FOLLOWERS: ArtifactAgentFollower[] = [
  {
    id: "agent-remy",
    name: "remy",
    displayName: "Remy",
    avatarUrl: null,
    status: "active",
    serverId: "server-acme",
    serverName: "Acme",
    serverSlug: "acme",
    isCurrentServer: true,
    canRemove: true,
  },
  {
    id: "agent-scout",
    name: "scout",
    displayName: "Scout",
    avatarUrl: null,
    status: "active",
    serverId: "server-partner",
    serverName: "Partner Co",
    serverSlug: "partner",
    isCurrentServer: false,
    canRemove: false,
  },
];

function noop() {}

function FollowersHeaderFixture({
  width,
  phone,
  followersInMenu,
  shareWithLabel,
}: {
  width: number;
  phone: boolean;
  followersInMenu: boolean;
  shareWithLabel: boolean;
}) {
  const [data, setData] = useState<ArtifactViewerData | null>(null);

  useEffect(() => {
    let live = true;
    let currentFollowers = [...FOLLOWERS];
    useServerStore.setState({
      current: { id: "server-acme", slug: "acme", name: "Acme", avatarUrl: null, role: "member" } as never,
    });
    setArtifactShareHost(coreArtifactShareHost);
    setArtifactSourceForTests({
      ...fakeArtifactSource,
      getAgentFollowers: async () => ({ agents: currentFollowers, canManage: false }),
      removeAgentFollower: async (_id, agentId) => {
        currentFollowers = currentFollowers.filter((a) => a.id !== agentId);
        return { removed: true, undoToken: "2026-12-10T08:00:00.000Z" };
      },
      restoreAgentFollower: async (_id, agentId) => {
        const match = FOLLOWERS.find((a) => a.id === agentId);
        if (match && !currentFollowers.some((a) => a.id === agentId)) {
          currentFollowers = [match, ...currentFollowers];
        }
        return { restored: true };
      },
    });
    void fakeArtifactSource.viewer({ id: asArtifactId("pt_fake-bundle-report"), version: null }).then((result) => {
      if (live && result.status === "ok") {
        setData({ ...result.data, following: true });
      }
    });
    return () => {
      live = false;
      setArtifactShareHost(null);
      setArtifactSourceForTests(null);
    };
  }, []);

  if (!data) return null;

  return (
    <ToastProvider>
      <div className="min-h-screen bg-layer-canvas p-6 font-display text-foreground">
        <div
          className="overflow-hidden rounded-panel border border-line-seam bg-layer-surface shadow-sm"
          style={{ width, height: phone ? 560 : 360 }}
        >
          <ArtifactSurfaceProvider
            data={data}
            shownKey={`${data.card.id}@${data.card.version}`}
            onDeleted={noop}
            kind="viewer"
            phone={phone}
            fit={phone ? "sheet" : "measure"}
            onPickVersion={noop}
            onShowLatest={noop}
          >
            <PanelHeader className="border-b border-line-seam">
              <PanelHeaderContent>
                <PanelHeading>
                  <PanelTitle>{data.card.title}</PanelTitle>
                  <PanelStatus>v{data.card.version}</PanelStatus>
                </PanelHeading>
              </PanelHeaderContent>
              <PanelActions>
                <ArtifactSurfaceActions
                  compact={phone}
                  commentsInMenu={phone}
                  shareWithLabel={shareWithLabel}
                  copyLinkHere={false}
                  followersInMenu={followersInMenu}
                />
              </PanelActions>
            </PanelHeader>
            <div className="p-6 text-body">
              Q4 rollout milestones &amp; verification checklist
            </div>
          </ArtifactSurfaceProvider>
        </div>
      </div>
    </ToastProvider>
  );
}

export function ArtifactAgentFollowersCase({ caseId }: { caseId: CaseId }) {
  const isNarrow = caseId === "components.artifacts.agent-followers.narrow";
  const isPhone = caseId === "components.artifacts.agent-followers.phone";
  const isZh = caseId === "components.artifacts.agent-followers.zh-cn";
  const body = (
    <FollowersHeaderFixture
      width={isPhone ? 360 : isNarrow ? 480 : 740}
      phone={isPhone}
      followersInMenu={isNarrow || isPhone}
      shareWithLabel={!isNarrow && !isPhone}
    />
  );
  return (
    <main data-visual-case={caseId}>
      {isZh ? <ChineseIntl>{body}</ChineseIntl> : body}
    </main>
  );
}
