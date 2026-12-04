import { StrictMode, useEffect } from "react";
import ReactDOM from "react-dom/client";
import { ThemeProvider, TooltipProvider, useToastManager } from "@botiverse/raft-ui";
import { MemoryRouter } from "react-router-dom";
import fixtureData from "../../../visual-testing/shared/fixtureData.json";
import api from "../../src/api/client";
import LocalizedToastProvider from "../../src/components/LocalizedToastProvider";
import { setToastManager } from "../../src/components/toastBridge";
import { Sidebar } from "../../src/features/sidebar/Sidebar";
import { AppThemeContext } from "../../src/hooks/useAppTheme";
import type { AppThemeContextValue } from "../../src/hooks/useAppTheme";
import { IntlProviderWrapper } from "../../src/i18n/IntlProviderWrapper";
import { LocaleProvider } from "../../src/i18n/LocaleProvider";
import { preloadInitialLocaleMessages } from "../../src/i18n/preloadLocaleMessages";
import { useAgentStore } from "../../src/store/agentStore";
import type { Agent } from "../../src/store/agentStore";
import { useAuthStore } from "../../src/store/authStore";
import { useChannelStore } from "../../src/store/channelStore";
import type { Channel } from "../../src/store/channelStore";
import { useMessageStore } from "../../src/store/messageStore";
import { useServerStore } from "../../src/store/serverStore";
import "../../src/index.css";

// The sidebar's multi-select mode (task #376) on the REAL Sidebar, for local
// screenshots: its stores are primed with a fixture server (Pinned, two custom
// sections, Channels, Direct messages) and every request answers empty, so the
// rows, menus, bar, toast and dialogs are the app's own and the states below
// are reached by the page pressing the real controls (no fake state).
//   ?state=rest|rowmenu|sectionmenu|selecting|move|more|toast|leave
//   &mode=light|dark   &phone=0|1   &lang=en|zh-CN|...
// phone=1: the phone's inline sidebar, full width (Sidebar `mobileInline`);
// else the desktop's 260px column. `<html data-case-ready="<state>">` is set
// once the state is on screen (`data-case-error` if a control was not found).
// Open the address fresh for each state.
const params = new URLSearchParams(window.location.search);
const mode = params.get("mode") === "dark" ? "dark" : "light";
const phone = params.get("phone") === "1";
const state = params.get("state") ?? "rest";

const createdAt = fixtureData.times.entityCreatedAtIso;
const serverId = fixtureData.server.id;
const slug = fixtureData.server.slug;
const owner = fixtureData.humans.owner;
const channel = (id: string, name: string, extra: Partial<Channel> = {}): Channel => ({
  id, serverId, name, description: null, type: "channel", createdAt, joined: true, activityMuteSupported: true, ...extra,
});
const channels: Channel[] = [
  channel("ch-triage", "triage", { activityMuted: true }),
  channel("ch-gtm", "gtm-launch"),
  channel("ch-pricing", "pricing", { type: "private" }),
  channel("ch-all", "all"),
  channel("ch-appsux", "wg-apps-ux"),
  channel("ch-desktop", "proj-desktop"),
  channel("ch-mobile", "proj-mobile"),
  channel("ch-tui", "proj-raft-tui"),
  channel("ch-video", "video-prod"),
  channel("ch-stamp", "proj-stamp"),
  channel("ch-copy", "wg-copywriting", { activityMuted: true }),
];
const human = (id: string, userId: string, name: string): Channel => ({
  id, serverId, name: id, description: null, type: "dm", createdAt, joined: true,
  peerType: "user", peerId: userId, peerName: name, peerDisplayName: name, peerAvatarUrl: null,
} as Channel);
const cindy = fixtureData.agents.cindy;
const agent = {
  id: cindy.id, serverId, name: cindy.name, displayName: cindy.displayName, avatarUrl: cindy.avatar,
  description: cindy.description, status: "active", serverRole: "member", model: cindy.model, runtime: cindy.runtime,
  reasoningEffort: "medium", executionMode: "byoc", envVars: {}, machineId: null, sessionId: cindy.sessionId,
  runtimeProfile: null, creatorType: "user", creatorId: owner.id, creator: null, createdAgents: [],
  deletedAt: null, createdAt,
} as unknown as Agent;
const dms: Channel[] = [
  human("dm-xxchan", "user-xxchan", "xxchan"),
  human("dm-huxijin", "user-huxijin", "huxijin"),
  { id: "dm-cindy", serverId, name: "dm-cindy", description: null, type: "dm", createdAt, joined: true, peerType: "agent", peerId: cindy.id, peerName: cindy.name, peerDisplayName: cindy.displayName } as Channel,
];

