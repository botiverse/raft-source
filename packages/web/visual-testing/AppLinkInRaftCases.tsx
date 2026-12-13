import { useMemo } from "react";
import type { DesktopWebPreviewTabList, DesktopWebPreviewTabsBridge } from "@botiverse/raft-shared";
import api from "../src/api/client";
import { AppLinkBlockCard } from "../src/components/message/AppLinkBlockCard";
import { AppLinkChip } from "../src/components/message/AppLinkChip";
import type { AppLinkResult } from "../src/components/message/useAppLinkPreviews";
import type { AppLinkBlockResult } from "../src/components/message/useMessageLinkCards";
import { ConnectedAppUrlLink } from "../src/features/apps/connected-apps/ConnectedAppUrlLink";
import { useInstalledAppsStore } from "../src/features/webPreview/installedApps";
import { WebLinkRouter } from "../src/features/webPreview/WebLinkRouter";
import { webLinkProps } from "../src/features/webPreview/webLinkRouting";
import { applyRailPlacesResponse, resetRailPlacesForTests } from "../src/store/railPlacesStore";
import { setServerFeatureFlagForTests, WORKSPACE_TABS_FLAG_KEY } from "../src/store/serverFeatureFlags";
import { useServerStore } from "../src/store/serverStore";
import fixtureData from "../../visual-testing/shared/fixtureData.json";

// A link to an App installed on this Server, where no conversation is on screen to open it beside (a thread opened
// in Activity, the Apps page): in Raft Desktop it still opens in Raft (the App's page in the main area, or beside
// the conversation opened last), so the App's own links have no ↗ and no "(opens in a new tab)", from the first
// frame, not pointed at or focused. The real AppLinkChip, AppLinkBlockCard (its title and navigate buttons) and
// ConnectedAppUrlLink, with the layout's link router (WebLinkRouter), under no conversation host. `.desktop`: a shell
// that keeps rail-owned browsers (`list.railTabs`), the person's places on and Deck one of their Apps (not on their
// rail). `.web`: the same on the web, where the card's own buttons and the homepage link keep ↗. A chip and a plain
// link in a message never draw ↗ (they are content links), on either.

export const APP_LINK_IN_RAFT_CASE_IDS = [
  "components.message.app-link.no-conversation.desktop",
  "components.message.app-link.no-conversation.web",
] as const;

type AppLinkInRaftCaseId = (typeof APP_LINK_IN_RAFT_CASE_IDS)[number];

export function isAppLinkInRaftCase(caseId: string): caseId is AppLinkInRaftCaseId {
  return (APP_LINK_IN_RAFT_CASE_IDS as readonly string[]).includes(caseId);
}

const SERVER = fixtureData.server;
const ORIGIN = "https://deck.example.com";
const DECK = { clientId: "d0000000-0000-4000-8000-000000000001", name: "Deck", iconUrl: null, homepageUrl: `${ORIGIN}/` };
const BOARD = `${ORIGIN}/boards/7`;

const view = (key: string) => ({ key, messageId: "msg-app-link", reread: async () => ({ kind: "unshown" as const }), beginExecute: () => {} });

const CHIP: AppLinkResult = {
  kind: "card",
  url: BOARD,
  app: { name: "Deck", icon: null },
  title: "Q4 launch board",
  cardV2: { root: "open", elements: { open: { type: "Button", props: { label: "Open board", variant: "default", action: { kind: "navigate", url: BOARD } } } } },
  view: view(`chip:${BOARD}`),
} as AppLinkResult;

const button = (label: string, url: string) => ({ type: "Button" as const, props: { label, variant: "ghost" as const, action: { kind: "navigate" as const, url } } });

const BLOCK: AppLinkBlockResult = {
  kind: "card",
  url: BOARD,
  app: { name: "Deck", icon: null },
  title: "Q4 launch board",
  cardV2: {
    root: "actions",
    elements: {
      actions: { type: "Stack", props: { direction: "row", wrap: false }, children: ["timeline", "settings", "docs"] },
      timeline: button("Timeline", `${ORIGIN}/boards/7/timeline`),
      settings: button("Board settings", `${ORIGIN}/boards/7/settings`),
      docs: button("Docs", "https://docs.example.net/deck"),
    },
  },
  view: view(`block:${BOARD}`),
} as AppLinkBlockResult;

/** Raft Desktop's bridge on a shell that keeps rail-owned browsers; nothing is opened in this case. */
function installDesktopShell() {
  const list: DesktopWebPreviewTabList = { revision: 1, browsers: [] };
  const tabs = {
    open: () => {}, activate: () => {}, close: () => {}, closeAll: () => {}, back: () => {}, forward: () => {}, reload: () => {}, setBounds: () => {},
    setVisible: async () => null,
    onState: () => () => {},
    list: { get: async () => list, dispatch: async () => list, present: () => {}, onChange: () => () => {}, railTabs: true as const },
  } satisfies DesktopWebPreviewTabsBridge;
  (window as unknown as { raftDesktop?: unknown }).raftDesktop = { isDesktop: true, webPreview: { tabs } };
}

function prime(caseId: AppLinkInRaftCaseId) {
  useServerStore.setState({ current: { id: SERVER.id, name: SERVER.name, slug: SERVER.slug, avatarUrl: null, role: "owner" } } as never);
  // The link router reads the installed Apps' origins (in Raft Desktop only).
  api.get = (async (url: string) => (url === "/integrations/app-origins" ? { data: { origins: [ORIGIN] } } : { data: [] })) as typeof api.get;
  useInstalledAppsStore.setState({ serverId: SERVER.id, origins: [ORIGIN], icons: {} });
  resetRailPlacesForTests();
  setServerFeatureFlagForTests(SERVER.id, WORKSPACE_TABS_FLAG_KEY, true);
  applyRailPlacesResponse(SERVER.id, { places: [{ kind: "built_in", key: "tasks" }], placesVersion: 1, placeableApps: [DECK] });
  if (caseId.endsWith(".desktop")) installDesktopShell();
}

export function AppLinkInRaftCase({ caseId }: { caseId: AppLinkInRaftCaseId }) {
  useMemo(() => prime(caseId), [caseId]);
  return (
    <main className="min-h-dvh bg-layer-canvas p-6 font-display text-foreground">
      <WebLinkRouter />
      <div data-visual-case={caseId} className="flex w-[560px] flex-col gap-4 rounded-sticker bg-layer-surface p-5">
        <div className="text-callout font-semibold">Thread in #launch</div>
        <div className="flex flex-col gap-2 text-body">
          <div>
            Board is ready: <AppLinkChip result={CHIP} /> and the settings at{" "}
            <a href={`${ORIGIN}/boards/7/settings`} target="_blank" rel="noopener noreferrer" className="underline" {...webLinkProps}>{`${ORIGIN}/boards/7/settings`}</a>
          </div>
          <AppLinkBlockCard result={BLOCK} />
        </div>
        <div className="flex items-center gap-2 text-callout">
          <span>Apps page, Deck's homepage:</span>
          <ConnectedAppUrlLink url={DECK.homepageUrl} label="deck.example.com" />
        </div>
      </div>
    </main>
  );
}
