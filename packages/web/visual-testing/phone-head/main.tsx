import { StrictMode } from "react";
import ReactDOM from "react-dom/client";
import { CODEX_REALTIME_VOICE_FEATURE_FLAG_KEY } from "@botiverse/raft-shared";
import api from "../../src/api/client";
import { phoneHeadActionStorageKey } from "../../src/components/layout/phoneHeadActionMemory";
import { ChatPanel } from "../../src/features/channel/ChatPanel";
import { preloadInitialLocaleMessages } from "../../src/i18n/preloadLocaleMessages";
import { useAgentStore } from "../../src/store/agentStore";
import type { Agent } from "../../src/store/agentStore";
import { useAuthStore } from "../../src/store/authStore";
import { useChannelStore } from "../../src/store/channelStore";
import type { Channel } from "../../src/store/channelStore";
import { useMachineStore } from "../../src/store/machineStore";
import { AGENT_LOUNGE_FLAG_KEY, MOBILE_PHONE_HEADER_ACTION_FLAG_KEY, setServerFeatureFlagForTests } from "../../src/store/serverFeatureFlags";
import { useServerStore } from "../../src/store/serverStore";
import { useTaskStore } from "../../src/store/taskStore";
import { VisualTestingRoot } from "../VisualTestingRoot";
import "../../src/index.css";

// A conversation's head on a phone, where it is Back, the name, one button and ⋯, with the rest of Search, Tasks,
// Files, the details and an agent DM's Call in the ⋯ (headFit `phoneHeadFold`): the real ChatPanel on fake data, no
// server, for local screenshots.
//   ?kind=channel|unjoined|dm|agent-dm|lounge&flag=<variant>&menu=0|1&call=0|1&desc=0|1&mode=light|dark&lang=zh-CN|en
// kind: a channel (#proj-workspace), the public #design read without joining it (no Tasks in its head), a DM with a
// person (Alice Chen), an agent's DM or its Lounge (Tenny, whose avatar is the menu of its two conversations).
// flag: mobile_phone_header_action_v0 on with that variant (`tasks,details`: Tasks, the details where the head has no
// Tasks); absent, the flag is off and the button is Search; `pending`, the flag not read yet and nothing remembered, so
// the button's place is empty (usePhoneHeadVariant). menu=1: the page presses the real ⋯, so its menu is open; a head
// with no ⋯ (a desktop's, which shows every button) stays as it is. call=1: the agent can be called, so an agent
// DM has Call. desc=1: the channel has a description, the line under its name. lang: the app's own `lang` parameter.
// The phone layout follows the viewport: shoot under 768px wide for the phone's head, wider for the desktop's.
// <html data-case-ready> is set once that state is on screen.
const params = new URLSearchParams(window.location.search);
const mode = params.get("mode") === "dark" ? "dark" : "light";
const KINDS = ["channel", "unjoined", "dm", "agent-dm", "lounge"] as const;
type Kind = (typeof KINDS)[number];
const KIND: Kind = KINDS.find((kind) => kind === params.get("kind")) ?? "channel";
const MENU = params.get("menu") === "1";
const CALL = params.get("call") === "1";
const DESCRIPTION = params.get("desc") === "1";
const FLAG = params.get("flag");

// No backend: every read answers empty, every write is refused.
api.get = (async (url: string) => {
  if (url.endsWith("/members")) return { data: { humans: [], agents: [] } };
  if (url.endsWith("/notification-settings")) return { data: { activityMuted: false } };
  return { data: {} };
}) as typeof api.get;
// flag=pending: the flags' read never answers, so the head stays as it is while they load.
api.post = (async (url: string) => {
  if (FLAG === "pending" && url.endsWith("/feature-flags/evaluate")) return new Promise(() => {});
  throw new Error("visual fixture");
}) as typeof api.post;
api.patch = (async () => { throw new Error("visual fixture"); }) as typeof api.patch;

const createdAt = "2026-11-01T00:00:00.000Z";
const SERVER_ID = "server-visual";
const TENNY = "agent-tenny";
const LOUNGE_ID = "lounge-tenny";

