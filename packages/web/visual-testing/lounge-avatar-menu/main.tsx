import { StrictMode } from "react";
import ReactDOM from "react-dom/client";
import { useLocation } from "react-router-dom";
import api from "../../src/api/client";
import { ChatPanel } from "../../src/features/channel/ChatPanel";
import type { AgentConversationSide } from "../../src/features/channel/AgentConversationHeading";
import { preloadInitialLocaleMessages } from "../../src/i18n/preloadLocaleMessages";
import { useAgentStore } from "../../src/store/agentStore";
import type { Agent } from "../../src/store/agentStore";
import { useAuthStore } from "../../src/store/authStore";
import { useChannelStore } from "../../src/store/channelStore";
import type { Channel } from "../../src/store/channelStore";
import { useMessageStore } from "../../src/store/messageStore";
import { AGENT_LOUNGE_FLAG_KEY, setServerFeatureFlagForTests } from "../../src/store/serverFeatureFlags";
import { useServerStore } from "../../src/store/serverStore";
import { useTaskStore } from "../../src/store/taskStore";
import { VisualTestingRoot } from "../VisualTestingRoot";
import "../../src/index.css";

// The head of an agent's Lounge and of your private DM with it, where the avatar is the menu of the agent's two
// conversations (AgentConversationMenu, #proj-chat:#39 "B1"): the real ChatPanel on fake data, no server, for local
// screenshots.
//   ?side=lounge|private&unread=0|1&open=0|1&mode=light|dark&phone=0|1&lang=zh-CN|en
// side: the conversation shown first. unread=1: the other conversation has unread (2 in the DM seen from the Lounge,
// 3 in the Lounge seen from the DM). open=1: the page presses the real button, so the menu is open. phone=1: the
// shot is taken in a phone's viewport (under 768px wide; the head's phone layout follows the window, not this page).
// lang: the app's own `lang` parameter. <html data-case-ready> is set once that state is on screen.
// Choosing the other side in the menu goes there for real: the page shows the conversation its route names.
const params = new URLSearchParams(window.location.search);
const mode = params.get("mode") === "dark" ? "dark" : "light";
const phone = params.get("phone") === "1";
const SIDE: AgentConversationSide = params.get("side") === "private" ? "private" : "lounge";
const UNREAD = params.get("unread") === "1";
const OPEN = params.get("open") === "1";

// No backend: every read answers empty, every write is refused.
api.get = (async (url: string) => {
  if (url.endsWith("/members")) return { data: { humans: [], agents: [] } };
  if (url.endsWith("/notification-settings")) return { data: { activityMuted: false } };
  return { data: {} };
}) as typeof api.get;
api.post = (async () => { throw new Error("visual fixture"); }) as typeof api.post;
api.patch = (async () => { throw new Error("visual fixture"); }) as typeof api.patch;

const createdAt = "2026-11-01T00:00:00.000Z";
const SERVER_ID = "server-visual";
const TENNY = "agent-tenny";
const DM_ID = "dm-tenny";
const LOUNGE_ID = "lounge-tenny";

const tenny = {
  id: TENNY, serverId: SERVER_ID, name: "tenny", displayName: "Tenny", avatarUrl: "pixel:chest", description: "",
  status: "active", serverRole: "member", activity: "online", deletedAt: null, createdAt,
} as unknown as Agent;
const dm = {
  id: DM_ID, serverId: SERVER_ID, name: "tenny", description: null, type: "dm", createdAt, joined: true,
  activityMuteSupported: false, peerType: "agent", peerId: TENNY, peerName: "tenny",
  lounge: { channelId: LOUNGE_ID, joined: true, unreadCount: 0, mentionCount: 0 },
} as unknown as Channel;
const lounge = {
  id: LOUNGE_ID, serverId: SERVER_ID, name: "tenny-lounge", description: null, type: "channel", createdAt, joined: true,
  activityMuteSupported: false, loungeAgentId: TENNY,
} as unknown as Channel;

useAuthStore.setState({ user: { id: "user-visual", name: "cindyz", displayName: "cindyz" }, accessToken: "token", refreshToken: "refresh", initialized: true, loading: false } as never);
useServerStore.setState({
  current: { id: SERVER_ID, name: "Visual Server", slug: "visual", ownerId: "user-visual", role: "member", plan: "free", hideHumansFromMembers: false, createdAt },
  members: [],
  billing: null,
  loadBilling: async () => {},
} as never);
setServerFeatureFlagForTests(SERVER_ID, AGENT_LOUNGE_FLAG_KEY, true);
useAgentStore.setState({ agents: [tenny], loading: false } as never);
useChannelStore.setState({
  channels: [],
  dmChannels: [dm],
  loungeChannels: [lounge],
  channelActivity: { [DM_ID]: null, [LOUNGE_ID]: null },
  openLounge: async () => ({ channel: lounge, joined: true, canPost: true }),
} as never);
// Only the conversation that is not open first has unread: going to it leaves nothing unread behind.
useMessageStore.setState({ unreadCounts: UNREAD ? (SIDE === "lounge" ? { [DM_ID]: 2 } : { [LOUNGE_ID]: 3 }) : {} } as never);
useTaskStore.setState({ tasks: [], loadTasks: async () => {} } as never);

/** The conversation the route names (after a side is chosen in the menu), else the one `side` asks for. */
function Conversation() {
  const { pathname } = useLocation();
  const side: AgentConversationSide = pathname.includes("/dm/") ? "private" : pathname.includes("/channel/") ? "lounge" : SIDE;
  const channel = side === "private" ? dm : lounge;
  return <ChatPanel key={channel.id} channel={channel} readOnly ownsUrl={false} />;
}

const render = () => ReactDOM.createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <VisualTestingRoot mode={mode}>
      <div className="flex h-screen flex-col bg-layer-canvas" data-case-side={SIDE} data-case-phone={phone ? "" : undefined}>
        <Conversation />
      </div>
    </VisualTestingRoot>
  </StrictMode>,
);

let pressed = false;
/** Marks the page ready once the head is on screen and, for open=1, its menu is open (the real button, pressed once). */
function settle() {
  const trigger = document.querySelector<HTMLButtonElement>('[data-testid="agent-conversation-menu-trigger"]');
  const menuOpen = document.querySelector('[data-testid="agent-conversation-menu"]') !== null;
  if (trigger && OPEN && !pressed) {
    pressed = true;
    trigger.click();
  }
  if (!trigger || (OPEN && !menuOpen)) {
    requestAnimationFrame(settle);
    return;
  }
  void document.fonts.ready.then(() => document.documentElement.setAttribute("data-case-ready", ""));
}

const start = () => {
  render();
  requestAnimationFrame(settle);
};
const ready = preloadInitialLocaleMessages();
if (ready) void ready.then(start);
else start();