// No backend: every request answers empty, so a sidebar-order write keeps what the client wrote.
const empty = async () => ({ data: {} });
Object.assign(api, { get: empty, post: empty, put: empty, patch: empty, delete: empty });

const server = {
  id: serverId, name: fixtureData.server.name, avatarUrl: null, slug, ownerId: owner.id, onboardingAgentId: null,
  hideHumansFromMembers: false, plan: "free" as const, planDowngradedAt: null, role: "owner" as const, createdAt,
};
useAuthStore.setState({ user: { id: owner.id, name: owner.name, displayName: owner.displayName } as never, accessToken: "visual", refreshToken: "visual", initialized: true, loading: false });
useServerStore.setState({
  current: server,
  servers: [server],
  members: [],
  serverUnreadCounts: {},
  sidebarOrder: {
    ...useServerStore.getState().sidebarOrder,
    channelOrder: channels.map((each) => each.id),
    dmOrder: dms.map((each) => each.id),
    pinned: [{ kind: "channel", id: "ch-triage" }],
    customSections: [
      { id: "sec-gtm", name: "GTM", emoji: "💰", sortMode: "manual" },
      { id: "sec-infra", name: "automation/infra", emoji: "👾", sortMode: "manual" },
    ],
    sectionOrder: ["system:pinned", "sec-gtm", "sec-infra", "system:joint", "system:channels", "system:dms"],
    sectionPlacements: [
      { kind: "channel", id: "ch-gtm", sectionId: "sec-gtm", position: 0 },
      { kind: "channel", id: "ch-pricing", sectionId: "sec-gtm", position: 1 },
    ],
  },
  loading: false,
} as never);
useChannelStore.setState({ channels, dmChannels: dms, loungeChannels: [], channelActivity: {}, loading: false, dmsLoading: false } as never);
useAgentStore.setState({ agents: [agent], loading: false } as never);
useMessageStore.setState({
  currentChannelId: "ch-triage",
  unreadCounts: { "ch-gtm": 3, "ch-appsux": 1, "ch-desktop": 4, "ch-tui": 2, "dm-xxchan": 1 },
  mentionFlags: { "ch-desktop": true },
  newFlags: {},
  drafts: {},
} as never);

const SELECTED = ["ch-desktop", "ch-mobile", "ch-video"];

const frame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
async function settle() {
  await frame();
  await frame();
}
/** Waits (up to ~5s of frames) for a control to be on screen. */
async function find(selector: string): Promise<HTMLElement> {
  for (let tries = 0; tries < 300; tries += 1) {
    const found = document.querySelector<HTMLElement>(selector);
    if (found) return found;
    await frame();
  }
  throw new Error(`sidebar-multiselect case: nothing matches ${selector}`);
}
const rowOf = (channelId: string) => find(`[data-sidebar-drag-item] [data-sidebar-channel-id="${channelId}"]`);
async function press(target: HTMLElement, init: MouseEventInit = {}) {
  target.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, view: window, ...init }));
  await settle();
}
async function openMenuAt(target: HTMLElement) {
  const box = target.getBoundingClientRect();
  target.dispatchEvent(new MouseEvent("contextmenu", {
    bubbles: true, cancelable: true, view: window, clientX: box.left + Math.min(90, box.width / 2), clientY: box.top + box.height / 2,
  }));
  await settle();
}
/** Shift-click the first row (starts selecting), then tick the others. */
async function select() {
  await press(await rowOf(SELECTED[0]), { shiftKey: true });
  for (const channelId of SELECTED.slice(1)) await press(await rowOf(channelId));
  await find('[data-testid="sidebar-selection-bar"]');
}

