import { useEffect, useState } from "react";
import { asServerId, buildActionCardPresentation, buildActionCardSpec, buildQuestionAskCard } from "@botiverse/raft-shared";
import type { ActionCardMetadata, QuestionAskAction, StoredActionCardAction } from "@botiverse/raft-shared";
import api from "../src/api/client";
import { ActionCard } from "../src/components/actions/ActionCard";
import { QUESTION_SUBMIT_UNDO_MS } from "../src/components/actions/questionSubmitUndo";
import type { McpConnectionAuthorizationView } from "../src/components/settings/mcpApps/mcpAppApi";
import { useAgentStore } from "../src/store/agentStore";
import { useAuthStore } from "../src/store/authStore";
import { useChannelStore } from "../src/store/channelStore";
import { useMachineStore } from "../src/store/machineStore";
import { useMessageStore } from "../src/store/messageStore";
import { useServerStore } from "../src/store/serverStore";

// Action cards for Kirby's review, the real ActionCard (`?case=…`).
//
// expired-agent: a card no one completed within its 30 days (#proj-apps:#40),
// as the web reads a card the server serves `expired` with its deadline
// (`expiresAt`). The case opens it (the visual suite clicks its toggle): Expired
// in grey, when it expired and what to do under the title, its facts, and no
// buttons.
//
// mcp-connect: a connect card waiting for a grant (#proj-apps:#41), for a viewer
// who manages the server: its title names the App and the agent, no notice, and
// the picker with its Grant in the ink border, no pink.
//
// mcp-connect-accounts: the same card with members' own accounts on (RFC 087 §7.1, design
// a-connect), for a server manager: "Which account Scout uses", the viewer's own account first and
// chosen, the shared account for all agents, then a new sign-in of each kind, and Allow.
//
// mcp-connect-ask-admin: a member with no account of their own, on an App that doesn't let members
// connect one: "Ask an admin…" and nothing to press.
//
// agent-create: a card to create an agent (#proj-apps:#41): its title names the
// agent to be, with no @.
//
// agent-migrate: an agent asks to be moved to another computer (agent:migrate,
// xxchan's v3 design): its title names the agent, the suggested computer as a
// plain field, the Reason, and Move agent in the ink border, no pink.
//
// question-*: a question card (question:ask) and closing it without answering,
// each in English and, as `…-zh`, with Chinese content for `?lang=zh-CN`. The
// viewer is Ava; `&theme=dark` draws any of them dark.
// - question-open-closable: asked of Ava, on a server that offers closing
//   (`answererCanClose`): the × at the end of the header.
// - question-close-undo: the same card with its × pressed and the 1.5 s wait
//   held (the case never lets that timer start, and its close request never
//   answers): "Closed · Undo" where the × was, the options disabled.
// - question-closed: Wendy was asked and closed it, as a person's client is
//   served it (`expired` with `closedAt` and `closedBy`): Closed, "Wendy closed this question.".
// - question-open-not-closable: asked of Wendy; Ava reads it: no ×.
// - question-withdrawn: its agent took it back, to compare with question-closed.
// - question-long-description: asked of Ava, a description at its limit (300
//   characters, #triage:#653) and four options, drawn in full (Kirby: no fold);
//   open it in a 390px window to see the first screen of a phone.

