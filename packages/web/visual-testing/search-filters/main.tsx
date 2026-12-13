import { StrictMode } from "react";
import ReactDOM from "react-dom/client";
import api from "../../src/api/client";
import { MessageSearchPage } from "../../src/features/search/MessageSearchPage";
import type { MessageSearchResult } from "../../src/features/search/searchResultTypes";
import { preloadInitialLocaleMessages } from "../../src/i18n/preloadLocaleMessages";
import { useAgentStore } from "../../src/store/agentStore";
import { useAuthStore } from "../../src/store/authStore";
import { useChannelStore } from "../../src/store/channelStore";
import { SearchScopeContext } from "../../src/features/search/searchScope";
import { useServerStore } from "../../src/store/serverStore";
import { VisualTestingRoot } from "../VisualTestingRoot";
import "../../src/index.css";

// The search, as the desktop ⌘K panel holds it (720px), with its results and its filters set: the real page on fake
// data, no server, for local screenshots.
//   ?mode=light|dark&lang=en|zh-CN plus the page's own params, which it reads from this URL: q=toolbar&scope=humans&scope=agents
//   &in=ch-design: a conversation's own search (a phone's pushed page, 390px), scoped to that channel.
// <html data-case-ready> is set once the results show.
const params = new URLSearchParams(window.location.search);
const mode = params.get("mode") === "dark" ? "dark" : "light";
const scopeChannelId = params.get("in");
const scope = scopeChannelId ? { kind: "channel" as const, id: scopeChannelId } : null;

const hit = (id: string, senderId: string, senderName: string, senderType: "user" | "agent", channelName: string, content: string, createdAt: string): MessageSearchResult => ({
  id, channelId: `ch-${channelName}`, threadId: null, parentMessageId: null, parentMessageContent: null,
  parentChannelId: `ch-${channelName}`, parentChannelName: channelName, parentChannelType: "channel", parentChannelArchivedAt: null,
  senderId, senderType, senderName, senderAvatarUrl: null, channelName, channelType: "channel", channelArchivedAt: null,
  content, snippet: content, createdAt,
} as MessageSearchResult);
const RESULTS = [
  hit("m1", "atlas", "atlas", "agent", "design", "The toolbar's filters are TagFilters now: a tag per value.", "2026-12-01T10:00:00.000Z"),
  hit("m2", "kirby", "kirby", "user", "design", "Can the toolbar fold the tags before the names?", "2026-11-30T16:20:00.000Z"),
  hit("m3", "scout", "scout", "agent", "ops", "Checked the toolbar at 375px: the filters scroll on their own line.", "2026-11-29T09:45:00.000Z"),
];
api.get = (async (url: string, config?: { params?: { app?: string } }) => {
  if (url === "/messages/search") return { data: { results: RESULTS, hasMore: false } };
  // The other groups (channels, people, apps): none match.
  if (url === "/search") return { data: { groups: [{ app: config?.params?.app, items: [], total: 0, nextCursor: null }] } };
  return { data: {} };
}) as unknown as typeof api.get;

useAuthStore.setState({ user: { id: "me", name: "artea", displayName: "Artea" } } as never);
useServerStore.setState({
  current: { id: "srv-1", slug: "acme", name: "Acme", role: "owner", plan: "pro" },
  members: [
    { userId: "me", name: "artea", displayName: "Artea", avatarUrl: null },
    { userId: "kirby", name: "kirby", displayName: "Kirby", avatarUrl: null },
  ],
} as never);
useAgentStore.setState({ agents: [
  { id: "atlas", name: "atlas", displayName: "Atlas", avatarUrl: null },
  { id: "scout", name: "scout", displayName: "Scout", avatarUrl: null },
] } as never);
useChannelStore.setState({
  channels: [
    { id: "ch-design", name: "design", type: "channel", joined: true },
    { id: "ch-ops", name: "ops", type: "channel", joined: true },
  ],
  dmChannels: [],
} as never);

const render = () => ReactDOM.createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <VisualTestingRoot mode={mode}>
      <div className="min-h-screen bg-layer-sidebar p-6">
        {scope ? (
          <div data-shot="search" className="flex h-[640px] w-[390px] flex-col overflow-hidden rounded-xl border border-line-seam bg-layer-canvas">
            <SearchScopeContext value={scope}>
              <MessageSearchPage />
            </SearchScopeContext>
          </div>
        ) : (
          <div data-shot="search" className="flex h-[640px] w-[720px] flex-col overflow-hidden rounded-xl border border-line-seam bg-layer-canvas">
            <MessageSearchPage overlayChrome />
          </div>
        )}
      </div>
    </VisualTestingRoot>
  </StrictMode>,
);

function settle() {
  if (!document.querySelector("[data-slot=search-shell-filters]") || !document.body.textContent?.includes("TagFilters now")) return void requestAnimationFrame(settle);
  void document.fonts.ready.then(() => setTimeout(() => document.documentElement.setAttribute("data-case-ready", ""), 500));
}
const start = () => {
  render();
  requestAnimationFrame(settle);
};
const ready = preloadInitialLocaleMessages();
if (ready) void ready.then(start);
else start();
