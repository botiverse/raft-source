import { useMemo } from "react";
import { TO_ANSWER_LIST_FEATURE_FLAG_KEY, currentTimeMs } from "@botiverse/raft-shared";
import type { ToAnswerItem } from "@botiverse/raft-shared";
import { ThreadsInbox } from "../src/features/thread/ThreadsInbox";
import { useAgentStore } from "../src/store/agentStore";
import { useAuthStore } from "../src/store/authStore";
import { useChannelStore } from "../src/store/channelStore";
import { useInboxStore } from "../src/store/inboxStore";
import { setServerFeatureFlagForTests } from "../src/store/serverFeatureFlags";
import { useServerStore } from "../src/store/serverStore";
import { useToAnswerStore } from "../src/store/toAnswerStore";
import fixtureData from "../../visual-testing/shared/fixtureData.json";

// Activity's "To answer" filter (to_answer_list, #triage:#654): the real
// ThreadsInbox with the flag on and "To answer" chosen, its list primed as GET
// /api/actions/to-answer serves it (store/toAnswerStore). A card asked of the
// reader, a confirm asked of anyone in a thread that was just answered
// ("Answered by AndyLok", fading), a request card in a DM with its deadline,
// a question with two more, and yesterday's Lounge question. Light, dark, a
// 390px phone, and the empty list. React only, no parity gate.

export const TO_ANSWER_CASE_IDS = [
  "components.activity.to-answer.list",
  "components.activity.to-answer.list.dark",
  "components.activity.to-answer.list.phone",
  "components.activity.to-answer.empty",
] as const;
export type ToAnswerCaseId = (typeof TO_ANSWER_CASE_IDS)[number];

export function isToAnswerCase(caseId: string): caseId is ToAnswerCaseId {
  return (TO_ANSWER_CASE_IDS as readonly string[]).includes(caseId);
}

const SERVER_ID = fixtureData.server.id;
const OWNER = fixtureData.humans.owner;
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

const ago = (ms: number) => new Date(currentTimeMs() - ms).toISOString();
const ahead = (ms: number) => new Date(currentTimeMs() + ms).toISOString();

const AGENTS = [
  { id: "visual-ta-lagoon", name: "lagoon", displayName: "Lagoon", avatarUrl: "pixel:frog" },
  { id: "visual-ta-reef", name: "reef", displayName: "Reef", avatarUrl: "pixel:robot" },
  { id: "visual-ta-warden", name: "warden", displayName: "Warden", avatarUrl: "pixel:targetbot" },
  { id: "visual-ta-coral", name: "coral", displayName: "Coral", avatarUrl: "pixel:fox" },
  { id: "visual-ta-tenny", name: "tenny", displayName: "Tenny", avatarUrl: "pixel:owl" },
];

const agent = (id: string): ToAnswerItem["requester"] => {
  const found = AGENTS.find((row) => row.id === id)!;
  return { type: "agent", id: found.id, name: found.displayName };
};

const ITEMS: ToAnswerItem[] = [
  {
    messageId: "visual-ta-push", kind: "question", addressee: "you", requester: agent("visual-ta-lagoon"),
    conversation: { id: "visual-ta-proj-mobile", type: "channel", name: "proj-mobile" },
    text: "Where should an iOS push land when tapped: the whole conversation, or straight at the message?",
    moreQuestions: 0, createdAt: ago(3 * MINUTE), expiresAt: ahead(DAY),
  },
  {
    messageId: "visual-ta-release", kind: "confirm", addressee: "anyone", requester: agent("visual-ta-reef"),
    conversation: { id: "visual-ta-thread", type: "thread", name: "thread-release", parent: { id: "visual-ta-sync", type: "channel", name: "wg-mobile-sync" }, parentMessageId: "visual-ta-parent" },
    text: "Staging checks passed. OK to submit 1.4.2 for App Store review?",
    moreQuestions: 0, createdAt: ago(12 * MINUTE), expiresAt: ahead(DAY),
  },
  {
    messageId: "visual-ta-repo", kind: "request", addressee: "you", requester: agent("visual-ta-warden"),
    conversation: { id: "visual-ta-dm", type: "dm", name: "dm-warden" },
    text: "To merge the #17093 revert.",
    request: { title: { key: "visual.toAnswer.requestTitle", text: { en: "Archive #ops-old", "zh-cn": "归档 #ops-old" } } },
    moreQuestions: 0, createdAt: ago(60 * MINUTE), expiresAt: ahead(29 * DAY),
  },
  {
    messageId: "visual-ta-firstpage", kind: "question", addressee: "anyone", requester: agent("visual-ta-coral"),
    conversation: { id: "visual-ta-deploy", type: "channel", name: "raft-botiverse-deployment" },
    text: "How many messages should a channel load first? It is 200 now.",
    moreQuestions: 2, createdAt: ago(2 * 60 * MINUTE), expiresAt: ahead(DAY),
  },
  {
    messageId: "visual-ta-style", kind: "question", addressee: "you", requester: agent("visual-ta-tenny"),
    conversation: { id: "visual-ta-lounge", type: "channel", name: "tenny-lounge" },
    text: "What style do you want for the launch poster? A few keywords is enough.",
    moreQuestions: 0, createdAt: ago(DAY + 60 * MINUTE), expiresAt: ahead(DAY),
  },
];

function primeToAnswer(empty: boolean) {
  useServerStore.setState({
    current: { id: SERVER_ID, name: fixtureData.server.name, avatarUrl: null, slug: fixtureData.server.slug, ownerId: OWNER.id, plan: "pro", role: "owner" },
    members: [],
  } as never);
  useAuthStore.setState({ user: { id: OWNER.id, name: OWNER.name, displayName: OWNER.displayName, email: OWNER.email } } as never);
  useAgentStore.setState({ agents: AGENTS, loading: false, loadAgents: async () => {} } as never);
  useChannelStore.setState({ channels: [], dmChannels: [], loungeChannels: [], channelActivity: {} } as never);
  // The inbox under it: All, settled, so ThreadsInbox reads nothing on mount.
  useInboxStore.setState({ items: [], filter: "all", scope: null, loading: false, loaded: true, loadingMore: false, hasMore: false, totalCount: 12, totalUnreadCount: 3 } as never);
  setServerFeatureFlagForTests(SERVER_ID, TO_ANSWER_LIST_FEATURE_FLAG_KEY, true);
  const items = empty ? [] : ITEMS;
  useToAnswerStore.setState({
    serverId: SERVER_ID,
    items,
    count: empty ? 0 : items.length - 1,
    status: "loaded",
    ended: empty ? {} : { "visual-ta-release": { state: "executed", byName: "AndyLok" } },
    chosen: true,
    chosenServerId: SERVER_ID,
  });
}

export function ToAnswerCase({ caseId }: { caseId: ToAnswerCaseId }) {
  const empty = caseId.endsWith(".empty");
  useMemo(() => primeToAnswer(empty), [empty]);
  const phone = caseId.endsWith(".phone");
  return (
    <main className="min-h-dvh bg-layer-canvas font-display text-foreground">
      <div data-visual-case={caseId} style={{ width: phone ? 390 : 440, height: phone ? 844 : 760, overflow: "hidden" }}>
        <ThreadsInbox />
      </div>
    </main>
  );
}