const EXPIRED_CASE = "components.action-card.expired-agent";
const MCP_CONNECT_CASE = "components.action-card.mcp-connect";
const MCP_ACCOUNTS_CASE = "components.action-card.mcp-connect-accounts";
const MCP_ASK_ADMIN_CASE = "components.action-card.mcp-connect-ask-admin";
const AGENT_CREATE_CASE = "components.action-card.agent-create";
const AGENT_MIGRATE_CASE = "components.action-card.agent-migrate";
const QUESTION_OPEN_CASE = "components.action-card.question-open-closable";
const QUESTION_UNDO_CASE = "components.action-card.question-close-undo";
const QUESTION_CLOSED_CASE = "components.action-card.question-closed";
const QUESTION_NOT_CLOSABLE_CASE = "components.action-card.question-open-not-closable";
const QUESTION_WITHDRAWN_CASE = "components.action-card.question-withdrawn";
// The same five with Chinese content, for `?lang=zh-CN`.
const QUESTION_OPEN_ZH_CASE = "components.action-card.question-open-closable-zh";
const QUESTION_UNDO_ZH_CASE = "components.action-card.question-close-undo-zh";
const QUESTION_CLOSED_ZH_CASE = "components.action-card.question-closed-zh";
const QUESTION_NOT_CLOSABLE_ZH_CASE = "components.action-card.question-open-not-closable-zh";
const QUESTION_WITHDRAWN_ZH_CASE = "components.action-card.question-withdrawn-zh";
const QUESTION_LONG_CASE = "components.action-card.question-long-description";
const QUESTION_LONG_ZH_CASE = "components.action-card.question-long-description-zh";
export const ACTION_CARD_CASE_IDS = [
  EXPIRED_CASE, MCP_CONNECT_CASE, MCP_ACCOUNTS_CASE, MCP_ASK_ADMIN_CASE, AGENT_CREATE_CASE, AGENT_MIGRATE_CASE,
  QUESTION_OPEN_CASE, QUESTION_OPEN_ZH_CASE, QUESTION_UNDO_CASE, QUESTION_UNDO_ZH_CASE, QUESTION_CLOSED_CASE, QUESTION_CLOSED_ZH_CASE,
  QUESTION_NOT_CLOSABLE_CASE, QUESTION_NOT_CLOSABLE_ZH_CASE, QUESTION_WITHDRAWN_CASE, QUESTION_WITHDRAWN_ZH_CASE,
  QUESTION_LONG_CASE, QUESTION_LONG_ZH_CASE,
] as const;
/** The cases whose × is pressed and whose Undo wait is held for the capture. */
const HELD_UNDO_CASES: readonly string[] = [QUESTION_UNDO_CASE, QUESTION_UNDO_ZH_CASE];

const SERVER_ID = asServerId("0b1c2d3e-4f50-4617-8293-a4b5c6d7e8f9");
const CHANNEL_ID = "1c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f";
const VIEWER_ID = "7c8d9e0f-1a2b-4c3d-8e5f-607182930415";
const HUMAN_ID = "2d3e4f5a-6b7c-4d8e-9f0a-1b2c3d4e5f60";
const AGENT_ID = "3e4f5a6b-7c8d-4e9f-8a1b-2c3d4e5f6071";
const JUNO_ID = "8a1b2c3d-4e5f-4607-8182-930415263748";
const APP_ID = "4f5a6b7c-8d9e-4f0a-9b2c-3d4e5f607182";
const MESSAGE_ID = "visual-action-card";
const COMPUTER_ID = "5a6b7c8d-9e0f-4a1b-8c3d-4e5f60718293";

const EXPIRED_ACTION = {
  type: "channel:create", name: "launch-week", description: "Launch week", visibility: "private",
  initialHumans: [HUMAN_ID, VIEWER_ID], initialAgents: [AGENT_ID], draftHint: "You asked for a launch room before the release.",
} as StoredActionCardAction;

const MCP_CONNECT_ACTION = {
  type: "integration:connect_mcp", mcpServerId: APP_ID, agentId: AGENT_ID, reason: "login_required", revision: 1,
  draftHint: "I need Notion for the launch plan.",
} as StoredActionCardAction;

const AGENT_CREATE_ACTION = {
  type: "agent:create", name: "Scribe", description: "Takes meeting notes.", draftHint: "You asked for a note taker.",
} as StoredActionCardAction;

const AGENT_MIGRATE_ACTION = {
  type: "agent:migrate", agentId: AGENT_ID, suggestedComputer: COMPUTER_ID,
  draftHint: "My computer has been offline since 07:40, so I can't run tonight's eval. Mac mini is online.",
} as StoredActionCardAction;

function metadata(action: StoredActionCardAction, state: ActionCardMetadata["state"], names?: { mcpApp?: string; agents: Record<string, string> }): ActionCardMetadata {
  return {
    kind: "action-card",
    state,
    sourceServerId: SERVER_ID,
    confirmationVersion: 1,
    action,
    presentation: { ...buildActionCardPresentation(action), card: buildActionCardSpec(action, names ? { names } : {}) as never },
  };
}

