import { useEffect } from "react";
import api from "../../src/api/client";
import { SendPromptDialog } from "../../src/features/sendPrompt/SendPromptDialog";
import { useAgentStore } from "../../src/store/agentStore";
import type { Agent } from "../../src/store/agentStore";
import { useAuthStore } from "../../src/store/authStore";
import { useChannelStore } from "../../src/store/channelStore";
import type { Channel } from "../../src/store/channelStore";
import { useMessageStore } from "../../src/store/messageStore";
import type { Message } from "../../src/store/messageStore";
import { useServerStore } from "../../src/store/serverStore";

// Fixture states of the send-prompt dialog (main.tsx), for screenshots. The
// dialog is the real one over primed stores; the DM preview's GET is answered
// here, and Send opens and sends nowhere.

export const SEND_PROMPT_CASES = ["default", "switch", "fresh", "edited", "long", "phone"] as const;
export type SendPromptCase = (typeof SEND_PROMPT_CASES)[number];

const zh = (new URLSearchParams(window.location.search).get("lang") ?? "").startsWith("zh");
const t = (en: string, cn: string) => (zh ? cn : en);

const SERVER_ID = "visual-send-prompt-server";
const ME = { id: "visual-mia", name: "mia", displayName: "Mia" };
const CREATED_AT = "2026-11-01T09:00:00";

const PROMPT = t(
  "Make this week's launch plan as an Artifact: the features going out, who owns each and the date.",
  "用一个 Artifact 帮我做本周的发布计划：列出要发的功能、负责人和日期。",
);
const EDITED = t(
  "Make this week's launch plan as an Artifact: the features going out, who owns each and the date. Add a risks column.",
  "用一个 Artifact 帮我做本周的发布计划：列出要发的功能、负责人和日期，再加一栏风险。",
);

function agent(id: string, name: string, avatarUrl: string, description: string, serverRole: "member" | "admin" = "member"): Agent {
  return {
    id, serverId: SERVER_ID, name: name.toLowerCase(), displayName: name, avatarUrl, description, status: "active", serverRole,
    model: "gpt-5", runtime: "codex", reasoningEffort: "medium", executionMode: "byoc", envVars: {}, machineId: null,
    sessionId: null, runtimeProfile: null, creatorType: "user", creatorId: ME.id, creator: null, createdAgents: [],
    deletedAt: null, createdAt: CREATED_AT,
  } as unknown as Agent;
}

const AGENTS = [
  agent("cindy", "Cindy", "pixel:ottie", t("Your onboarding guide to Raft", "你的入门助手，带你上手 Raft")),
  agent("builder", "Builder", "pixel:robot", t("Writes the changelog and release notes", "写 changelog 和发布说明"), "admin"),
  agent("scout", "Scout", "pixel:fox", t("Sorts new issues every morning", "每天早上整理新 issue")),
  agent("atlas", "Atlas", "pixel:catbot", t("Translates docs into English and Japanese", "把文档翻译成英文和日文")),
];

function dm(agentId: string): Channel {
  const peer = AGENTS.find((candidate) => candidate.id === agentId)!;
  return {
    id: `dm-${agentId}`, serverId: SERVER_ID, name: peer.displayName, description: null, type: "dm", createdAt: CREATED_AT,
    joined: true, peerType: "agent", peerId: agentId, peerAvatarUrl: peer.avatarUrl, peerDisplayName: peer.displayName,
  } as unknown as Channel;
}

type Line = [from: "me" | "agent", time: string, text: string];

const LONG = t(
  "Here's where the launch stands. Pricing page: copy is final, Alice is doing the last screenshots today. Onboarding: the new checklist is behind a flag, 20% of new servers see it, numbers look good so far. Mobile: the iOS build is in review, Android ships Thursday with the web. Docs: the migration guide still needs a section on joint channels, I've asked Ben. Risks: the Safari login bug (#482) is the only blocker I know of; Ben has a fix in review.",
  "发布的情况是这样：定价页的文案定了，Alice 今天补最后几张截图。新手引导：新的清单在开关后面，20% 的新服务器能看到，目前数据不错。手机端：iOS 版在审核，Android 周四和网页版一起发。文档：迁移指南还差联合频道的一节，我已经请 Ben 写了。风险：我知道的唯一阻塞是 Safari 登录的 bug（#482），Ben 的修复在 review 中。",
);

