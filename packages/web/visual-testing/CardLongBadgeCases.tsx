import { useState } from "react";
import type { ReactNode } from "react";
import { applyMessageCardActions, asServerId, buildActionCardPresentation, buildActionCardSpec, parseMessageCard } from "@botiverse/raft-shared";
import type { ActionCardMetadata, StoredActionCardAction } from "@botiverse/raft-shared";
import { ActionCard } from "../src/components/actions/ActionCard";
import { AppLinkBlockCard } from "../src/components/message/AppLinkBlockCard";
import { MessageCardBody } from "../src/components/message/MessageCardBody";
import { parseMessageCardReadAnswer } from "../src/components/message/linkCardRead";
import { readMessageCard } from "../src/components/message/messageCardRead";
import type { AppLinkBlockResult } from "../src/components/message/useMessageLinkCards";
import { useAgentStore } from "../src/store/agentStore";
import { useAuthStore } from "../src/store/authStore";
import { useChannelStore } from "../src/store/channelStore";
import { useMessageStore } from "../src/store/messageStore";
import { useServerStore } from "../src/store/serverStore";

// Cards with a long state badge (Kirby, UI audit #710 group D): the badge the
// card message, the action card and the App link card share (CardBadge) is on
// one line with other details or a button; a text that runs out of room
// shrinks (ellipsis, the full text in its tooltip), a button never shrinks or
// wraps. From top:
//   1. an action card whose row holds a long badge and an Open button
//   2. an App link card whose details row holds a long badge, a text and a time
//   3. a card message whose row holds a long badge and a time, and whose
//      acting buttons wait on an App the viewer turned off, with a long name:
//      "You turned off {App}." then Allow {App}, an action on that state
// Narrow (390px) and wide (1280px) twins.

export const CARD_LONG_BADGE_CASE_IDS = [
  "components.cards.long-badge-and-allow.narrow",
  "components.cards.long-badge-and-allow.wide",
] as const;

// Each at the schemas' limit for a badge: 60 characters.
const LONG_BADGE = "Waiting for the release managers' second approval to go on";
const LONG_APP_NAME = "Vault Secrets Manager for the Botiverse production workspace";

const SERVER_ID = asServerId("0b1c2d3e-4f50-4617-8293-a4b5c6d7e8f9");
const CHANNEL_ID = "visual-long-badge-channel";
const VIEWER_ID = "visual-long-badge-viewer";
const MESSAGE_ID = "visual-long-badge-action-card";

// 1. An action card: its own create-channel body with a row of a long badge and an Open button on top.
const CHANNEL_CREATE_ACTION = {
  type: "channel:create", name: "launch-week", description: "Launch week", visibility: "private",
} as StoredActionCardAction;

function actionCardMetadata(): ActionCardMetadata {
  const card = buildActionCardSpec(CHANNEL_CREATE_ACTION, {}) as { spec: { root: string; elements: Record<string, { children?: string[] }> } };
  const root = card.spec.elements[card.spec.root]!;
  const spec = {
    root: card.spec.root,
    elements: {
      ...card.spec.elements,
      [card.spec.root]: { ...root, children: ["longBadgeRow", ...(root.children ?? [])] },
      longBadgeRow: { type: "Stack", props: { direction: "row", wrap: false }, children: ["longBadge", "longBadgeOpen"] },
      longBadge: { type: "Badge", props: { text: LONG_BADGE, tone: "warning" } },
      longBadgeOpen: { type: "Button", props: { label: { key: "actionCard.visual.open", text: { en: "Open" } }, emphasis: "secondary", action: { kind: "navigate", url: "https://deploy.example.test/releases/1.20.1" } } },
    },
  };
  return {
    kind: "action-card",
    state: "prepared",
    sourceServerId: SERVER_ID,
    confirmationVersion: 1,
    action: CHANNEL_CREATE_ACTION,
    presentation: { ...buildActionCardPresentation(CHANNEL_CREATE_ACTION), card: { ...card, spec } as never },
  };
}

// 2. An App link card: a details row with a long badge in the App's colour, a text and a time.
const ORIGIN = "https://deploy.example.test";
const RELEASE = `${ORIGIN}/releases/1.20.1`;
const LINK_CARD: AppLinkBlockResult = {
  kind: "card",
  url: RELEASE,
  app: { name: "Deploy", icon: null },
  title: "Release 1.20.1 to production",
  cardV2: {
    root: "root",
    elements: {
      root: { type: "Stack", props: { direction: "column", wrap: false }, children: ["details", "actions"] },
      details: { type: "Stack", props: { direction: "row", wrap: false }, children: ["state", "by", "at"] },
      state: { type: "Badge", props: { text: LONG_BADGE, tone: "warning", color: "#b45309" } },
      by: { type: "Text", props: { text: "Ava", tone: "muted", mono: false } },
      at: { type: "RelativeTime", props: { at: "2026-11-30T09:12:00.000Z" } },
      actions: { type: "Stack", props: { direction: "row", wrap: false }, children: ["open"] },
      open: { type: "Button", props: { label: "Open release", variant: "default", action: { kind: "navigate", url: RELEASE } } },
    },
  },
  view: { key: `block:${RELEASE}`, messageId: "visual-long-badge-link", reread: async () => ({ kind: "unshown" as const }), beginExecute: () => {} },
} as AppLinkBlockResult;