/** A description at its limit (QUESTION_ASK_LIMITS.description, 300 characters). */
const LONG_DESCRIPTION = {
  en: "Tue has on-call cover from the platform team until 18:00, and the database migration in this release needs forty minutes of read-only time. Wed is calmer but nobody from billing is around until noon, so a rollback of the invoice job would wait. Thu works for both teams, but it's the eve of a freeze.",
  zh: "周二平台组有人值班到下午六点，这次发布里的数据库迁移需要大约四十分钟的只读时间，期间用户不能修改设置，但可以正常收发消息。周三人少一些，不过账单组的同事中午以前都不在，如果发票任务需要回滚，就得等到下午。周四两边的人都在，但那天是冻结前的最后一天，出了问题没有缓冲时间。另外，上次在周一发布时监控告警延迟了半小时，这个问题已经修好，但还没有在真实发布中验证过。如果选周五，就要等到下周冻结结束以后，也就是推迟整整一周，客户那边答应的时间会来不及。请选一个你觉得风险最小的时间，我会按你的选择去准备发布清单和回滚方案，并提前通知相关的同事和客户，确认他们那边也没有问题以后再开始正式的发布操作，谢谢你。",
};
const LONG_OPTIONS = {
  en: [{ value: "tue", label: "Tue 10:00" }, { value: "wed", label: "Wed 15:00" }, { value: "thu", label: "Thu 10:00" }, { value: "next_week", label: "After the freeze" }],
  zh: [{ value: "tue", label: "周二 10:00" }, { value: "wed", label: "周三 15:00" }, { value: "thu", label: "周四 10:00" }, { value: "next_week", label: "冻结结束以后" }],
};

/** `questionAction` with a description at its limit and four options. */
function longQuestionAction(zh: boolean): QuestionAskAction {
  const action = questionAction("viewer", zh);
  const lang = zh ? "zh" : "en";
  return { ...action, questions: action.questions.map((question) => ({ ...question, description: LONG_DESCRIPTION[lang], options: LONG_OPTIONS[lang] })) };
}

/** A one-question card an agent asks `asked` (the viewer, or Wendy); `zh`: the agent wrote it in Chinese. */
function questionAction(asked: "viewer" | "wendy", zh: boolean): QuestionAskAction {
  return {
    type: "question:ask",
    addressee: asked === "viewer" ? { kind: "user", userId: VIEWER_ID, handle: "ava" } : { kind: "user", userId: HUMAN_ID, handle: "wendy" },
    reason: zh ? "排期前想先确认一下。" : "Before I schedule the release.",
    expiresInMinutes: 4320,
    expiresAt: "2999-01-01T00:00:00.000Z",
    questions: [{
      id: "window", kind: "single", required: true, text: zh ? "哪个发布时间合适？" : "Which deploy window works for you?",
      options: [{ value: "tue", label: zh ? "周二 10:00" : "Tue 10:00" }, { value: "wed", label: zh ? "周三 15:00" : "Wed 15:00" }],
    }],
  };
}

/** The question card as a person's client is served it, in the state `served` says. */
function questionMetadata(asked: "viewer" | "wendy", zh: boolean, served: Partial<ActionCardMetadata>, action = questionAction(asked, zh)): ActionCardMetadata {
  const names = { agents: { [AGENT_ID]: "Scout" }, users: { [VIEWER_ID]: "ava", [HUMAN_ID]: "wendy" } };
  return {
    kind: "action-card",
    state: "prepared",
    sourceServerId: SERVER_ID,
    confirmationVersion: 1,
    requesterAgentId: AGENT_ID,
    action,
    presentation: { ...buildActionCardPresentation(action), card: buildQuestionAskCard(action, { requesterAgentId: AGENT_ID, names }) as never },
    ...served,
  };
}

/** An open card on a server that offers closing: served with its deadline and `answererCanClose`. */
const QUESTION_OPEN = { expiresAt: "2999-01-01T00:00:00.000Z", answererCanClose: true } satisfies Partial<ActionCardMetadata>;
/** Closed by Wendy, as a person's client is served it: `expired`, with when and who. */
const QUESTION_CLOSED = {
  state: "expired", closedAt: "2026-11-23T09:44:00.000Z", closedBy: { userId: HUMAN_ID, handle: "wendy" },
} satisfies Partial<ActionCardMetadata>;
const QUESTION_WITHDRAWN = { state: "withdrawn", withdrawnAt: "2026-11-23T09:44:00.000Z" } satisfies Partial<ActionCardMetadata>;

