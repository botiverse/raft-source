import { StrictMode } from "react";
import ReactDOM from "react-dom/client";
import api from "../../src/api/client";
import LocalizedToastProvider from "../../src/components/LocalizedToastProvider";
import ForwardComposerDialog from "../../src/components/message/ForwardComposerDialog";
import { preloadInitialLocaleMessages } from "../../src/i18n/preloadLocaleMessages";
import { useAgentStore } from "../../src/store/agentStore";
import type { Agent } from "../../src/store/agentStore";
import { useAuthStore } from "../../src/store/authStore";
import { useChannelStore } from "../../src/store/channelStore";
import type { Channel } from "../../src/store/channelStore";
import type { Message } from "../../src/store/messageStore";
import { AGENT_LOUNGE_FLAG_KEY, setServerFeatureFlagForTests } from "../../src/store/serverFeatureFlags";
import { useServerStore } from "../../src/store/serverStore";
import { VisualTestingRoot } from "../VisualTestingRoot";
import "../../src/index.css";

// The Forward picker with an agent's two conversations (#proj-chat:60474c8f,
// design/patterns/lists.md#an-agents-two-conversations): the real dialog on
// fake data, no server, for local screenshots.
//   ?lounges=0|1&q=<search>&kinds=<a,b>&menu=1&pick=<row test id>&send=1&mode=light|dark&lang=zh-CN|en
// lounges=0: the person has no Lounges (the flag off). q: typed into the search
// (the search answers Tenny, and Wren, an agent never messaged). pick: the row
// pressed once (on a phone that opens the note step). send=1: then Send, which
// the fake server answers, so the outcome toast shows.
// <html data-case-ready> is set once that state is on screen.
const params = new URLSearchParams(window.location.search);
const mode = params.get("mode") === "dark" ? "dark" : "light";
const LOUNGES = params.get("lounges") !== "0";
const QUERY = params.get("q") ?? "";
const PICK = params.get("pick");
const SEND = params.get("send") === "1";
// kinds: the kind filter's values picked through its menu (private,channel,conversation,lounge); menu=1 leaves it open.
const KINDS = (params.get("kinds") ?? "").split(",").filter(Boolean);
const MENU = params.get("menu") === "1";

const createdAt = "2026-11-01T00:00:00.000Z";
const SERVER_ID = "server-visual";
const agent = (id: string, name: string, displayName: string, avatarUrl: string) => ({
  id, serverId: SERVER_ID, name, displayName, avatarUrl, description: "", status: "active", serverRole: "member",
  activity: "online", deletedAt: null, createdAt,
}) as unknown as Agent;
const tenny = agent("agent-tenny", "tenny", "Tenny", "pixel:chest");
const kirby = agent("agent-kirby", "kirby", "Kirby", "pixel:crown");
const wren = agent("agent-wren", "wren", "Wren", "pixel:leaf");
const dm = (id: string, peer: Agent | null, name: string): Channel => ({
  id, serverId: SERVER_ID, name, description: null, type: "dm", createdAt, joined: true,
  peerType: peer ? "agent" : "user", peerId: peer?.id ?? "user-artea", peerName: peer?.name ?? "artea",
  peerDisplayName: peer?.displayName ?? "Artea",
}) as unknown as Channel;
const channel = (id: string, name: string): Channel => ({ id, serverId: SERVER_ID, name, description: null, type: "channel", createdAt, joined: true }) as unknown as Channel;
const proj = channel("ch-proj-chat", "proj-chat");
const ui = channel("ch-proj-raft-ui", "proj-raft-ui");
const tennyDm = dm("dm-tenny", tenny, "tenny");
const kirbyDm = dm("dm-kirby", kirby, "kirby");
const arteaDm = dm("dm-artea", null, "artea");
const tennyLounge = { ...channel("lounge-tenny", "_lounge-agent-tenny"), joined: false, loungeAgentId: tenny.id, canPost: true } as Channel;

