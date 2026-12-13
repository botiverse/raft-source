import MessageSelectionShortcut from "../src/components/message/MessageSelectionShortcut";
import { useTaskStore } from "../src/store/taskStore";
import { WORKSPACE_ARTIFACTS_FEATURE_FLAG_KEY } from "@botiverse/raft-shared";
import { setArtifactSourceForTests } from "../src/apps/artifacts/artifactSource";
import { fakeArtifactSource } from "../src/apps/artifacts/fakeArtifactSource";
import { setServerFeatureFlagForTests } from "../src/store/serverFeatureFlags";
import { useState } from "react";
import type { ResolvedInlineQuotesMap } from "@botiverse/raft-shared";
import { QuoteChipLeadingContext } from "../src/components/message/quoteChipModel";
import type { QuoteChipLeading } from "../src/components/message/quoteChipModel";
import { MessageInput } from "../src/features/composer/MessageInput";
import { rememberComposerQuoteMeta } from "../src/features/composer/composerQuoteStore";
import { useMessageStore } from "../src/store/messageStore";
import type { Message } from "../src/store/messageStore";
import { primeVisualStores, VISUAL_CHANNEL_ID } from "./VisualTestingCases";
// VisualTestingCases imports this file, so its constants are read at render time, never at module load.
import { VisualMessageRow } from "./VisualMessageRow";

// Quote Reply v1, quotes as chips (product owner cindyz, design direction 2):
// the composer with three quotes, one at the top and two between paragraphs
// (Quote Reply v1 interleaving), and the sent message with the same quotes.
//
// desktop: the composer and the message at 720px, chips hug their content up
// to 360px. phone: 390 viewport (374 box), every chip takes the full width so
// the × line up. `?leading=none` renders the chips without the author's avatar
// (the variant the product owner compares against).

const COMPOSER_DESKTOP = "components.thread.composer.quote-chips.desktop";
const COMPOSER_PHONE = "components.thread.composer.quote-chips.phone";
const MESSAGE_DESKTOP = "components.message.quote-chips.desktop";
const MESSAGE_PHONE = "components.message.quote-chips.phone";
export const QUOTE_CHIPS_CASE_IDS = [COMPOSER_DESKTOP, COMPOSER_PHONE, MESSAGE_DESKTOP, MESSAGE_PHONE] as const;
type CaseId = (typeof QUOTE_CHIPS_CASE_IDS)[number];

const QUOTED = [
  {
    messageId: "c1d2e3f4-1111-4222-8333-1234567890ab",
    senderType: "agent" as const,
    senderId: "agent-cindy",
    senderName: "Cindy",
    content: "The new part is the third section at the bottom, Members' accounts. It lists every account an agent has used and when.",
    excerpt: "The new part is the third section at the bottom, Members' accounts. It lists every account an agent has used and when.",
    isPartial: false,
    createdAt: "2026-11-20T10:42:00.000Z",
  },
  {
    messageId: "a7b8c9d0-2222-4333-8444-1234567890cd",
    senderType: "user" as const,
    senderId: "visual-user",
    senderName: "artin",
    content: "From the admin side: an admin can revoke one account without removing the member, which is what support asked for twice last month.",
    excerpt: "an admin can revoke one account without removing the member",
    isPartial: true,
    createdAt: "2026-11-20T10:47:00.000Z",
  },
  {
    messageId: "e5f6a7b8-3333-4444-8555-1234567890ef",
    senderType: "agent" as const,
    senderId: "agent-product-ux",
    senderName: "Product UX Designer",
    content: "One caveat on the table: last used is per computer, not per agent, so two agents on one computer share it.",
    excerpt: "last used is per computer, not per agent",
    isPartial: true,
    createdAt: "2026-11-20T10:51:00.000Z",
  },
];

function quoteMarkdown(index: number): string {
  const q = QUOTED[index]!;
  return `> ${q.excerpt}\n> msg=${q.messageId.slice(0, 8)}`;
}

const DRAFT = [
  quoteMarkdown(0),
  "",
  "Agree it belongs in Members, not in Settings.",
  "",
  quoteMarkdown(1),
  "",
  quoteMarkdown(2),
  "",
  "Both of these point at the same gap: we never show which computer an agent last ran on. Can we add that column before this ships?",
].join("\n");

const RESOLVED: ResolvedInlineQuotesMap = Object.fromEntries(
  QUOTED.map((q, i) => [
    String(i),
    {
      messageId: q.messageId,
      shortId: q.messageId.slice(0, 8),
      author: { type: q.senderType, name: q.senderName },
      createdAt: q.createdAt,
      isPartial: q.isPartial,
    },
  ]),
);