const METADATA: Record<(typeof ACTION_CARD_CASE_IDS)[number], ActionCardMetadata> = {
  [QUESTION_OPEN_CASE]: questionMetadata("viewer", false, QUESTION_OPEN),
  [QUESTION_OPEN_ZH_CASE]: questionMetadata("viewer", true, QUESTION_OPEN),
  [QUESTION_UNDO_CASE]: questionMetadata("viewer", false, QUESTION_OPEN),
  [QUESTION_UNDO_ZH_CASE]: questionMetadata("viewer", true, QUESTION_OPEN),
  [QUESTION_CLOSED_CASE]: questionMetadata("wendy", false, QUESTION_CLOSED),
  [QUESTION_CLOSED_ZH_CASE]: questionMetadata("wendy", true, QUESTION_CLOSED),
  [QUESTION_NOT_CLOSABLE_CASE]: questionMetadata("wendy", false, QUESTION_OPEN),
  [QUESTION_NOT_CLOSABLE_ZH_CASE]: questionMetadata("wendy", true, QUESTION_OPEN),
  [QUESTION_WITHDRAWN_CASE]: questionMetadata("viewer", false, QUESTION_WITHDRAWN),
  [QUESTION_WITHDRAWN_ZH_CASE]: questionMetadata("viewer", true, QUESTION_WITHDRAWN),
  [QUESTION_LONG_CASE]: questionMetadata("viewer", false, QUESTION_OPEN, longQuestionAction(false)),
  [QUESTION_LONG_ZH_CASE]: questionMetadata("viewer", true, QUESTION_OPEN, longQuestionAction(true)),
  [EXPIRED_CASE]: { ...metadata(EXPIRED_ACTION, "expired"), expiresAt: "2026-10-06T09:41:00.000Z" },
  [MCP_CONNECT_CASE]: metadata(MCP_CONNECT_ACTION, "prepared", { mcpApp: "Notion", agents: { [AGENT_ID]: "Scout" } }),
  [MCP_ACCOUNTS_CASE]: metadata(MCP_CONNECT_ACTION, "prepared", { mcpApp: "Notion", agents: { [AGENT_ID]: "Scout" } }),
  [MCP_ASK_ADMIN_CASE]: metadata(MCP_CONNECT_ACTION, "prepared", { mcpApp: "Notion", agents: { [AGENT_ID]: "Scout" } }),
  [AGENT_CREATE_CASE]: metadata(AGENT_CREATE_ACTION, "prepared"),
  [AGENT_MIGRATE_CASE]: metadata(AGENT_MIGRATE_ACTION, "prepared", { agents: { [AGENT_ID]: "Scout" } }),
};

/** What the connect card's picker reads for a viewer who manages the server. */
const MCP_AUTHORIZATION = {
  mcpServerId: APP_ID,
  agentId: AGENT_ID,
  viewerRole: "server_manager",
  app: { name: "Notion", authKind: "oauth" },
  candidates: [
    { connectionId: "5a6b7c8d-9e0f-4a1b-8c3d-4e5f60718293", name: "Team Notion", isServerDefault: true, status: "ready" },
    { connectionId: "6b7c8d9e-0f1a-4b2c-9d4e-5f6071829304", name: "Ava's Notion", isServerDefault: false, status: "ready" },
  ],
  binding: { present: false, visibleToViewer: false, connectionId: null },
  canAuthorizeNew: true,
  canSetServerDefault: true,
  newConnectionPinnable: true,
  pendingGrant: null,
} as McpConnectionAuthorizationView;

/** RFC 087 on, a server manager: their own account, the shared one for all agents (used by Juno too), new sign-ins. */
const MCP_ACCOUNTS_AUTHORIZATION = {
  ...MCP_AUTHORIZATION,
  options: {
    personal: {
      connections: [{ connectionId: "7c8d9e0f-1a2b-4c3d-8e5f-607182930416", name: "Notion", label: "ava@acme.com", status: "ready", agentIds: [] }],
      canConnectPersonal: true,
    },
    shared: {
      connections: [{ connectionId: "5a6b7c8d-9e0f-4a1b-8c3d-4e5f60718293", name: "Team Notion", label: "team@acme.com", status: "ready", agentIds: [JUNO_ID], allAgents: true }],
      canConnectShared: true,
    },
  },
  account: null,
} as McpConnectionAuthorizationView;

/** RFC 087 on, a member with nothing to give: Ask an admin. */
const MCP_ASK_ADMIN_AUTHORIZATION = {
  ...MCP_AUTHORIZATION,
  viewerRole: "observer",
  candidates: [],
  canAuthorizeNew: false,
  canSetServerDefault: false,
  newConnectionPinnable: false,
  options: { personal: { connections: [], canConnectPersonal: false } },
  account: null,
} as McpConnectionAuthorizationView;

const MCP_AUTHORIZATION_BY_CASE: Partial<Record<(typeof ACTION_CARD_CASE_IDS)[number], McpConnectionAuthorizationView>> = {
  [MCP_ACCOUNTS_CASE]: MCP_ACCOUNTS_AUTHORIZATION,
  [MCP_ASK_ADMIN_CASE]: MCP_ASK_ADMIN_AUTHORIZATION,
};

