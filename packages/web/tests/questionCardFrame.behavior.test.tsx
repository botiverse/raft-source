import assert from "node:assert/strict";
import "./helpers/domSetup";
import { act, cleanup, fireEvent, render, waitFor, within } from "@testing-library/react";
import type { AxiosAdapter, InternalAxiosRequestConfig } from "axios";
import { MemoryRouter } from "react-router-dom";
import { buildActionCardPresentation, buildActionCardSpec, buildQuestionAskCard } from "@botiverse/raft-shared";
import type { ActionCardMetadata, ActionCardResult, PreparedRequestAction, QuestionAskAction, StoredChannelInviteExternalAction } from "@botiverse/raft-shared";
import { resetActionCardShownForTest } from "../src/analytics/actionCards";
import api from "../src/api/client";
import LocalizedToastProvider from "../src/components/LocalizedToastProvider";
import { ActionCard } from "../src/components/actions/ActionCard";
import { QUESTION_SUBMIT_UNDO_MS } from "../src/components/actions/questionSubmitUndo";
import { useAgentStore } from "../src/store/agentStore";
import { useAuthStore } from "../src/store/authStore";
import { useProfileStore } from "../src/store/profileStore";
import { useChannelStore } from "../src/store/channelStore";
import { resetServerFeatureFlagsForTests, resolveServerFeatureFlagsForTests } from "../src/store/serverFeatureFlags";
import { useServerStore } from "../src/store/serverStore";
import type { Server, ServerMember } from "../src/store/serverStore";
import { TestIntlProvider } from "./helpers/intl";

// A question card is its question (raft-design questions.md, B · The card;
// cards-in-messages.md, The record line): its title is the question (several:
// "Scout has 2 questions"), no head icon and no For row; under the title, who
// asks the viewer or whom it waits for, and the time left. Answered, it folds
// to the server's record line ("Mei Lin answered Tue 10:00", no ✓ or arrow),
// its time as the header's meta; open, each answer in a line, the option
// chosen in bold (the person's name plain), their own words after "wrote:"
// in plain weight, then "Answered · <time>" (no time under the title, open).
// The reason is one grey note line under the title, with no quote rule.
const channelId = "channel-1";
const messageId = "message-1";
const SERVER_ID = "server-1";
const MEI = "11111111-1111-4111-8111-111111111111";
const ADA = "22222222-2222-4222-8222-222222222222";
const AGENT = "33333333-3333-4333-8333-333333333333";
const HOUR = 60 * 60 * 1000;

function member(userId: string, name: string, displayName: string): ServerMember {
  return { userId, name, displayName, role: "member", email: null, description: null, avatarUrl: null, joinedAt: "2026-01-01T00:00:00Z" };
}

const WINDOW = { id: "window", kind: "single", required: true, text: "Which window?", options: [{ value: "tue", label: "Tue 10:00" }, { value: "wed", label: "Wed 15:00" }] } as const;
const NOTES = { id: "notes", kind: "text", required: false, text: "Anything else?" } as const;

function action(questions: QuestionAskAction["questions"], expiresAt: string): QuestionAskAction {
  return { type: "question:ask", addressee: { kind: "user", userId: MEI, handle: "mei" }, reason: "Before I schedule it.", expiresInMinutes: 10_080, expiresAt, questions };
}

function cardMetadata(asked: QuestionAskAction, overrides: Partial<ActionCardMetadata> = {}): ActionCardMetadata {
  const result = overrides.result ?? null;
  return {
    kind: "action-card",
    sourceServerId: SERVER_ID as ActionCardMetadata["sourceServerId"],
    state: "prepared",
    confirmationVersion: 1,
    requesterAgentId: AGENT,
    action: asked,
    expiresAt: asked.expiresAt,
    presentation: { ...buildActionCardPresentation(asked), card: buildQuestionAskCard(asked, { requesterAgentId: AGENT, names: { agents: { [AGENT]: "scout" } }, result }) as never },
    ...overrides,
  };
}

function answered(asked: QuestionAskAction, answers: Extract<ActionCardResult, { kind: "question-answers" }>["answers"]): ActionCardMetadata {
  const result: ActionCardResult = { kind: "question-answers", ref: null, answeredBy: { userId: MEI, handle: "mei" }, answeredAt: "2026-11-23T09:44:00.000Z", answers };
  return cardMetadata(asked, { state: "executed", executedAt: "2026-11-23T09:44:00.000Z", executedByUserId: MEI, executedByUserName: "Mei Lin", result });
}

function seed(viewerId: string) {
  useAuthStore.setState({ user: { id: viewerId } } as never);
  useAgentStore.setState({ agents: [{ id: AGENT, name: "scout", displayName: "Scout" }] } as never);
  useChannelStore.setState({ channels: [{ id: channelId, name: "general", type: "channel", joined: true, archivedAt: null }], dmChannels: [] } as never);
  useServerStore.setState({
    current: { id: SERVER_ID, slug: "acme", name: "Acme", plan: "pro", role: "member", ownerId: ADA } as Server,
    members: [member(MEI, "mei", "Mei Lin"), member(ADA, "ada", "Ada")],
    loadMembers: async () => {},
  });
  resolveServerFeatureFlagsForTests(SERVER_ID);
}

function renderCard(metadata: ActionCardMetadata) {
  return render(
    <TestIntlProvider>
      <LocalizedToastProvider>
        <MemoryRouter initialEntries={["/s/acme/c/general"]}>
          <ActionCard messageId={messageId} metadata={metadata} channelId={channelId} />
        </MemoryRouter>
      </LocalizedToastProvider>
    </TestIntlProvider>,
  );
}