function sentMessage(): Message {
  return {
    id: "msg-quote-chips-sent",
    channelId: VISUAL_CHANNEL_ID,
    senderType: "user",
    senderId: "visual-user",
    senderName: "artin",
    content: DRAFT,
    createdAt: "2026-11-20T11:08:00.000Z",
    resolvedQuotes: RESOLVED,
  } as Message;
}

function primeQuoteChipStores() {
  primeVisualStores({
    id: COMPOSER_DESKTOP,
    visualCaseAttr: COMPOSER_DESKTOP,
    draft: DRAFT,
    placeholder: "Message #design",
  });
  const quotedMessages = QUOTED.map((q) => ({
    id: q.messageId,
    channelId: VISUAL_CHANNEL_ID,
    senderType: q.senderType,
    senderId: q.senderId,
    senderName: q.senderName,
    content: q.content,
    createdAt: q.createdAt,
  }) as Message);
  useMessageStore.setState({
    channelMessages: { [VISUAL_CHANNEL_ID]: quotedMessages },
  });
  for (const q of QUOTED) {
    rememberComposerQuoteMeta({
      messageId: q.messageId,
      authorName: q.senderName,
      authorType: q.senderType,
      excerpt: q.excerpt,
      isPartial: q.isPartial,
      createdAt: q.createdAt,
    });
  }
  return true;
}

const WIDTH: Record<CaseId, number> = {
  [COMPOSER_DESKTOP]: 720,
  [COMPOSER_PHONE]: 374,
  [MESSAGE_DESKTOP]: 720,
  [MESSAGE_PHONE]: 374,
};

function requestedLeading(): QuoteChipLeading {
  return new URLSearchParams(window.location.search).get("leading") === "none" ? "none" : "avatar";
}

const ARTIFACT_URL = "https://app.raft.build/artifacts/pt_fake-launch-plan";

export function SelectionRefsCase() {
  const [fixture] = useState(() => {
    primeVisualStores({ id: COMPOSER_DESKTOP, visualCaseAttr: COMPOSER_DESKTOP, draft: "", placeholder: "Reply" });
    setServerFeatureFlagForTests("visual-server", WORKSPACE_ARTIFACTS_FEATURE_FLAG_KEY, true);
    setArtifactSourceForTests(fakeArtifactSource);
    const message = { ...sentMessage(), id: QUOTED[0].messageId, resolvedQuotes: {},
      content: ["@Cindy", "#product", "#product:abcdef12", `[plan](${ARTIFACT_URL})`, "#41", ARTIFACT_URL]
        .map((ref) => `before  **bold** ${ref}  after`).join("\n\n"),
    };
    useTaskStore.setState({ tasks: [{
      id: "visual-task", taskNumber: 41, channelId: VISUAL_CHANNEL_ID, status: "done", title: "Synthetic task",
      messageId: message.id, createdByType: "user", createdById: message.senderId,
      createdAt: message.createdAt, updatedAt: message.createdAt,
    }] });
    return { message };
  });
  const draft = useMessageStore((state) => state.drafts[VISUAL_CHANNEL_ID]);
  return (
    <>
      <VisualMessageRow fixture={fixture} />
      <MessageInput channelId={VISUAL_CHANNEL_ID} channelName="design" />
      <MessageSelectionShortcut />
      <output hidden data-testid="selection-quote-draft">{draft}</output>
    </>
  );
}

export function QuoteChipsCase({ caseId }: { caseId: CaseId }) {
  const [ready] = useState(primeQuoteChipStores);
  const [sentFixture] = useState(() => ({ message: sentMessage(), hideThreadActions: true }));
  if (!ready) return null;
  const isComposer = caseId === COMPOSER_DESKTOP || caseId === COMPOSER_PHONE;
  return (
    <QuoteChipLeadingContext.Provider value={requestedLeading()}>
      <main className="min-h-screen bg-layer-canvas p-2 font-display text-foreground">
        <div data-visual-case={caseId} className="p-2" style={{ width: WIDTH[caseId] }}>
          {isComposer ? (
            <MessageInput
              channelId={VISUAL_CHANNEL_ID}
              channelName="design"
              placeholder="Message #design"
            />
          ) : (
            <VisualMessageRow fixture={sentFixture} />
          )}
        </div>
      </main>
    </QuoteChipLeadingContext.Provider>
  );
}
