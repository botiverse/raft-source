import { useEffect, useMemo } from "react";
import type { ReactNode } from "react";
import { useIntl } from "react-intl";
import { Text } from "@botiverse/raft-ui";
import {
  FAILED_TURN_NOTICE_FEATURE_FLAG_KEY,
  FAILED_TURN_OUTSIDER_COLLAPSED_CLASS,
} from "@botiverse/raft-shared";
import type { AgentFailedTurnNoticeWire } from "@botiverse/raft-shared";
import api from "../src/api/client";
import LocalizedToastProvider from "../src/components/LocalizedToastProvider";
import { closeToast, showToast } from "../src/components/toastBridge";
import { AgentTypingLine, AgentTypingListEnd } from "../src/components/message/AgentTypingLine";
import { useConversationFailedTurnStore } from "../src/components/message/conversationFailedTurnState";
import { useAgentStore } from "../src/store/agentStore";
import { useAgentTypingStore } from "../src/store/agentTypingStore";
import { useAppearanceStore } from "../src/store/appearanceStore";
import { setServerFeatureFlagForTests } from "../src/store/serverFeatureFlags";
import { useServerStore } from "../src/store/serverStore";

// Failed Turn Notice & Retry (#proj-runtime:#139, design artifact v6; Kirby's review of bffef127):
// Real components over primed stores and a stubbed `api.get`, covering every requested state in
// light and dark themes:
// - states: single temporary failure (Retry), Retrying…, manager AuthError (Sign in),
//   member AuthError (Tao can sign it in.), and outsider collapsed copy;
// - phone-wrap: 390px viewport with a long sentence wrapping onto two lines above the composer,
//   showing the face pinned to line 1 and the last message completely uncovered above;
// - popover: 2 failed agents + "Kirby is typing…" with desktop Popover opened;
// - phone-sheet: 390px phone viewport with 2 failed agents and bottom-sheet Drawer opened;
// - toast-offline & toast-rate-limit: computer offline and retry rate-limit toasts.

export const FAILED_TURN_NOTICE_CASE_IDS = [
  "components.failed-turn-notice.states",
  "components.failed-turn-notice.states.dark",
  "components.failed-turn-notice.phone-wrap",
  "components.failed-turn-notice.phone-wrap.dark",
  "components.failed-turn-notice.popover",
  "components.failed-turn-notice.popover.dark",
  "components.failed-turn-notice.phone-sheet",
  "components.failed-turn-notice.phone-sheet.dark",
  "components.failed-turn-notice.toast-offline",
  "components.failed-turn-notice.toast-offline.dark",
  "components.failed-turn-notice.toast-rate-limit",
  "components.failed-turn-notice.toast-rate-limit.dark",
] as const;

export type FailedTurnNoticeCaseId = (typeof FAILED_TURN_NOTICE_CASE_IDS)[number];

export function isFailedTurnNoticeCase(caseId: string): caseId is FailedTurnNoticeCaseId {
  return (FAILED_TURN_NOTICE_CASE_IDS as readonly string[]).includes(caseId);
}

const SERVER = { id: "11111111-1111-4111-8111-111111111111", slug: "raft", name: "Raft", role: "member" };
const CHANNEL = "22222222-2222-4222-8222-222222222222";
const NIKO_ID = "33333333-3333-4333-8333-333333333333";
const BRAM_ID = "44444444-4444-4444-8444-444444444444";
const KIRBY_ID = "55555555-5555-4555-8555-555555555555";

const TURN_RETRYING = "99999999-9999-4999-8999-999999999992";

function makeNotice(
  parentMessageId: string,
  turnId: string,
  overrides: Partial<AgentFailedTurnNoticeWire> = {},
): AgentFailedTurnNoticeWire {
  return {
    turnId,
    agentId: NIKO_ID,
    serverId: SERVER.id,
    channelId: CHANNEL,
    parentMessageId,
    failureClass: "TimeoutError",
    resetsAt: null,
    partialOutput: false,
    canRetry: true,
    canManage: false,
    managerDisplayName: "Tao",
    providerName: "Claude",
    runtimeName: "Claude",
    createdAt: new Date(Date.now() - 60_000).toISOString(),
    ...overrides,
  };
}