async function reach() {
  await rowOf("ch-copy");
  await document.fonts.ready;
  await settle();
  if (state === "rowmenu") {
    await openMenuAt(await rowOf("ch-video"));
    await press(await find('[data-testid="sidebar-ctx-move-to-section"]'));
    await find('[data-testid="sidebar-move-select-several"]');
  } else if (state === "sectionmenu") {
    await openMenuAt(await find('[data-testid="sidebar-custom-section-sec-gtm"] [data-slot="sidebar-section-header"]'));
    await find('[data-testid="sidebar-section-select-conversations"]');
  } else if (state !== "rest") {
    await select();
    if (state === "move" || state === "toast") {
      await press(await find('[data-testid="sidebar-selection-move"]'));
      const target = await find('[data-testid="sidebar-selection-move-to-sec-gtm"]');
      if (state === "toast") {
        await press(target);
        await find('[data-sidebar-dnd-container] [data-sidebar-channel-id="ch-video"]');
      }
    } else if (state === "more" || state === "leave") {
      // On a phone every action is in the bar; in the desktop column they are in More.
      const more = document.querySelector<HTMLElement>('[data-testid="sidebar-selection-more"][data-fit-shown]');
      if (more) await press(more);
      if (state === "leave") {
        await press(await find(more ? '[data-testid="sidebar-selection-more-leave"]' : '[data-testid="sidebar-selection-leave"]'));
        await find('[data-testid="sidebar-selection-leave-confirm"]');
      }
    }
  }
  await settle();
}

const theme: AppThemeContextValue = { preferences: { mode }, mode, resolvedMode: mode, setMode: () => {} };
// The current conversation: #triage, so its row is the yellow one.
const ROUTE = [`/s/${slug}/channel/ch-triage`];

/** A shown toast stays for the screenshot (the app's own closes after 8 seconds). */
function KeepToasts() {
  const manager = useToastManager();
  useEffect(() => {
    // After LocalizedToastProvider's own bridge registered the manager.
    const timer = window.setTimeout(() => {
      setToastManager({ add: (toast) => manager.add({ ...toast, timeout: 600_000 } as never), close: (id) => manager.close(id) });
    }, 0);
    return () => window.clearTimeout(timer);
  }, [manager]);
  return null;
}

const render = () => {
  ReactDOM.createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <ThemeProvider mode={mode}>
        <AppThemeContext.Provider value={theme}>
          <TooltipProvider>
            <MemoryRouter initialEntries={ROUTE}>
              <LocaleProvider>
                <IntlProviderWrapper>
                  <LocalizedToastProvider>
                    <KeepToasts />
                    <div className="flex h-screen bg-layer-canvas">
                      <div className={phone ? "h-full w-full" : "h-full w-[260px] shrink-0"} data-testid="case-sidebar-column">
                        <Sidebar mobileInline={phone} />
                      </div>
                    </div>
                  </LocalizedToastProvider>
                </IntlProviderWrapper>
              </LocaleProvider>
            </MemoryRouter>
          </TooltipProvider>
        </AppThemeContext.Provider>
      </ThemeProvider>
    </StrictMode>,
  );
  void reach().then(
    () => { document.documentElement.dataset.caseReady = state; },
    (error: unknown) => {
      console.error(error);
      document.documentElement.dataset.caseError = error instanceof Error ? error.message : String(error);
    },
  );
};
const ready = preloadInitialLocaleMessages();
if (ready) void ready.then(render);
else render();