function primeStores(metadata: ActionCardMetadata, authorization: McpConnectionAuthorizationView) {
  useAuthStore.setState({ user: { id: VIEWER_ID, name: "ava", displayName: "Ava" } } as never);
  useServerStore.setState({
    current: { id: SERVER_ID, slug: "acme", name: "Acme", role: "owner", plan: "pro" },
    members: [{ userId: HUMAN_ID, name: "wendy", displayName: "Wendy" }, { userId: VIEWER_ID, name: "ava", displayName: "Ava" }],
  } as never);
  useAgentStore.setState({ agents: [{ id: AGENT_ID, name: "scout", displayName: "Scout" }, { id: JUNO_ID, name: "juno", displayName: "Juno" }] } as never);
  // The viewer (an owner) lists the server's computers: a card names a computer only from this list.
  useMachineStore.setState({ machines: [{ id: COMPUTER_ID, name: "Mac mini", status: "online", isComputer: true }] } as never);
  useChannelStore.setState({
    channels: [{ id: CHANNEL_ID, serverId: SERVER_ID, name: "general", type: "channel", joined: true, archivedAt: null }],
    dmChannels: [],
  } as never);
  useMessageStore.setState({
    currentChannelId: CHANNEL_ID,
    channelMessages: { [CHANNEL_ID]: [{ id: MESSAGE_ID, channelId: CHANNEL_ID, actionMetadata: metadata }] },
    messages: [{ id: MESSAGE_ID, channelId: CHANNEL_ID, actionMetadata: metadata }],
  } as never);
  api.get = (async (url: string) => {
    if (url === `/mcp/servers/${APP_ID}/connection-authorization`) return { data: authorization };
    throw new Error(`visual case: unexpected GET ${url}`);
  }) as typeof api.get;
  // A question card's close never answers here (a capture shows the card before it ends); nothing else is posted.
  if (metadata.action.type === "question:ask") {
    api.post = (async (url: string) => {
      if (url === `/actions/${MESSAGE_ID}/close`) return new Promise(() => {});
      throw new Error(`visual case: unexpected POST ${url}`);
    }) as typeof api.post;
  }
}

/**
 * Presses the card's × and holds its Undo wait, so "Closed · Undo" stays for
 * the capture: the wait's own timer (questionSubmitUndo.ts, the only one of
 * QUESTION_SUBMIT_UNDO_MS) is never started. Undo takes focus as it appears;
 * the case drops it, as after a press with a pointer no focus ring shows.
 * Pressed a tick after mount (StrictMode mounts effects twice; the first
 * press is cancelled).
 */
function holdCloseUndo(): () => void {
  const startTimer = window.setTimeout.bind(window);
  window.setTimeout = ((handler: TimerHandler, delay?: number, ...args: unknown[]) =>
    (delay === QUESTION_SUBMIT_UNDO_MS ? 0 : startTimer(handler, delay, ...args))) as typeof window.setTimeout;
  const press = startTimer(() => {
    document.querySelector<HTMLButtonElement>("[data-action-card-close]")?.click();
    startTimer(() => (document.activeElement as HTMLElement | null)?.blur(), 50);
  }, 0);
  return () => window.clearTimeout(press);
}

export function ActionCardCase({ caseId }: { caseId: (typeof ACTION_CARD_CASE_IDS)[number] }) {
  const cardMetadata = METADATA[caseId];
  const [ready] = useState(() => {
    primeStores(cardMetadata, MCP_AUTHORIZATION_BY_CASE[caseId] ?? MCP_AUTHORIZATION);
    return true;
  });
  const holdsUndo = HELD_UNDO_CASES.includes(caseId);
  useEffect(() => (holdsUndo ? holdCloseUndo() : undefined), [holdsUndo]);
  if (!ready) return null;
  return (
    <main className="min-h-screen bg-layer-canvas p-0 font-display text-foreground">
      {/* 640 wide, or the window's width under that (a phone capture). */}
      <div data-visual-case={caseId} className="flex flex-col gap-4 p-4" style={{ width: 640, maxWidth: "100%" }}>
        <div className="flex min-w-0 gap-3">
          <div className="size-9 shrink-0 rounded-full bg-fill-muted" aria-hidden="true" />
          <div className="min-w-0 flex-1">
            <div className="flex items-baseline gap-2 text-sm"><span className="font-semibold">Scout</span><span className="text-xs text-foreground-hint">09:41</span></div>
            <ActionCard messageId={MESSAGE_ID} metadata={cardMetadata} channelId={CHANNEL_ID} />
          </div>
        </div>
      </div>
    </main>
  );
}