const text = (container: HTMLElement, selector: string) => container.querySelector(selector)?.textContent ?? null;
const statusWord = (container: HTMLElement) => text(container, '[data-slot="message-embed-header"] [data-slot="badge"]');

/**
 * A card that waits on Mei, read by someone else (#proj-raft-ui:#338): the header's status is the one word
 * Waiting and names no one; the action row holds only its note, "Waiting on Mei Lin to answer", and her
 * name opens her profile, as a card's names do.
 */
function assertWaitingOnMei(view: ReturnType<typeof render>) {
  assert.equal(statusWord(view.container), "Waiting");
  assert.doesNotMatch(text(view.container, '[data-slot="message-embed-header"]') ?? "", /Mei Lin/, "the header names no one");
  const row = view.container.querySelector<HTMLElement>("[data-action-card-waiting-on]");
  assert.ok(row?.matches('[data-slot="message-action-card-actions"]'), "the card's action row");
  assert.equal(row.querySelector('[data-slot="message-action-card-actions-note"]')?.textContent, "Waiting on Mei Lin to answer");
  assert.equal(row.querySelectorAll("button").length, 0, "only the note");
  const opened: [string, string][] = [];
  const openProfile = useProfileStore.getState().openProfile;
  useProfileStore.setState({ openProfile: ((type: string, id: string) => { opened.push([type, id]); }) as typeof openProfile });
  try {
    fireEvent.click(within(row).getByRole("link", { name: "Mei Lin" }));
  } finally {
    useProfileStore.setState({ openProfile });
  }
  assert.deepEqual(opened, [["human", MEI]], "her name opens her profile");
}
const inAWeek = () => new Date(Date.now() + 7 * 24 * HOUR).toISOString();

const initialAuthState = useAuthStore.getState();

afterEach(() => {
  cleanup();
  useAuthStore.setState(initialAuthState, true);
  useAgentStore.setState({ agents: [] } as never);
  useChannelStore.setState({ channels: [], dmChannels: [] } as never);
  useServerStore.setState(useServerStore.getInitialState(), true);
  resetServerFeatureFlagsForTests();
});

test("an open question: titled by the question, no head icon and no For row; who asks the viewer, or whom it waits for, and the time left", () => {
  seed(MEI);
  const asked = renderCard(cardMetadata(action([WINDOW], inAWeek())));
  assert.equal(text(asked.container, "[data-action-card-title]"), "Which window?");
  assert.ok(asked.container.querySelector("[data-action-card-icon]") === null, "no head icon");
  assert.ok(!(asked.container.textContent ?? "").includes("For"), "no For row");
  // The reason: one grey note line, with no Reason label and no quote rule: the question's own description, not a
  // quotation (#triage:#722), so not the card's hint slot, which draws a quote bar.
  const reason = asked.container.querySelector("[data-action-card-question-reason]");
  assert.ok(reason !== null);
  assert.equal(reason.textContent, "Before I schedule it.");
  assert.equal(reason.getAttribute("data-slot"), "text-sans");
  assert.ok(reason.closest("[data-slot=message-action-card-hint]") === null, "no quote rule");
  assert.ok(asked.container.querySelector("[data-action-card-hint-label], [data-action-card-hint]") === null, "not the older Reason block");
  assert.equal(text(asked.container, "[data-action-card-status-line]"), "Scout is asking you7 days left");
  // The question is the title: its options' own label is for assistive tech only.
  const label = asked.container.querySelector('[data-action-card-form-field="window"] [id$="-label"]');
  assert.ok(label !== null);
  assert.match(label.className, /\bsr-only\b/);
  asked.unmount();

  seed(ADA);
  const other = renderCard(cardMetadata(action([WINDOW], new Date(Date.now() + 5 * HOUR + 60_000).toISOString())));
  assert.equal(text(other.container, "[data-action-card-status-line]"), "5 hours left");
  other.unmount();

  // Several questions: "Scout has 2 questions".
  seed(MEI);
  const many = renderCard(cardMetadata(action([WINDOW, NOTES], new Date(Date.now() + 20 * 60_000).toISOString())));
  assert.equal(text(many.container, "[data-action-card-title]"), "Scout has 2 questions");
  assert.equal(text(many.container, "[data-action-card-status-line]"), "Scout is asking youLess than an hour left");
  many.unmount();

  // An agent this viewer's store lacks (another server's, in a shared channel): the name the card carries.
  useAgentStore.setState({ agents: [] } as never);
  const joint = renderCard(cardMetadata(action([WINDOW], inAWeek())));
  assert.match(text(joint.container, "[data-action-card-status-line]") ?? "", /^scout is asking you/);
  joint.unmount();

  // An optional lone question: the title says it, so its label is for assistive tech only too.
  seed(MEI);
  const optional = renderCard(cardMetadata(action([{ ...WINDOW, required: false }], inAWeek())));
  assert.match(optional.container.querySelector('[data-action-card-form-field="window"] [id$="-label"]')!.className, /\bsr-only\b/);
});