const tenny = {
  id: TENNY, serverId: SERVER_ID, name: "tenny", displayName: "Tenny", avatarUrl: "pixel:chest", description: "",
  status: "active", runtime: "codex", machineId: "machine-visual", creatorType: "user", creatorId: "user-visual",
  serverRole: "member", activity: "online", deletedAt: null, createdAt,
} as unknown as Agent;
const base = { serverId: SERVER_ID, createdAt, joined: true, activityMuteSupported: false };
const CHANNELS: Record<Kind, Channel> = {
  channel: {
    ...base, id: "channel-proj-workspace", name: "proj-workspace", type: "channel",
    description: DESCRIPTION ? "Plans, reviews and releases of the workspace" : null,
  } as unknown as Channel,
  unjoined: {
    ...base, id: "channel-design", name: "design", type: "channel", joined: false,
    description: DESCRIPTION ? "Reviews of the design system" : null,
  } as unknown as Channel,
  dm: {
    ...base, id: "dm-alice", name: "alice", description: null, type: "dm",
    peerType: "user", peerId: "user-alice", peerName: "alice", peerDisplayName: "Alice Chen",
  } as unknown as Channel,
  "agent-dm": {
    ...base, id: "dm-tenny", name: "tenny", description: null, type: "dm",
    peerType: "agent", peerId: TENNY, peerName: "tenny",
    lounge: { channelId: LOUNGE_ID, joined: true, unreadCount: 0, mentionCount: 0 },
  } as unknown as Channel,
  lounge: {
    ...base, id: LOUNGE_ID, name: "tenny-lounge", description: null, type: "channel", loungeAgentId: TENNY,
  } as unknown as Channel,
};
const channel = CHANNELS[KIND];

useAuthStore.setState({ user: { id: "user-visual", name: "cindyz", displayName: "cindyz" }, accessToken: "token", refreshToken: "refresh", initialized: true, loading: false } as never);
useServerStore.setState({
  current: { id: SERVER_ID, name: "Visual Server", slug: "visual", ownerId: "user-visual", role: "member", plan: "free", hideHumansFromMembers: false, createdAt },
  members: [],
  billing: null,
  loadBilling: async () => {},
} as never);
// flag=pending seeds no flag at all: seeding any marks the server's flags read (so no Lounge, no Call there).
if (FLAG === "pending") {
  window.localStorage.removeItem(phoneHeadActionStorageKey("user-visual", SERVER_ID));
} else {
  setServerFeatureFlagForTests(SERVER_ID, AGENT_LOUNGE_FLAG_KEY, true);
  if (CALL) {
    setServerFeatureFlagForTests(SERVER_ID, CODEX_REALTIME_VOICE_FEATURE_FLAG_KEY, true);
    useMachineStore.setState({ machines: [{ id: "machine-visual", status: "online", codexRealtimeVoice: true }] } as never);
  }
  setServerFeatureFlagForTests(SERVER_ID, MOBILE_PHONE_HEADER_ACTION_FLAG_KEY, FLAG !== null, FLAG ?? undefined);
}
useAgentStore.setState({ agents: [tenny], loading: false } as never);
useChannelStore.setState({
  channels: [CHANNELS.channel, CHANNELS.unjoined],
  dmChannels: [CHANNELS.dm, CHANNELS["agent-dm"]],
  loungeChannels: [CHANNELS.lounge],
  channelActivity: Object.fromEntries(Object.values(CHANNELS).map((item) => [item.id, null])),
  openLounge: async () => ({ channel: CHANNELS.lounge, joined: true, canPost: true }),
} as never);
useTaskStore.setState({ tasks: [], loadTasks: async () => {} } as never);

const render = () => ReactDOM.createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <VisualTestingRoot mode={mode}>
      <div className="flex h-screen flex-col bg-layer-canvas" data-case-kind={KIND}>
        <ChatPanel channel={channel} readOnly ownsUrl={false} />
      </div>
    </VisualTestingRoot>
  </StrictMode>,
);

let pressed = false;
/** Marks the page ready once the head is on screen and, for menu=1 in a head that has a ⋯, its menu is open (the real button, pressed once). */
function settle() {
  const head = document.querySelector('[data-testid="channel-topbar-search"], [data-testid="channel-header-overflow-trigger"]');
  const more = document.querySelector<HTMLButtonElement>('[data-testid="channel-header-overflow-trigger"]');
  const menuOpen = document.querySelector('[data-testid="channel-header-overflow-menu"]') !== null;
  if (MENU && more && !pressed) {
    pressed = true;
    more.click();
  }
  if (!head || (MENU && more && !menuOpen)) {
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