// 3. A card message with acting buttons whose App the viewer turned off, with a long name.
const APPROVE_URL = "https://vault.example.test/requests/42";
function messageCard() {
  const parsed = parseMessageCard({
    version: 1,
    root: "root",
    elements: {
      root: { type: "Stack", props: {}, children: ["title", "meta", "row"] },
      title: { type: "Text", props: { text: "Atlas asks to use the Stripe key" } },
      meta: { type: "Stack", props: { direction: "row" }, children: ["state", "at"] },
      state: { type: "Badge", props: { text: LONG_BADGE, tone: "warning" } },
      at: { type: "RelativeTime", props: { at: "2026-11-30T09:12:00.000Z" } },
      row: { type: "Stack", props: { direction: "row" }, children: ["approve"] },
      approve: { type: "Button", props: { label: "Approve", action: { kind: "navigate", url: APPROVE_URL } } },
    },
  });
  if (!parsed.ok) throw new Error("visual case: the card message does not parse");
  const applied = applyMessageCardActions(parsed.card, { approve: { kind: "execute", action_id: "approve", confirm: "prepare" } });
  if (!applied.ok) throw new Error("visual case: the card message's actions do not apply");
  const read = readMessageCard({ kind: "message-card", card: applied.card, revision: 3, updatedAt: "2026-11-30T09:12:00.000Z", actions: applied.actions, for: VIEWER_ID });
  if (!read?.acting) throw new Error("visual case: the web can't read the card message");
  const answer = parseMessageCardReadAnswer({ items: [], prompts: [], message_card: { card_revision: "3", actions: [], consent: "declined", app: { id: "app-vault", name: LONG_APP_NAME, icon: null } } });
  if (!answer) throw new Error("visual case: the card message's answer does not parse");
  const view = { key: "visual-long-badge|message-card", messageId: "visual-long-badge-message-card", reread: async () => ({ kind: "failed" as const }), beginExecute: () => {} };
  return { read, actions: { acting: read.acting, answer, readAt: 0, loading: false, view, retry: () => {} } };
}

function prime(metadata: ActionCardMetadata) {
  useAuthStore.setState({ user: { id: VIEWER_ID, name: "ava", displayName: "Ava" } } as never);
  useServerStore.setState({ current: { id: SERVER_ID, slug: "acme", name: "Acme", role: "owner", plan: "pro" }, members: [] } as never);
  useAgentStore.setState({ agents: [] } as never);
  useChannelStore.setState({
    channels: [{ id: CHANNEL_ID, serverId: SERVER_ID, name: "general", type: "channel", joined: true, archivedAt: null }],
    dmChannels: [],
  } as never);
  useMessageStore.setState({
    currentChannelId: CHANNEL_ID,
    channelMessages: { [CHANNEL_ID]: [{ id: MESSAGE_ID, channelId: CHANNEL_ID, actionMetadata: metadata }] },
    messages: [{ id: MESSAGE_ID, channelId: CHANNEL_ID, actionMetadata: metadata }],
  } as never);
}

function Sender({ name, children }: { name: string; children: ReactNode }) {
  return (
    <div className="flex min-w-0 gap-3">
      <div className="size-9 shrink-0 rounded-full bg-fill-muted" aria-hidden="true" />
      <div className="min-w-0 flex-1">
        <div className="text-sm font-semibold">{name}</div>
        {children}
      </div>
    </div>
  );
}

export function CardLongBadgeCase({ caseId }: { caseId: string }) {
  const [fixture] = useState(() => {
    const metadata = actionCardMetadata();
    prime(metadata);
    return { metadata, message: messageCard() };
  });
  return (
    <main className="min-h-screen bg-layer-canvas font-display text-foreground">
      <section data-visual-case={caseId} className="flex w-full max-w-[640px] flex-col gap-4 p-4">
        <Sender name="Scout">
          <ActionCard messageId={MESSAGE_ID} metadata={fixture.metadata} channelId={CHANNEL_ID} />
        </Sender>
        <Sender name="Ava">
          <AppLinkBlockCard result={LINK_CARD} />
        </Sender>
        <Sender name="Vault">
          <MessageCardBody read={fixture.message.read} actions={fixture.message.actions} />
        </Sender>
      </section>
    </main>
  );
}