function buildFixtures(now: number): Record<string, AgentFailedTurnNoticeWire[]> {
  const in3h = new Date(now + 3 * 3_600_000).toISOString();
  return {
    "ftn-retry": [
      makeNotice("ftn-retry", "99999999-9999-4999-8999-999999999991", {
        failureClass: "TimeoutError",
        canRetry: true,
      }),
    ],
    "ftn-retrying": [
      makeNotice("ftn-retrying", TURN_RETRYING, {
        failureClass: "TimeoutError",
        canRetry: true,
      }),
    ],
    "ftn-auth-manager": [
      makeNotice("ftn-auth-manager", "99999999-9999-4999-8999-999999999993", {
        failureClass: "AuthError",
        canRetry: false,
        canManage: true,
        managerDisplayName: null,
        runtimeName: "Claude",
      }),
    ],
    "ftn-auth-member": [
      makeNotice("ftn-auth-member", "99999999-9999-4999-8999-999999999994", {
        failureClass: "AuthError",
        canRetry: false,
        canManage: false,
        managerDisplayName: "Tao",
        runtimeName: "Claude",
      }),
    ],
    "ftn-outsider": [
      makeNotice("ftn-outsider", "99999999-9999-4999-8999-999999999995", {
        failureClass: FAILED_TURN_OUTSIDER_COLLAPSED_CLASS,
        canRetry: false,
        canManage: false,
        managerDisplayName: null,
        providerName: null,
        runtimeName: null,
      }),
    ],
    "ftn-phone-wrap": [
      makeNotice("ftn-phone-wrap", "99999999-9999-4999-8999-999999999996", {
        failureClass: "TimeoutError",
        partialOutput: true,
        canRetry: true,
        providerName: "Claude",
      }),
    ],
    "ftn-popover": [
      makeNotice("ftn-popover", "99999999-9999-4999-8999-999999999997", {
        agentId: NIKO_ID,
        failureClass: "ProviderConnectionError",
        canRetry: true,
        providerName: "Claude",
      }),
      makeNotice("ftn-popover", "99999999-9999-4999-8999-999999999998", {
        agentId: BRAM_ID,
        failureClass: "quota_exhausted",
        resetsAt: in3h,
        canRetry: false,
        canManage: false,
        providerName: "OpenAI",
        createdAt: new Date(now - 30_000).toISOString(),
      }),
    ],
    "ftn-phone-sheet": [
      makeNotice("ftn-phone-sheet", "99999999-9999-4999-8999-999999999999", {
        agentId: NIKO_ID,
        failureClass: "ProviderConnectionError",
        canRetry: true,
        providerName: "Claude",
      }),
      makeNotice("ftn-phone-sheet", "99999999-9999-4999-8999-99999999999a", {
        agentId: BRAM_ID,
        failureClass: "quota_exhausted",
        resetsAt: in3h,
        canRetry: false,
        canManage: false,
        providerName: "OpenAI",
        createdAt: new Date(now - 30_000).toISOString(),
      }),
    ],
  };
}

function prime() {
  const now = Date.now();
  useServerStore.setState({ servers: [SERVER], current: SERVER } as never);
  setServerFeatureFlagForTests(SERVER.id, FAILED_TURN_NOTICE_FEATURE_FLAG_KEY, true);
  useAppearanceStore.setState({ showLiveAgentActivityBar: true });
  useAgentStore.setState({
    agents: [
      { id: NIKO_ID, name: "niko", displayName: "Niko", avatarUrl: "pixel:robot", status: "active", runtime: "claude", machineId: "m-1" },
      { id: BRAM_ID, name: "bram", displayName: "Bram", avatarUrl: "pixel:owl", status: "inactive", runtime: "codex", machineId: "m-1" },
      { id: KIRBY_ID, name: "kirby", displayName: "Kirby", avatarUrl: "pixel:cat", status: "active", runtime: "claude", machineId: "m-1" },
    ],
  } as never);
  // Kirby is typing in the popover case so we show "2 agents couldn't reply · Kirby is typing…".
  useAgentTypingStore.setState({
    byChannel: {
      [CHANNEL]: [
        {
          agentId: KIRBY_ID,
          callId: "visual-ftn-typing",
          channelId: CHANNEL,
          parentMessageId: "ftn-popover",
          startedAt: now,
          deadline: now + 24 * 60 * 60_000,
        },
      ],
    },
  });
  useConversationFailedTurnStore.getState().clear();
  useConversationFailedTurnStore.getState().setRetrying(TURN_RETRYING, true);
  const fixtures = buildFixtures(now);
  const origGet = api.get.bind(api);
  api.get = (async (url: string, config?: { params?: Record<string, string> }) => {
    const path = url.split("?")[0];
    if (path === `/channels/${CHANNEL}/failed-turns`) {
      const root = config?.params?.parentMessageId ?? "";
      return { data: { failedTurns: fixtures[root] ?? [] } };
    }
    if (/^\/agents\/[^/]+\/failed-turns\/[^/]+\/detail$/.test(path)) {
      return { data: { rawDetail: "401 Unauthorized: OAuth session expired" } };
    }
    return origGet(url, config as never);
  }) as typeof api.get;
}