// Soft expiry (#triage:#763): past its expiresAt a question card still `prepared` says Expired in its header and
// that it can still be answered, and keeps its form; its agent was told, and an answer still reaches it.
test("a question past its time is Expired but still answerable: its form stays, and the line says the agent gets the answer", () => {
  seed(MEI);
  const past = new Date(Date.now() - HOUR).toISOString();
  const asked = { ...action([WINDOW], past), expiresInMinutes: 1440 };
  const mine = renderCard(cardMetadata(asked));
  assert.equal(statusWord(mine.container), "Expired");
  assert.equal(text(mine.container, "[data-action-card-status-line]"), "Scout is asking youNo answer within 1 day. It can still be answered, and Scout will get the answer.");
  assert.ok(mine.container.querySelector('[data-action-card-form-field="window"]') !== null, "the question is still asked inline");
  assert.ok(mine.container.querySelector('[data-action-card-form-field="window"] input:not([disabled]), [data-action-card-form-field="window"] button:not([disabled])') !== null, "and can be answered");
  mine.unmount();

  // Read by someone else: Expired, the action row still says whom it waits on, and the same line.
  seed(ADA);
  const other = renderCard(cardMetadata(asked));
  assert.equal(statusWord(other.container), "Expired");
  assert.equal(other.container.querySelector("[data-action-card-waiting-on] [data-slot=\"message-action-card-actions-note\"]")?.textContent, "Waiting on Mei Lin to answer");
  assert.equal(text(other.container, "[data-action-card-past-deadline]"), "No answer within 1 day. It can still be answered, and Scout will get the answer.");
  other.unmount();

  // Stored expired (before soft expiry): ended, as before.
  seed(MEI);
  const ended = renderCard(cardMetadata(asked, { state: "expired" }));
  assert.equal(statusWord(ended.container), "Expired");
  assert.ok(ended.container.querySelector("[data-action-card-past-deadline]") === null, "no still-answerable line");
  assert.match(text(ended.container, "[data-action-card-status-line]") ?? "", /didn't answer within 1 day/);
});

// cards-in-messages.md, Phases: a card someone else must act on says Waiting,
// in a neutral tone, and its action row says whom it waits on (display name,
// no @); it stays open, with no buttons, and its options show as its content,
// disabled. Any other reason the reader can't act still reads View only and folds.
test("a question asked of someone else: Waiting, and whom in the action row, open, no buttons; another blocked reason: View only, folded", () => {
  seed(ADA);
  const other = renderCard(cardMetadata(action([WINDOW], inAWeek())));
  assertWaitingOnMei(other);
  assert.ok(other.queryByText("View only") === null);
  assert.equal(text(other.container, "[data-action-card-status-line]"), "7 days left");
  const toggle = other.getByRole("button", { name: "Show or hide details" });
  assert.equal(toggle.getAttribute("aria-expanded"), "true", "open");
  assert.deepEqual(other.getAllByRole("button").filter((button) => button !== toggle).map((button) => button.textContent), [], "no buttons");
  assert.equal(other.container.querySelectorAll('[data-slot="message-action-card-actions"]').length, 1, "one action row, the note's");
  const options = other.getAllByRole("radio");
  assert.ok(options.length >= 2 && other.getByText("Tue 10:00") && other.getByText("Wed 15:00"), "the options are its content");
  assert.ok(options.every((option) => option.hasAttribute("disabled") || option.getAttribute("aria-disabled") === "true"), "disabled");
  other.unmount();

  // Not a member of the card's channel: View only, folded.
  useChannelStore.setState({ channels: [{ id: channelId, name: "general", type: "channel", joined: false, archivedAt: null }], dmChannels: [] } as never);
  const outside = renderCard(cardMetadata(action([WINDOW], inAWeek())));
  assert.ok(outside.getByText("View only"));
  assert.ok(outside.queryByText(/^Waiting on/) === null);
  assert.ok(outside.container.querySelector("[data-action-card-waiting-on]") === null, "no waiting row");
  assert.equal(outside.getByRole("button", { name: "Show or hide details" }).getAttribute("aria-expanded"), "false", "folded");
});

test("a request card for someone else: Waiting, and whom in the action row, open, no Decide button; the person it is for gets it", () => {
  const request: PreparedRequestAction = {
    type: "request:prepare",
    operation: "channel:archive",
    route: "POST /api/channels/:id/archive",
    params: { id: channelId },
    body: {},
    permission: "archiveChannels",
    addressee: { kind: "user", userId: MEI, handle: "mei" },
    note: "Ops asked.",
    template: "channel.archive",
    summaryModel: { channel: { kind: "channel", id: channelId }, visibility: { kind: "text", text: "public" } },
    display: { title: "actionCard.field.channel", verb: "actionCard.assistantOwnerAction.form.confirm", fields: [{ label: "actionCard.field.channel", value: "channel" }] },
    digest: "08cc157dae0e49cd813d13b47f057c938ff4597e274f0e9bd0a9986529d2aba1",
    attempt: 1,
  };
  const metadata: ActionCardMetadata = {
    kind: "action-card",
    sourceServerId: SERVER_ID as ActionCardMetadata["sourceServerId"],
    state: "prepared",
    confirmationVersion: 1,
    requesterAgentId: AGENT,
    action: request,
    expiresAt: inAWeek(),
    presentation: { ...buildActionCardPresentation(request), card: buildActionCardSpec(request, { requesterAgentId: AGENT, names: { agents: { [AGENT]: "scout" } } }) as never },
  };
  const otherButtons = (view: ReturnType<typeof renderCard>) => {
    const toggle = view.queryByRole("button", { name: "Show or hide details" });
    return view.queryAllByRole("button").filter((button) => button !== toggle);
  };

  seed(ADA);
  const other = renderCard(metadata);
  assertWaitingOnMei(other);
  assert.ok(other.queryByText("View only") === null);
  assert.equal(other.getByRole("button", { name: "Show or hide details" }).getAttribute("aria-expanded"), "true", "open");
  assert.deepEqual(otherButtons(other).map((button) => button.textContent), [], "no Decide button");
  // The action row names Mei, so no line under the title says it again.
  assert.ok(other.container.querySelector("[data-action-card-status-line]") === null, "no status line");
  assert.ok(other.queryByText(/^Waiting for/) === null);
  other.unmount();

  // The person it is for: their Decide button, so the check above can see one.
  seed(MEI);
  const own = renderCard(metadata);
  assert.ok(own.queryByText(/^Waiting on/) === null);
  assert.equal(statusWord(own.container), null, "no status for the person it waits on");
  assert.ok(own.container.querySelector("[data-action-card-waiting-on]") === null, "no waiting row");
  assert.ok(otherButtons(own).length > 0, "the addressee's button");
});

test("an answered question of one: open, its one line once; with no time recorded, no empty line under the title", () => {
  seed(ADA);
  const one = renderCard({ ...answered(action([WINDOW], inAWeek()), { window: { kind: "choice", selected: ["tue"] } }), executedAt: null });
  fireEvent.click(one.container.querySelector<HTMLButtonElement>("button[aria-expanded]")!);
  assert.equal((one.container.textContent ?? "").split("Mei Lin answered Tue 10:00").length - 1, 1, "the answer once");
  assert.ok(one.container.querySelector("[data-action-card-status-line]") === null, "no empty description");
  assert.ok(one.container.querySelector("[data-action-card-question-answered-at]") === null, "no time line without a time");
});

test("an answered question folds to the server's record line, with no ✓ or arrow and its time as meta; open, a line per answer, the chosen option in bold", () => {
  seed(ADA);
  const one = renderCard(answered(action([WINDOW], inAWeek()), { window: { kind: "choice", selected: ["tue"] } }));
  const line = one.container.querySelector("[data-action-card-record-line]");
  assert.ok(line !== null, "the record line, folded");
  assert.equal(line.textContent, "Mei Lin answered Tue 10:00");
  const status = one.container.querySelector("[data-action-card-status-line]");
  assert.ok(status !== null);
  assert.ok(status.querySelector("svg") === null, "no ✓");
  assert.ok(!(status.textContent ?? "").includes("→"), "no arrow");
  const time = status.querySelector("time");
  assert.ok(time !== null, "its time");
  // Two lines at most, the time always shown after the last word: while it fits, in the text after a word joiner (no
  // break before it), its dot and digits unbroken. (Once it doesn't, the browser's layout floats it at the end of the
  // second line: the screenshots show that; jsdom measures nothing, so the line stays inline here.)
  const wrap = line.parentElement!;
  assert.match(wrap.className, /\bline-clamp-2\b/);
  assert.equal(wrap.getAttribute("data-action-card-record-layout"), "inline");
  const timeSlot = wrap.querySelector("[data-action-card-record-time]");
  assert.ok(timeSlot !== null && timeSlot.contains(time) && !line.contains(time), "the time after the words, not in them");
  assert.equal(timeSlot.previousSibling?.textContent, "\u2060");
  assert.match(time.className, /\bwhitespace-nowrap\b/);
  // The name plain, only the answer bold, folded too.
  assert.deepEqual([...line.querySelectorAll("[data-action-card-strong]")].map((node) => node.textContent), ["Tue 10:00"]);
  assert.ok(line.querySelector("[data-action-card-entity]") === null, "no name chip");
  // Open, one question: its answer, then "Answered · <time>" as the card's completion line; nothing under the title.
  fireEvent.click(one.container.querySelector<HTMLButtonElement>("button[aria-expanded]")!);
  assert.ok(one.container.querySelector("[data-action-card-status-line]") === null, "no time under the title, open");
  const oneAnsweredAt = one.container.querySelector("[data-action-card-question-answered-at]");
  assert.ok(oneAnsweredAt !== null && oneAnsweredAt.getAttribute("data-slot") === "message-action-card-completion", oneAnsweredAt?.outerHTML ?? "none");
  assert.match(oneAnsweredAt.textContent ?? "", /^Answered · /);
  one.unmount();

  const many = renderCard(answered(action([WINDOW, NOTES], inAWeek()), { window: { kind: "choice", selected: ["tue"] }, notes: { kind: "text", text: "Use the company card." } }));
  assert.equal(text(many.container, "[data-action-card-record-line]"), "Mei Lin answered Tue 10:00 +1");
  assert.deepEqual([...many.container.querySelectorAll("[data-action-card-record-line] [data-action-card-strong]")].map((node) => node.textContent), ["Tue 10:00"], "not the +1");
  fireEvent.click(many.container.querySelector<HTMLButtonElement>("button[aria-expanded]")!);
  assert.ok(many.container.querySelector("[data-action-card-record-line]") === null, "open: the lines say it");
  // Open: no time under the title (it read as when it was asked); "Answered <time>" closes the answers (#triage:#722).
  assert.ok(many.container.querySelector("[data-action-card-status-line]") === null, "no time under the title, open");
  const answeredAt = many.container.querySelector("[data-action-card-question-answered-at]");
  assert.ok(answeredAt !== null && /^Answered · /.test(answeredAt.textContent ?? "") && answeredAt.querySelector("time[datetime='2026-11-23T09:44:00.000Z']") !== null, answeredAt?.textContent ?? "none");
  const lastPair = [...many.container.querySelectorAll("[data-action-card-question-answer]")].at(-1)!;
  assert.ok((lastPair.compareDocumentPosition(answeredAt) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0, "after the answers");
  const body = many.container.textContent ?? "";
  assert.ok(body.includes("Which window?") && body.includes("Mei Lin answered Tue 10:00") && body.includes("Mei Lin wrote: Use the company card."), body);
  const strong = [...many.container.querySelectorAll("[data-action-card-strong]")].map((node) => node.textContent);
  assert.deepEqual(strong, ["Tue 10:00"], "the option chosen in bold; what they wrote plain");
  // Each question is its answer's label (the property label's tier), grouped with it: 4px within, 12px between.
  const labels = [...many.container.querySelectorAll("[data-action-card-question-label]")];
  assert.deepEqual(labels.map((node) => [node.textContent, node.getAttribute("data-slot")]), [["Which window?", "message-action-card-hint-label"], ["Anything else?", "message-action-card-hint-label"]]);
  const pairs = [...many.container.querySelectorAll("[data-action-card-question-answer]")];
  assert.equal(pairs.length, 2);
  assert.match(pairs[0]!.className, /\bgap-1\b/);
  assert.match(pairs[0]!.parentElement!.className, /\bgap-3\b/);
  // The person named as prose, not a chip: only the option stands out.
  assert.ok(many.container.querySelector("[data-action-card-entity='user']") === null, "no name chip in the answer lines");
});

// questions.md, B · The card (#proj-raft-ui:#341): a question's description is part of what is asked, so it
// shows on the card before anyone answers, for whoever reads it, once: under the title (one question) or
// under its row (several) when the card opens a sheet, under the question in the form the card itself
// draws when it is asked inline. Answered, the record keeps it with the answer: an approval's record says
// what was approved.
test("a question's description shows on the card before anyone answers, once: sheet or inline, one or several, to the person asked and anyone else; answered, kept with the answer", () => {
  const SHIP = "Approving tags v2.3.0 and deploys it to production at 18:00 UTC.";
  const WHY = "Anything you want me to watch during the deploy.";
  const UTC = "All times are UTC.";
  const times = (container: HTMLElement, words: string) => (container.textContent ?? "").split(words).length - 1;
  const answerButton = (container: HTMLElement) => [...container.querySelectorAll("button")].find((button) => /^Answer/.test(button.textContent ?? ""));
  const before = (a: Node, b: Node) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;

  // One question that opens a sheet (a written answer): under the title, over the Answer button.
  seed(MEI);
  const one = renderCard(cardMetadata(action([{ ...NOTES, required: true, description: SHIP }], inAWeek())));
  const shipped = [...one.container.querySelectorAll("[data-action-card-text]")].find((node) => node.textContent === SHIP);
  assert.ok(shipped, "its description, on the card");
  assert.equal(times(one.container, SHIP), 1);
  const button = answerButton(one.container);
  assert.ok(button && before(shipped, button), "before the Answer button");
  one.unmount();

  // Several: each under its own question's row.
  const many = renderCard(cardMetadata(action([{ ...WINDOW, description: UTC }, { ...NOTES, description: WHY }], inAWeek())));
  const rows = [...many.container.querySelectorAll("[data-action-card-field], [data-action-card-text]")].map((node) => node.textContent);
  assert.deepEqual(rows, ["Question 1Which window?", UTC, "Question 2Anything else?", WHY]);
  many.unmount();

  // Someone else reads the same card: the same descriptions.
  seed(ADA);
  const other = renderCard(cardMetadata(action([{ ...WINDOW, description: UTC }, { ...NOTES, description: WHY }], inAWeek())));
  assert.equal(times(other.container, UTC), 1);
  assert.equal(times(other.container, WHY), 1);
  other.unmount();

  // Inline: the form draws it under its question, and the body's row for it is gone (not twice).
  seed(MEI);
  const inline = renderCard(cardMetadata(action([{ ...WINDOW, description: UTC }], inAWeek())));
  assert.ok(inline.container.querySelector("[data-action-card-inline-form]"), "asked on the card");
  assert.equal(times(inline.container, UTC), 1, "once");
  assert.ok(inline.container.querySelector('[data-action-card-form-field="window"]')?.textContent?.includes(UTC), "in the form, under its question");
  inline.unmount();

  // Answered, several: each under its question's label, in the hint tier, over what was answered; once.
  seed(ADA);
  const done = renderCard(answered(action([{ ...WINDOW, description: UTC }, { ...NOTES, description: WHY }], inAWeek()), { window: { kind: "choice", selected: ["tue"] }, notes: { kind: "skipped" } }));
  fireEvent.click(done.container.querySelector<HTMLButtonElement>("button[aria-expanded]")!);
  const pairs = [...done.container.querySelectorAll("[data-action-card-question-answer]")];
  assert.deepEqual(pairs.map((pair) => [...pair.children].map((child) => child.textContent)), [
    ["Which window?", UTC, "Mei Lin answered Tue 10:00"],
    ["Anything else?", WHY, "Mei Lin didn't answer"],
  ]);
  const descriptions = [...done.container.querySelectorAll("[data-action-card-question-description]")];
  assert.deepEqual(descriptions.map((node) => node.textContent), [UTC, WHY], "drawn as descriptions, not answers");
  assert.ok(descriptions.every((node) => node.getAttribute("data-action-card-text") === null && /\btext-foreground-hint\b/.test(node.className)), "the hint tier");
  assert.equal(times(done.container, UTC) + times(done.container, WHY), 2, "once each");
  done.unmount();

  // Answered, one: under the title, over its answer.
  const doneOne = renderCard(answered(action([{ ...NOTES, required: true, description: SHIP }], inAWeek()), { notes: { kind: "text", text: "Ship it." } }));
  fireEvent.click(doneOne.container.querySelector<HTMLButtonElement>("button[aria-expanded]")!);
  assert.equal(times(doneOne.container, SHIP), 1);
  const described = [...doneOne.container.querySelectorAll("[data-action-card-text]")].find((node) => node.textContent === SHIP);
  const answerLine = [...doneOne.container.querySelectorAll("*")].find((node) => node.children.length === 0 && node.textContent === "Mei Lin wrote: Ship it.");
  assert.ok(described && answerLine && before(described, answerLine), "before what was answered");
});

test("a question's options are read in full, never cut at one line: on the card and in the answer sheet, an option's name and lines wrap (#triage:#812)", async () => {
  const LONG = "极简克制：未读小圆点 / 在读迷你进度圈+% / 已读打勾，列表其余部分保持干净，不加任何额外的标签和颜色";
  const wraps = (list: Element | null) => {
    assert.ok(list, "a choice list");
    // jsdom draws no CSS: this checks the classes reach raft-ui's slots (the visual cases
    // question-long-options-sheet-zh and -phone-zh show the wrap itself).
    assert.ok(list.querySelector("[data-slot='choice-list-label']"), "raft-ui still names the label slot");
    for (const slot of ["choice-list-label", "choice-list-description", "choice-list-meta"]) {
      for (const wrap of ["whitespace-normal", "wrap-anywhere"]) {
        assert.ok(list.className.split(" ").includes(`[&_[data-slot=${slot}]]:${wrap}`), `${slot}: ${wrap}`);
      }
    }
  };

  // On the card: the inline form's list.
  seed(MEI);
  const inline = renderCard(cardMetadata(action([WINDOW], inAWeek())));
  assert.ok(inline.container.querySelector("[data-action-card-inline-form]"), "asked on the card");
  wraps(inline.container.querySelector('[data-action-card-form-field="window"] [data-slot="choice-list"]'));
  inline.unmount();

  // In the sheet: several questions, the first with an option longer than a line, as in #triage:#812.
  const style = { id: "style", kind: "single", required: true, text: "Which style?", options: [{ value: "min", label: LONG }, { value: "plain", label: "Plain words" }] } as const;
  const sheet = renderCard(cardMetadata(action([style, WINDOW, NOTES], inAWeek())));
  fireEvent.click([...sheet.container.querySelectorAll("button")].find((button) => /^Answer/.test(button.textContent ?? ""))!);
  const form = await waitFor(() => {
    const opened = document.querySelector("[data-action-card-form]");
    assert.ok(opened, "the answer sheet");
    return opened;
  });
  const list = form.querySelector('[data-action-card-form-field="style"] [data-slot="choice-list"]');
  wraps(list);
  assert.ok(list?.textContent?.includes(LONG), "the whole option is given to the list (not shortened in the text)");
  sheet.unmount();
});

describe("from a peer server's view of a joint channel", () => {
  // A card in a joint channel runs on its target server (metadata.sourceServerId), whichever side it is viewed from.
  // The server lets a person viewing it from the other server operate it when they are also an eligible member of the
  // target server's side of the channel (actionCardsService assertActionCardWritableByUser). The web follows for the
  // card types it sends through the card's own routes and that take no server capability (a question card); a
  // non-member of the target server, and every other type, stay read-only from the peer view.

  const PEER_VIEW_HOST = "server-host";
  const PEER_VIEW_TARGET = "server-peer";
  const PEER_VIEW_JOINT = "44444444-4444-4444-8444-444444444444";

  const peerViewHostServer = { id: PEER_VIEW_HOST, slug: "acme", name: "Acme", plan: "pro", role: "member", ownerId: "owner-1", avatarUrl: null } as Server;
  const peerViewTargetServer = (role: Server["role"]) => ({ id: PEER_VIEW_TARGET, slug: "peer", name: "Peer Co", plan: "pro", role, ownerId: "owner-2", avatarUrl: null } as Server);

  function peerViewMember(userId: string, name: string, role: ServerMember["role"]): ServerMember {
    return { userId, name, displayName: name, role, email: null, description: null, avatarUrl: null, joinedAt: "2026-01-01T00:00:00Z" };
  }

  function peerViewQuestion(addressee: QuestionAskAction["addressee"] = { kind: "anyone" }): QuestionAskAction {
    return {
      type: "question:ask",
      addressee,
      reason: "Before I schedule it.",
      expiresInMinutes: 10_080,
      expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
      questions: [{ id: "window", kind: "single", required: true, text: "Which window?", options: [{ value: "tue", label: "Tue 10:00" }, { value: "wed", label: "Wed 15:00" }] }],
    } as QuestionAskAction;
  }

  /** A card the peer server's agent prepared: it runs on the peer server. */
  function peerViewQuestionCard(overrides: Partial<ActionCardMetadata> = {}, asked: QuestionAskAction = peerViewQuestion()): ActionCardMetadata {
    return {
      kind: "action-card",
      sourceServerId: PEER_VIEW_TARGET as ActionCardMetadata["sourceServerId"],
      targetServerName: "Peer Co",
      state: "prepared",
      confirmationVersion: 1,
      requesterAgentId: AGENT,
      action: asked,
      expiresAt: asked.expiresAt,
      presentation: { ...buildActionCardPresentation(asked), card: buildQuestionAskCard(asked, { requesterAgentId: AGENT, names: { agents: { [AGENT]: "scout" } }, result: null }) as never },
      ...overrides,
    };
  }

  function peerViewInviteCard(): ActionCardMetadata {
    const action: StoredChannelInviteExternalAction = { type: "channel:invite_external", channel: PEER_VIEW_JOINT, addresses: 2, draftHint: "Two reviewers." };
    return {
      kind: "action-card",
      sourceServerId: PEER_VIEW_TARGET as ActionCardMetadata["sourceServerId"],
      targetServerName: "Peer Co",
      state: "prepared",
      confirmationVersion: 1,
      requesterAgentId: AGENT,
      action,
      presentation: { ...buildActionCardPresentation(action), card: buildActionCardSpec(action, {}) as never },
    };
  }

  const peerViewJointServers = [
    { serverId: PEER_VIEW_HOST, serverName: "Acme", serverSlug: "acme", role: "host", status: "active" },
    { serverId: PEER_VIEW_TARGET, serverName: "Peer Co", serverSlug: "peer", role: "participant", status: "active" },
  ];

  /** Mei views the joint channel from the host server; `peerRole` is her role on the peer server (none: not a member). */
  function seedPeerView({ peerRole, currentRole = "member", joined = true, channel = {} }: {
    peerRole: Server["role"] | null;
    currentRole?: Server["role"];
    joined?: boolean;
    channel?: Record<string, unknown>;
  }) {
    useAuthStore.setState({ user: { id: MEI } } as never);
    useAgentStore.setState({ agents: [] } as never);
    useChannelStore.setState({
      channels: [{ id: PEER_VIEW_JOINT, serverId: PEER_VIEW_HOST, name: "launch", type: "joint", jointRole: "host", joined, archivedAt: null, jointServers: peerViewJointServers, ...channel }],
      dmChannels: [],
      channelActivity: {},
    } as never);
    const current = { ...peerViewHostServer, role: currentRole };
    useServerStore.setState({
      current,
      servers: peerRole ? [current, peerViewTargetServer(peerRole)] : [current],
      members: [peerViewMember(MEI, "Mei", currentRole), { ...peerViewMember(ADA, "Ada", "member"), displayName: "Ada Lovelace" }],
      loadMembers: async () => {},
    });
    resolveServerFeatureFlagsForTests(PEER_VIEW_HOST);
  }

  function renderPeerViewCard(metadata: ActionCardMetadata) {
    return render(
      <TestIntlProvider>
        <LocalizedToastProvider>
          <MemoryRouter initialEntries={["/s/acme/c/launch"]}>
            <ActionCard messageId={messageId} metadata={metadata} channelId={PEER_VIEW_JOINT} />
          </MemoryRouter>
        </LocalizedToastProvider>
      </TestIntlProvider>,
    );
  }

  const peerViewStatusLine = (container: HTMLElement) => container.querySelector("[data-action-card-status-line]")?.textContent ?? "";
  const peerViewRadios = (view: ReturnType<typeof render>) => view.getAllByRole("radio");
  const peerViewEnabled = (option: HTMLElement) => !option.hasAttribute("disabled") && option.getAttribute("aria-disabled") !== "true";

  const originalApiAdapter = api.defaults.adapter;

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    api.defaults.adapter = originalApiAdapter;
    useAuthStore.setState(useAuthStore.getInitialState(), true);
    useAgentStore.setState({ agents: [] } as never);
    useChannelStore.setState({ channels: [], dmChannels: [], channelActivity: {} } as never);
    useServerStore.setState(useServerStore.getInitialState(), true);
    resetServerFeatureFlagsForTests();
    resetActionCardShownForTest();
  });

  test("a member of both servers answers the peer server's question card from the host's view", () => {
    for (const peerRole of ["member", "admin", "owner"] as const) {
      seedPeerView({ peerRole });
      const view = renderPeerViewCard(peerViewQuestionCard());
      assert.ok(view.queryByText("View only") === null, `${peerRole}: not view only`);
      assert.doesNotMatch(view.container.textContent ?? "", /Only members of Peer Co|Switch to Peer Co/, peerRole);
      assert.ok(peerViewRadios(view).length >= 2 && peerViewRadios(view).every(peerViewEnabled), `${peerRole}: the options can be picked`);
      view.unmount();
    }
  });

  test("someone who is not a member of the target server stays read-only, told whose card it is", () => {
    seedPeerView({ peerRole: null, currentRole: "owner" });
    const view = renderPeerViewCard(peerViewQuestionCard());
    assert.ok(view.getByText("View only"));
    assert.match(view.container.textContent ?? "", /Only members of Peer Co can use this card\./);
    assert.ok(view.queryAllByRole("radio").every((option) => !peerViewEnabled(option)), "nothing to pick");
  });

  test("a dual member stays read-only where the server would refuse them: a Guest there, outside the channel, or a carrier the target server is not a side of", () => {
    // A Guest of the target server answers no question card.
    seedPeerView({ peerRole: "guest" });
    const guest = renderPeerViewCard(peerViewQuestionCard());
    assert.ok(guest.getByText("View only"));
    assert.match(guest.container.textContent ?? "", /Only members of Peer Co can use this card\./);
    guest.unmount();

    // Not in the joint channel (its membership is one for both sides): join it first.
    seedPeerView({ peerRole: "member", joined: false });
    const outside = renderPeerViewCard(peerViewQuestionCard());
    assert.ok(outside.getByText("View only"));
    assert.match(outside.container.textContent ?? "", /Join #launch/);
    outside.unmount();

    // An owner of the target server operates cards in any channel of theirs they can read, joined or not.
    seedPeerView({ peerRole: "owner", joined: false });
    const owner = renderPeerViewCard(peerViewQuestionCard());
    assert.ok(owner.queryByText("View only") === null);
    owner.unmount();

    // A copy the target server can't see (not a joint side of it, e.g. an agent migration's history copy).
    seedPeerView({ peerRole: "member", channel: { jointServers: [peerViewJointServers[0]] } });
    const history = renderPeerViewCard(peerViewQuestionCard());
    assert.ok(history.getByText("View only"));
    assert.match(history.container.textContent ?? "", /Only members of Peer Co can use this card\./);
    assert.doesNotMatch(history.container.textContent ?? "", /Switch to Peer Co/);
    history.unmount();
    seedPeerView({ peerRole: "member", channel: { type: "channel", jointServers: undefined } });
    const notJoint = renderPeerViewCard(peerViewQuestionCard());
    assert.ok(notJoint.getByText("View only"));
    assert.match(notJoint.container.textContent ?? "", /Only members of Peer Co can use this card\./);
    assert.doesNotMatch(notJoint.container.textContent ?? "", /Switch to Peer Co/);
    notJoint.unmount();
    // A Guest of the target server is not sent there either.
    seedPeerView({ peerRole: "guest" });
    const guestInvite = renderPeerViewCard(peerViewInviteCard());
    assert.equal(peerViewStatusLine(guestInvite.container), "Only members of Peer Co can use this card.");
  });

  test("an answer from the peer view goes to the card's execute route on the server being viewed, which runs it on the target server", async () => {
    vi.useFakeTimers();
    const sent: Array<{ url: string; serverId: unknown; body: unknown }> = [];
    api.defaults.adapter = (async (config: InternalAxiosRequestConfig) => {
      sent.push({ url: config.url ?? "", serverId: config.headers.toJSON()["X-Server-Id"], body: typeof config.data === "string" ? JSON.parse(config.data) : config.data });
      return { status: 200, statusText: "OK", data: { messageId, metadata: peerViewQuestionCard() }, headers: {}, config, request: {} };
    }) as AxiosAdapter;
    seedPeerView({ peerRole: "member" });
    const view = renderPeerViewCard(peerViewQuestionCard());
    fireEvent.click(view.getByRole("radio", { name: "Tue 10:00" }));
    await act(async () => { await vi.advanceTimersByTimeAsync(QUESTION_SUBMIT_UNDO_MS * 2); });
    const executes = sent.filter((request) => request.url === `/actions/${messageId}/execute`);
    assert.equal(executes.length, 1, `one execute (sent: ${sent.map((request) => request.url).join(", ")})`);
    assert.equal(executes[0]!.serverId, PEER_VIEW_HOST, "sent as the server being viewed: the server resolves its copy of the channel, then the target");
    assert.deepEqual((executes[0]!.body as { form?: { values?: unknown } }).form?.values, { window: { selected: ["tue"] } });
  });

  test("a question asked of one person, from the peer view: someone else waits on them; the person asked answers", () => {
    const askAda = peerViewQuestion({ kind: "user", userId: ADA, handle: "ada" });
    seedPeerView({ peerRole: "member" });
    const waiting = renderPeerViewCard(peerViewQuestionCard({}, askAda));
    const row = waiting.container.querySelector("[data-action-card-waiting-on]");
    assert.ok(row !== null, "the waiting row");
    assert.match(row.textContent ?? "", /Waiting on Ada Lovelace/);
    assert.ok(waiting.queryAllByRole("radio").every((option) => !peerViewEnabled(option)), "nothing to pick");
    waiting.unmount();

    const askMei = peerViewQuestion({ kind: "user", userId: MEI, handle: "mei" });
    seedPeerView({ peerRole: "member" });
    const asked = renderPeerViewCard(peerViewQuestionCard({}, askMei));
    assert.ok(asked.container.querySelector("[data-action-card-waiting-on]") === null);
    assert.ok(asked.queryByText("View only") === null);
    assert.ok(peerViewRadios(asked).every(peerViewEnabled), "Mei answers");
  });

  test("a capability-gated card stays read-only from the peer view, even for the target server's owner, who is sent there", () => {
    seedPeerView({ peerRole: "owner", currentRole: "owner" });
    const dual = renderPeerViewCard(peerViewInviteCard());
    assert.ok(dual.container.querySelector('[data-action-card-frame-button="invite-external"]') === null, "no Invite people");
    assert.ok(dual.container.querySelector('[data-action-card-frame-button="decline"]') === null, "no Decline");
    assert.equal(peerViewStatusLine(dual.container), "Switch to Peer Co to use this card.");
    dual.unmount();

    seedPeerView({ peerRole: null, currentRole: "owner" });
    const stranger = renderPeerViewCard(peerViewInviteCard());
    assert.ok(stranger.container.querySelector('[data-action-card-frame-button="invite-external"]') === null);
    assert.equal(peerViewStatusLine(stranger.container), "Only members of Peer Co can use this card.");
  });
});