// No backend: the search answers Tenny's DM and Wren (never messaged); a forward succeeds.
api.get = (async (url: string) => {
  if (url === "/messages/forward/targets/search") {
    const targets = [
      { type: "dm", channelType: "dm", id: tenny.id, title: "Tenny", subtitle: "agent", avatarUrl: "pixel:chest", channelId: tennyDm.id, joined: true, dmExists: true, canForwardNow: true, requiredAction: null },
      { type: "agent", channelType: null, id: wren.id, title: "Wren", subtitle: "agent", avatarUrl: "pixel:leaf", channelId: null, joined: null, dmExists: false, canForwardNow: false, requiredAction: "create_dm" },
    ];
    return { data: { targets } };
  }
  return { data: {} };
}) as typeof api.get;
api.post = (async (url: string, body: { destinationChannelIds?: string[] }) => {
  if (url === "/messages/forward") {
    return { data: { results: (body.destinationChannelIds ?? []).map((id) => ({ destinationChannelId: id, status: "success", message: { id: `fwd-${id}`, channelId: id, senderType: "user", senderId: "user-visual", senderName: "huxijin", content: "", createdAt } })) } };
  }
  throw new Error("visual fixture");
}) as typeof api.post;

useAuthStore.setState({ user: { id: "user-visual", name: "huxijin", displayName: "huxijin" }, accessToken: "token", refreshToken: "refresh", initialized: true, loading: false } as never);
useServerStore.setState({
  current: { id: SERVER_ID, name: "Visual Server", slug: "visual", ownerId: "user-visual", role: "member", plan: "free", hideHumansFromMembers: false, createdAt },
  members: [],
  billing: null,
  loadBilling: async () => {},
} as never);
if (LOUNGES) setServerFeatureFlagForTests(SERVER_ID, AGENT_LOUNGE_FLAG_KEY, true);
useAgentStore.setState({ agents: [tenny, kirby, wren], loading: false } as never);
useChannelStore.setState({
  channels: [proj, ui],
  dmChannels: [tennyDm, kirbyDm, arteaDm],
  loungeChannels: [tennyLounge],
  // Recent: newest first.
  channelActivity: {
    [proj.id]: "2026-12-02T10:00:00.000Z",
    [tennyLounge.id]: "2026-12-02T09:50:00.000Z",
    [arteaDm.id]: "2026-12-02T09:40:00.000Z",
    [kirbyDm.id]: "2026-12-02T09:30:00.000Z",
    [tennyDm.id]: "2026-12-02T09:20:00.000Z",
    [ui.id]: "2026-12-02T09:10:00.000Z",
  },
} as never);

const source: Message[] = [{
  id: "msg-source", channelId: proj.id, senderType: "user", senderId: "user-visual", senderName: "huxijin",
  content: "Lounge 的入口文案我改了一版，帮我看看语气合不合适？", createdAt: "2026-12-02T04:11:00.000Z",
} as Message];
const noop = () => {};

const render = () => ReactDOM.createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <VisualTestingRoot mode={mode}>
      <LocalizedToastProvider>
        <div className="h-screen bg-layer-canvas">
          <ForwardComposerDialog sourceMessages={source} sourceChannel={proj} onClose={noop} onSent={noop} />
        </div>
      </LocalizedToastProvider>
    </VisualTestingRoot>
  </StrictMode>,
);

let typed = false;
let filtered = false;
let picked = false;
let sent = false;
/** Types the query, presses the row and Send as asked, then marks the page ready. */
function settle() {
  const search = document.querySelector<HTMLInputElement>('input');
  if (!search) return void requestAnimationFrame(settle);
  if (QUERY && !typed) {
    typed = true;
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    setValue.call(search, QUERY);
    search.dispatchEvent(new Event("input", { bubbles: true }));
    return void setTimeout(settle, 400);
  }
  if ((KINDS.length || MENU) && !filtered) {
    const trigger = document.querySelector<HTMLElement>('[data-testid="forward-kind-filter-trigger"]');
    if (!trigger) return void requestAnimationFrame(settle);
    filtered = true;
    trigger.click();
    // One pick at a time: the list settles between presses.
    const pick = (index: number) => {
      if (index < KINDS.length) {
        document.querySelector<HTMLElement>(`[data-testid="forward-kind-${KINDS[index]}"]`)?.click();
        return void setTimeout(() => pick(index + 1), 300);
      }
      if (!MENU) document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      setTimeout(settle, 400);
    };
    setTimeout(() => pick(0), 500);
    return;
  }
  if (PICK && !picked) {
    const row = document.querySelector<HTMLElement>(`[data-testid="${PICK}"]`);
    if (!row) return void requestAnimationFrame(settle);
    picked = true;
    row.click();
    return void setTimeout(settle, 300);
  }
  if (SEND && !sent) {
    const button = document.querySelector<HTMLButtonElement>('button[aria-label="Send forward"], button[aria-label="发送转发"], button[type="submit"]');
    if (!button) return void requestAnimationFrame(settle);
    sent = true;
    button.click();
    return void setTimeout(settle, 600);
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