function ConversationPreview({
  label,
  parentMessageId,
  messageText,
  heightClass = "h-[116px]",
  widthClass = "w-[560px]",
}: {
  label?: string;
  parentMessageId: string;
  messageText: string;
  heightClass?: string;
  widthClass?: string;
}) {
  return (
    <div className={`flex flex-col gap-1 ${widthClass}`}>
      {label ? <Text.Mono size="meta">{label}</Text.Mono> : null}
      <div className={`relative flex ${heightClass} flex-col justify-end overflow-hidden rounded-panel border border-line-seam bg-layer-card`}>
        <div className="flex flex-col gap-1 px-5 text-body text-foreground">
          <p className="m-0">{messageText}</p>
          <AgentTypingListEnd channelId={CHANNEL} parentMessageId={parentMessageId} />
        </div>
        <AgentTypingLine channelId={CHANNEL} parentMessageId={parentMessageId} />
      </div>
    </div>
  );
}

function StatesGrid() {
  return (
    <div className="flex flex-col gap-3 bg-layer-canvas">
      <ConversationPreview
        label="Temporary failure · Retry"
        parentMessageId="ftn-retry"
        messageText="@Niko can you check the contrast of the new banner tokens?"
      />
      <ConversationPreview
        label="Temporary failure · Retrying…"
        parentMessageId="ftn-retrying"
        messageText="@Niko can you check the contrast of the new banner tokens?"
      />
      <ConversationPreview
        label="Manager-required (AuthError) · Manager view"
        parentMessageId="ftn-auth-manager"
        messageText="Summarise yesterday's review thread for me."
      />
      <ConversationPreview
        label="Manager-required (AuthError) · Others view"
        parentMessageId="ftn-auth-member"
        messageText="Summarise yesterday's review thread for me."
      />
      <ConversationPreview
        label="Outsider collapsed copy"
        parentMessageId="ftn-outsider"
        messageText="@Niko can you share the release checklist?"
      />
    </div>
  );
}

function PhoneWrapPreview() {
  return (
    <div className="w-[390px] bg-layer-canvas p-3">
      <ConversationPreview
        parentMessageId="ftn-phone-wrap"
        messageText="Last message stays completely clear above a wrapped two-line failed turn notice."
        heightClass="h-[156px]"
        widthClass="w-full"
      />
    </div>
  );
}

function PopoverPreview() {
  return (
    <div className="w-[560px] bg-layer-canvas pt-[220px]">
      <ConversationPreview
        parentMessageId="ftn-popover"
        messageText="@Niko @Bram split the release checklist and take a half each."
        heightClass="h-[140px]"
        widthClass="w-[560px]"
      />
    </div>
  );
}

function PhoneSheetPreview() {
  return (
    <div className="flex h-[680px] w-[390px] flex-col justify-end bg-layer-canvas p-3">
      <ConversationPreview
        parentMessageId="ftn-phone-sheet"
        messageText="@Niko @Bram split the release checklist and take a half each."
        heightClass="h-[140px]"
        widthClass="w-full"
      />
    </div>
  );
}

function ShowRetryToast({ kind }: { kind: "offline" | "rate_limit" }) {
  const { formatMessage } = useIntl();
  useEffect(() => {
    const title = formatMessage(
      {
        id: kind === "offline"
          ? "message.failedTurn.toast.computerOffline"
          : "message.failedTurn.toast.rateLimited",
      },
      { agent: "Niko" },
    );
    const id = showToast({ title, type: "error", timeout: 0 });
    return () => closeToast(id);
  }, [formatMessage, kind]);
  return null;
}

function ToastPreview({ kind }: { kind: "offline" | "rate_limit" }) {
  return (
    <LocalizedToastProvider>
      <div className="h-[220px] w-[520px] bg-layer-canvas">
        <ShowRetryToast kind={kind} />
      </div>
    </LocalizedToastProvider>
  );
}

function surfaceOf(caseId: FailedTurnNoticeCaseId): ReactNode {
  const base = caseId.replace("components.failed-turn-notice.", "").replace(/\.dark$/, "");
  switch (base) {
    case "states": return <StatesGrid />;
    case "phone-wrap": return <PhoneWrapPreview />;
    case "popover": return <PopoverPreview />;
    case "phone-sheet": return <PhoneSheetPreview />;
    case "toast-offline": return <ToastPreview kind="offline" />;
    case "toast-rate-limit": return <ToastPreview kind="rate_limit" />;
    default: return null;
  }
}

export function FailedTurnNoticeCase({ caseId }: { caseId: FailedTurnNoticeCaseId }) {
  useMemo(() => prime(), []);
  const fullBleed = caseId.includes("phone") || caseId.includes("toast");
  return (
    <main className={`min-h-dvh bg-layer-canvas font-display text-foreground ${fullBleed ? "p-0" : "p-6"}`}>
      <div data-visual-case={caseId} className="inline-block bg-layer-canvas">
        {surfaceOf(caseId)}
      </div>
    </main>
  );
}