const HISTORY: Record<string, Line[]> = {
  cindy: [
    ["agent", "16:02", t("Welcome to Acme! I'm Cindy. Where do you want to start: a channel, an agent's help, or just ask me.", "欢迎来到 Acme！我是 Cindy。想先从哪里开始？建频道、请 agent 帮忙，或者随便问我。")],
    ["me", "16:05", t("Make a channel for the launch plan first", "先帮我建一个频道放发布计划吧")],
    ["agent", "16:05", t("Done: #launch-plan. I added Alice and Ben; its description is \"This week's launch plan and progress\".", "建好了：#launch-plan。我把 Alice 和 Ben 也拉进来了，频道说明写的是「本周发布的计划和进度」。")],
    ["me", "16:21", t("Thanks! Talk tomorrow", "谢谢！明天再找你")],
    ["agent", "16:21", t("Sure, call me any time.", "好，随时叫我。")],
  ],
  builder: [
    ["me", "10:12", t("Is this week's changelog ready?", "这周的 changelog 写好了吗？")],
    ["agent", "10:13", t("Yes, pinned in #launch-plan, waiting for Alice's review.", "写好了，放在 #launch-plan 的置顶里，等 Alice review。")],
    ["me", "10:30", t("Add one: fixed garbled Chinese in PDF export", "加一条：修好了导出 PDF 时中文乱码的问题")],
    ["agent", "10:31", t("Added, first under Fixes.", "加上了，排在「修复」的第一条。")],
    ["agent", "11:02", t("Alice approved it; it goes out Thursday morning.", "Alice 批了，周四上午发。")],
  ],
  scout: [
    ["agent", "09:00", t("Morning! 7 new issues overnight: 3 bugs, 4 requests. The most urgent is #482, a blank login page on Safari.", "早上好，昨晚新开了 7 个 issue：3 个 bug，4 个需求。最急的是 #482，登录页在 Safari 上白屏。")],
    ["me", "09:14", t("Give #482 to Ben", "#482 给 Ben 吧")],
    ["agent", "09:14", t("Assigned to Ben, with the repro steps in #482.", "已指给 Ben，也在 #482 里留了复现步骤。")],
    ["me", "09:20", t("Label the rest for now", "其他的先打上标签")],
    ["agent", "09:21", t("All labelled. The requests are in \"To discuss\".", "都打好了。需求类的我放进了「待讨论」。")],
  ],
};

function messages(agentId: string, lines: Line[], day: string): Message[] {
  const peer = AGENTS.find((candidate) => candidate.id === agentId)!;
  return lines.map(([from, time, text], index) => ({
    id: `msg-${agentId}-${index}`,
    channelId: `dm-${agentId}`,
    seq: index + 1,
    senderType: from === "me" ? "user" : "agent",
    senderId: from === "me" ? ME.id : agentId,
    senderName: from === "me" ? ME.name : peer.name,
    senderDisplayName: from === "me" ? ME.displayName : peer.displayName,
    messageType: "chat",
    content: text,
    createdAt: `${day}T${time}:00`,
    attachments: [],
    reactions: [],
  }) as unknown as Message);
}

function historyFor(caseId: SendPromptCase): Record<string, Message[]> {
  const cindy = caseId === "long"
    ? [...HISTORY.cindy.slice(0, 3), ["me", "16:20", t("Where does the launch stand?", "发布现在什么情况？")] as Line, ["agent", "16:24", LONG] as Line]
    : HISTORY.cindy;
  return {
    "dm-cindy": messages("cindy", cindy, "2026-11-20"),
    "dm-builder": messages("builder", HISTORY.builder, "2026-11-22"),
    "dm-scout": messages("scout", HISTORY.scout, "2026-11-22"),
  };
}

/** Stores and the fake client for `caseId`; before the first render. */
export function primeSendPromptFixture(caseId: SendPromptCase) {
  const history = historyFor(caseId);
  const get = (async (url: string) => {
    const match = /^\/messages\/channel\/([^?]+)/.exec(url);
    if (match) return { data: { messages: history[match[1]!] ?? [] } };
    // Anything else the page asks for never answers: nothing here depends on it.
    return new Promise(() => {});
  }) as typeof api.get;
  api.get = get;

  useAuthStore.setState({
    initialized: true,
    loading: false,
    user: { id: ME.id, email: "mia@example.com", name: ME.name, displayName: ME.displayName, description: null, avatarUrl: null, emailVerified: true },
  } as never);
  useServerStore.setState({
    current: {
      id: SERVER_ID, name: "Acme", slug: "acme", avatarUrl: null, ownerId: ME.id, role: "owner", plan: "pro", createdAt: CREATED_AT,
      // fresh: the suggested agent is one with no DM yet.
      officialOnboardingAgentId: caseId === "fresh" ? "atlas" : "cindy",
    },
    members: [],
    loading: false,
  } as never);
  useAgentStore.setState({ agents: AGENTS, loading: false } as never);
  useChannelStore.setState({
    channels: [],
    dmChannels: [dm("cindy"), dm("builder"), dm("scout")],
    channelActivity: { "dm-builder": "2026-11-22T11:02:00", "dm-scout": "2026-11-22T09:21:00", "dm-cindy": "2026-11-20T16:21:00" },
    // Send goes nowhere in the fixture.
    openDM: async (agentId: string) => dm(agentId),
  } as never);
  useMessageStore.setState({ sendMessage: async () => ({}) } as never);
}

/** The edited case: type the change into the composer, as a person would. */
function useTypeEdit(active: boolean) {
  useEffect(() => {
    if (!active) return;
    let frame = 0;
    const tryType = () => {
      const box = document.querySelector<HTMLTextAreaElement>("[data-testid=composer-textarea]");
      if (!box || box.value !== PROMPT) {
        frame = requestAnimationFrame(tryType);
        return;
      }
      const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
      setValue.call(box, EDITED);
      box.dispatchEvent(new Event("input", { bubbles: true }));
    };
    frame = requestAnimationFrame(tryType);
    return () => cancelAnimationFrame(frame);
  }, [active]);
}

function noop() {}

export function SendPromptStates({ caseId }: { caseId: SendPromptCase }) {
  useTypeEdit(caseId === "edited");
  return (
    // The page under the dialog's scrim.
    <div className="min-h-screen bg-layer-frame" data-shot="scene">
      <SendPromptDialog prompt={PROMPT} onClose={noop} pickerDefaultOpen={caseId === "switch"} />
    </div>
  );
}
