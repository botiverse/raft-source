import assert from "node:assert/strict";
import "./helpers/domSetup";
import { act, cleanup, fireEvent, render, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { ACTION_CARD_SPEC_CLOSE_ID, actionCardMsg, buildActionCardPresentation, buildActionCardSpec, buildPreparedRequestForms, withActionCardForms, withPlainCardClose } from "@botiverse/raft-shared";
import type { ActionCardMetadata, ActionCardResult, PreparedRequestAction, StoredActionCardAction } from "@botiverse/raft-shared";
import { resetActionCardShownForTest } from "../src/analytics/actionCards";
import api from "../src/api/client";
import LocalizedToastProvider from "../src/components/LocalizedToastProvider";
import { ActionCard } from "../src/components/actions/ActionCard";
import { QUESTION_SUBMIT_UNDO_MS } from "../src/components/actions/questionSubmitUndo";
import { en } from "../src/i18n/messages/en";
import { useAuthStore } from "../src/store/authStore";
import { useChannelStore } from "../src/store/channelStore";
import { useMessageStore } from "../src/store/messageStore";
import { resetServerFeatureFlagsForTests, resolveServerFeatureFlagsForTests } from "../src/store/serverFeatureFlags";
import { useServerStore } from "../src/store/serverStore";
import type { Server, ServerMember } from "../src/store/serverStore";
import { TestIntlProvider } from "./helpers/intl";

// A request card (request:prepare, RFC 085) once it ended, and one a route
// refused, as everyone in the conversation sees it (#triage:#700, Tenny
// efde32bb): the web draws the card's result on every ended state, not only
// executed. Declined, it is served `expired` (ACTION_CARD_STATES_SERVED_AS:
// no client declares `declined` yet) and reads Declined with who declined,
// "Martin declined. Nothing changed.", under its title (the badge already
// says Declined; Kirby, #proj-apps:#67), never a bare Expired. Ended because it
// changed into something its agent can't see, it reads Expired with why.
// Withdrawn by its agent, it reads Withdrawn (it has no result). Refused by
// the route, it stays open and leads with the route's own sentence, its code
// last (no "try again": a sentence the route lets show is a fixed refusal).

const SERVER_ID = "server-1";
const CHANNEL = "6f1389e2-5b60-4337-8e0d-e801dd9918f9";
const AGENT = "e57cc630-2846-43b3-b7da-24249c11619c";
const PERSON = "fa876988-bb1a-413f-8048-d618873b8588";
const COLLEAGUE = "0f1e2d3c-4b5a-4968-8776-655443322110";
const TARGET = "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d";
const messageId = "message-1";

function member(userId: string, name: string, role: ServerMember["role"]): ServerMember {
  return { userId, name, displayName: name, role, email: null, description: null, avatarUrl: null, joinedAt: "2026-01-01T00:00:00Z" };
}

function stored(extra: Partial<PreparedRequestAction> = {}): PreparedRequestAction {
  return {
    type: "request:prepare",
    operation: "agent:stop",
    route: "POST /api/agents/:id/stop",
    params: { id: TARGET },
    body: {},
    permission: "controlAgentRuntime",
    addressee: { kind: "user", userId: PERSON, handle: "martin" },
    note: "It is looping on the same task.",
    template: "agent.stop",
    summaryModel: { agent: { kind: "agent", id: TARGET } },
    display: { title: "actionCard.preparedRequest.agentStop.title", verb: "actionCard.preparedRequest.agentStop.verb", fields: [{ label: "actionCard.field.agent", value: "agent" }] },
    digest: "08cc157dae0e49cd813d13b47f057c938ff4597e274f0e9bd0a9986529d2aba1",
    attempt: 1,
    ...extra,
  };
}

/** The card as the server serves it: the spec built from the stored action (and its result once it ended), its form, the served state. */
function cardMetadata(action: PreparedRequestAction, state: ActionCardMetadata["state"], result?: ActionCardResult, overrides: Partial<ActionCardMetadata> = {}): ActionCardMetadata {
  const names = { agents: { [TARGET]: "builder", [AGENT]: "helper" }, users: { [PERSON]: "martin" } };
  const card = withActionCardForms(buildActionCardSpec(action, { requesterAgentId: AGENT, names, result }), buildPreparedRequestForms(action));
  return {
    kind: "action-card",
    sourceServerId: SERVER_ID as ActionCardMetadata["sourceServerId"],
    targetServerName: "Acme",
    state,
    confirmationVersion: 1,
    requesterAgentId: AGENT,
    action,
    presentation: { ...buildActionCardPresentation(action), card: card as never },
    ...(result ? { result } : {}),
    ...overrides,
  };
}

const outcome = (value: Extract<ActionCardResult, { kind: "prepared-request" }>["outcome"]): ActionCardResult => ({
  kind: "prepared-request", outcome: value, status: null, attempt: 1, decidedByUserId: PERSON, decidedAt: "2026-11-30T03:35:00.000Z",
});

/** A colleague in the conversation: not the person the card is for. */
function seed(viewer = COLLEAGUE) {
  useAuthStore.setState({ user: { id: viewer, email: "viewer@acme.com" } } as never);
  useChannelStore.setState({ channels: [{ id: CHANNEL, serverId: SERVER_ID, name: "ops", type: "channel", joined: true, archivedAt: null }], dmChannels: [], channelActivity: {} } as never);
  const current = { id: SERVER_ID, slug: "acme", name: "Acme", plan: "pro", role: "owner", ownerId: COLLEAGUE } as Server;
  useServerStore.setState({ current, servers: [current], members: [member(COLLEAGUE, "Ada", "owner"), member(PERSON, "Martin", "member")], loadMembers: async () => {} });
  resolveServerFeatureFlagsForTests(SERVER_ID);
}

function renderCard(metadata: ActionCardMetadata) {
  return render(
    <TestIntlProvider>
      <LocalizedToastProvider>
        <MemoryRouter initialEntries={["/s/acme/c/ops"]}>
          <ActionCard messageId={messageId} metadata={metadata} channelId={CHANNEL} />
        </MemoryRouter>
      </LocalizedToastProvider>
    </TestIntlProvider>,
  );
}

const statusWord = (container: HTMLElement) => container.querySelector('[data-slot="message-embed-header"] [data-slot="badge"]')?.textContent ?? null;
const statusLine = (container: HTMLElement) => container.querySelector("[data-action-card-status-line]")?.textContent ?? null;
const unfold = (container: HTMLElement) => {
  const toggle = container.querySelector<HTMLButtonElement>(`button[aria-label="${en["actionCard.toggleDetails"]}"]`);
  assert.ok(toggle, "an ended card folds, with its toggle");
  fireEvent.click(toggle);
};
/** The card's body, unfolded first when it folds (an ended card, or a card the viewer can't decide). */
const opened = (container: HTMLElement) => {
  if (container.querySelector("[data-closed]")) unfold(container);
  return content(container);
};
const content = (container: HTMLElement) => container.querySelector('[data-select-screenshot-action-detail="true"]')?.textContent ?? "";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  resetActionCardShownForTest();
  useChannelStore.setState({ channels: [], dmChannels: [] } as never);
  useServerStore.setState(useServerStore.getInitialState(), true);
  useAuthStore.setState({ user: null } as never);
  resetServerFeatureFlagsForTests();
});

test("a declined request card, served expired, reads Declined and says nothing changed, folded and opened", () => {
  seed();
  const { container } = renderCard(cardMetadata(stored(), "expired", outcome("declined")));
  assert.equal(statusWord(container), en["actionCard.status.declined"]);
  assert.notEqual(statusWord(container), en["actionCard.person.status.expired"]);
  assert.equal(statusLine(container), "Martin declined. Nothing changed.", "folded: the result, who declined, is the line under the title");
  unfold(container);
  assert.equal(statusLine(container), null, "opened: the result is in the body, not twice");
  assert.match(content(container), /Martin declined\. Nothing changed\./);
  assert.match(content(container), /It is looping on the same task\./, "the body stays as the record");
  assert.ok(container.querySelector("[data-action-card-button]") === null, "nothing to press");
});

test("a confirmed stop that found nothing running reads Done and says nothing was stopped", () => {
  seed();
  const result = { ...outcome("success"), status: 200, note: "not_running" } as ActionCardResult;
  const { container } = renderCard(cardMetadata(stored(), "executed", result, { executedByUserId: PERSON, executedByUserName: "Martin", executedAt: "2026-11-30T03:35:00.000Z" }));
  assert.equal(statusWord(container), en["actionCard.done"]);
  assert.match(statusLine(container) ?? "", /→\u00a0Nothing was running, so nothing was stopped\.$/, "folded: after who confirmed it");
});

test("a request card stored declined (a client served it as itself) reads the same", () => {
  seed();
  const { container } = renderCard(cardMetadata(stored(), "declined", outcome("declined")));
  assert.equal(statusWord(container), en["actionCard.status.declined"]);
  assert.equal(statusLine(container), "Martin declined. Nothing changed.");
});

test("a declined request card with nobody recorded as declining says only that nothing changed", () => {
  seed();
  const { container } = renderCard(cardMetadata(stored(), "expired", { ...outcome("declined"), decidedByUserId: null } as ActionCardResult));
  assert.equal(statusWord(container), en["actionCard.status.declined"]);
  assert.equal(statusLine(container), "Nothing changed.");
});

test("a request card that ended because it changed reads Expired with why", () => {
  seed();
  const { container } = renderCard(cardMetadata(stored(), "expired", outcome("changed_since_prepared")));
  assert.equal(statusWord(container), en["actionCard.person.status.expired"]);
  assert.match(statusLine(container) ?? "", /^This changed since it was prepared and can't be confirmed any more\./);
});

test("a request card its agent withdrew reads Withdrawn, not View only", () => {
  seed();
  const { container } = renderCard(cardMetadata(stored(), "withdrawn", undefined, { withdrawnAt: "2026-11-30T03:34:45.315Z" } as Partial<ActionCardMetadata>));
  assert.equal(statusWord(container), en["actionCard.question.status.withdrawn"]);
  assert.equal(statusLine(container), null, "no result to draw");
});

test("an expired card with no result still reads Expired with no result line", () => {
  seed();
  const { container } = renderCard(cardMetadata(stored(), "expired"));
  assert.equal(statusWord(container), en["actionCard.person.status.expired"]);
  assert.doesNotMatch(container.textContent ?? "", /Declined/);
});

test("a refused request card stays open and shows everyone the route's sentence, then its code, and no try again", () => {
  seed();
  const sentence = "Only this agent's creator or a server owner or admin can stop it.";
  const refused = stored({ attempt: 2, refusal: { status: 403, code: "insufficient_role", message: sentence, attempt: 1, at: "2026-11-30T03:33:58.609Z" } });
  const { container } = renderCard(cardMetadata(refused, "prepared"));
  assert.equal(statusWord(container), "Waiting", "a colleague reads it; only Martin decides");
  assert.equal(container.querySelector("[data-action-card-waiting-on]")?.textContent, "Waiting on Martin to answer");
  const notice = opened(container);
  assert.match(notice, new RegExp(`The last try didn't go through: ${sentence.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\(insufficient_role\\)`));
  assert.doesNotMatch(notice, /try again/, "a fixed refusal: pressing again changes nothing");
});

test("a refusal stored before the sentence was kept shows its code alone", () => {
  seed(PERSON);
  const refused = stored({ attempt: 2, refusal: { status: 400, code: "external_agent_lifecycle_unsupported", attempt: 1, at: "2026-11-30T03:33:02.745Z" } });
  const { container } = renderCard(cardMetadata(refused, "prepared"));
  assert.match(opened(container), /The last try didn't go through \(external_agent_lifecycle_unsupported\)\. You can try again\./);
});

test("a refusal's sentence is text, never markup", () => {
  seed();
  const refused = stored({ attempt: 2, refusal: { status: 400, code: "bad", message: "<img src=x onerror=alert(1)> **bold** [link](https://evil.example).", attempt: 1, at: "2026-11-30T03:33:02.745Z" } });
  const { container } = renderCard(cardMetadata(refused, "prepared"));
  assert.match(opened(container), /<img src=x onerror=alert\(1\)> \*\*bold\*\* \[link\]\(https:\/\/evil\.example\)\./);
  assert.ok(container.querySelector("img[src=x]") === null, "no image from the sentence");
  assert.ok(container.querySelector('a[href="https://evil.example"]') === null, "no link from the sentence");
});

// A plain action card (shared PLAIN_ENDABLE_CARD_TYPES) its agent may
// withdraw and a person who may press it may close instead (a no). The card
// is drawn by its state, whatever its type: withdrawn, "Withdrawn" and that
// nothing ran; closed (served `expired` with who closed it), "Closed by
// <name>". The Close button is the spec's own (`close`, close.v1), drawn as
// the header × (plainCardHeaderClose.behavior.test.tsx), shown only
// to someone who may press the card (the builder leaves it out for now:
// PLAIN_CARD_CLOSE_BUTTON_ENABLED; these cards carry it as a server sends it
// once that is on). A press the server refuses because the
// card ended meanwhile (409 CARD_WITHDRAWN / CARD_CLOSED, with the card)
// redraws the card as it ended: no error banner, no success.

const PLAIN_ADA = "22222222-2222-4222-8222-222222222222";

const PLAIN_REGISTER_APP: StoredActionCardAction = {
  type: "integration:register_app",
  name: "Reminder",
  clientKey: "reminder",
  returnUrl: "https://reminder.example/callback",
  homepageUrl: "https://reminder.example",
  scopes: ["identity:read"],
  draftHint: "To send reminders.",
} as StoredActionCardAction;

/** The card as the server serves it: its spec built from its action, as prepare stores it. */
function plainCardMetadata(overrides: Partial<ActionCardMetadata> = {}): ActionCardMetadata {
  return {
    kind: "action-card",
    sourceServerId: SERVER_ID as ActionCardMetadata["sourceServerId"],
    targetServerName: "Acme",
    state: "prepared",
    confirmationVersion: 1,
    requesterAgentId: "33333333-3333-4333-8333-333333333333",
    action: PLAIN_REGISTER_APP,
    // With its Close applied explicitly, as a server with PLAIN_CARD_CLOSE_BUTTON_ENABLED on sends it (off for now).
    presentation: { ...buildActionCardPresentation(PLAIN_REGISTER_APP), card: withPlainCardClose(buildActionCardSpec(PLAIN_REGISTER_APP)) as never },
    ...overrides,
  };
}

const plainWithdrawn = () => plainCardMetadata({ state: "withdrawn", withdrawnAt: "2026-11-25T10:00:00.000Z" } as Partial<ActionCardMetadata>);
const plainClosed = () => plainCardMetadata({ state: "expired", closedAt: "2026-11-25T10:00:00.000Z", closedBy: { userId: PLAIN_ADA, handle: "ada" } });

function plainSeed(role: ServerMember["role"]) {
  useAuthStore.setState({ user: { id: PLAIN_ADA, email: "ada@acme.com" } } as never);
  useChannelStore.setState({
    channels: [{ id: CHANNEL, serverId: SERVER_ID, name: "general", type: "channel", joined: true, archivedAt: null }],
    dmChannels: [],
    channelActivity: {},
  } as never);
  const current = { id: SERVER_ID, slug: "acme", name: "Acme", plan: "pro", role, ownerId: "owner-1" } as Server;
  useServerStore.setState({ current, servers: [current], members: [member(PLAIN_ADA, "Ada", role)], loadMembers: async () => {} });
  resolveServerFeatureFlagsForTests(SERVER_ID);
}

const plainSpecButton = (container: HTMLElement, kind: string) => container.querySelector<HTMLButtonElement>(`[data-action-card-button="${kind}"]`);

/** Every card the message store is handed, as the card redraws from them. */
function plainRecordApplied(): unknown[] {
  const applied: unknown[] = [];
  useMessageStore.setState({ updateMessage: ((patch: { actionMetadata?: unknown }) => { applied.push(patch.actionMetadata); }) as never });
  return applied;
}

const plainInitialMessageState = useMessageStore.getState();

afterEach(() => {
  useMessageStore.setState(plainInitialMessageState, true);
});

const headerClose = (container: HTMLElement) => container.querySelector<HTMLButtonElement>("[data-action-card-close]");

test("a prepared plain card carries the spec's Close as its header × for someone who may press it, and not where they may not", () => {
  plainSeed("owner");
  const asOwner = renderCard(plainCardMetadata());
  assert.equal(plainSpecButton(asOwner.container, "execute")?.textContent, "Create Raft app");
  assert.ok(headerClose(asOwner.container), "the spec's close.v1 button, drawn as the header × (#triage:#838)");
  assert.ok(plainSpecButton(asOwner.container, "close") === null, "not also in the actions row");
  asOwner.unmount();

  // Another server's copy: read only, so no press and no close.
  const peer = renderCard(plainCardMetadata({ sourceServerId: "server-2" as ActionCardMetadata["sourceServerId"] }));
  assert.ok(plainSpecButton(peer.container, "execute") === null, "no press");
  assert.ok(headerClose(peer.container) === null && plainSpecButton(peer.container, "close") === null, "who may not press it may not close it");
});

test("withdrawn by its agent: Withdrawn, that nothing ran, and no button, whatever its type", () => {
  for (const role of ["owner", "member"] as const) {
    plainSeed(role);
    const { container, unmount } = renderCard(plainWithdrawn());
    assert.ok(within(container).queryByText("Withdrawn") !== null, role);
    assert.equal(statusLine(container), "Its agent withdrew this card. Nothing ran.", role);
    assert.ok(plainSpecButton(container, "execute") === null);
    assert.ok(plainSpecButton(container, "close") === null);
    assert.ok(within(container).queryByText("View only") === null, "named, not an unknown state");
    unmount();
  }
});

test("closed by a person: Closed by <name>, no button, not Expired", () => {
  for (const role of ["owner", "member"] as const) {
    plainSeed(role);
    const { container, unmount } = renderCard(plainClosed());
    assert.ok(within(container).queryByText("Closed") !== null, role);
    assert.match(statusLine(container) ?? "", /^Closed by Ada/, role);
    // A narrow window wraps before the name, "Ada · <time>" kept together: a word joiner before the time, the time unbroken.
    assert.match(statusLine(container) ?? "", /Ada\u2060/, "no break between the name and its time");
    assert.match(container.querySelector("[data-action-card-status-line] time")?.className ?? "", /\bwhitespace-nowrap\b/, "the time unbroken");
    assert.ok(within(container).queryByText("Expired") === null, "not Expired");
    assert.ok(plainSpecButton(container, "execute") === null);
    assert.ok(plainSpecButton(container, "close") === null);
    unmount();
  }
});

for (const [code, ended, error] of [
  ["CARD_WITHDRAWN", plainWithdrawn, "The agent withdrew this card"],
  ["CARD_CLOSED", plainClosed, "This card was closed"],
] as const) {
  test(`a press refused with 409 ${code} redraws the card as it ended, with no error banner`, async () => {
    plainSeed("owner");
    const applied = plainRecordApplied();
    const posted: string[] = [];
    vi.spyOn(api, "post").mockImplementation((async (url: string) => {
      posted.push(url);
      throw Object.assign(new Error("Request failed with status code 409"), {
        isAxiosError: true,
        response: { status: 409, data: { error, code, errorCode: code, metadata: ended() } },
      });
    }) as never);
    const { container } = renderCard(plainCardMetadata());
    await act(async () => { fireEvent.click(plainSpecButton(container, "execute")!); });
    assert.deepEqual(posted, [`/actions/${messageId}/execute`]);
    assert.deepEqual(applied, [ended()], "the card the refusal carries is drawn");
    assert.ok(within(container).queryByText(error) === null, "no error banner: the card says how it ended");
    assert.ok(container.querySelector('[role="alert"]') === null, "no alert");
  });
}

// The plain card's Close drawn as the header ×, as a question card's
// (#triage:#838, Tenny; raft-design #1669). The press waits for the same Undo:
// "Closed · Undo" in the ×'s place, nothing sent meanwhile; leaving the page
// sends it at once as a request that outlives the page. A close with any other
// label stays in the row.
describe("a plain card's header ×", () => {
  type Card = ReturnType<typeof buildActionCardSpec>;
  const undoRow = (container: HTMLElement) => container.querySelector<HTMLElement>("[data-question-submit-waiting]");
  const liveRegions = (container: HTMLElement) => [...container.querySelectorAll("[data-question-submit-status]")];

  /** Every POST the card makes, answered with the closed card. */
  function recordPosts(): string[] {
    const posted: string[] = [];
    vi.spyOn(api, "post").mockImplementation(async (url: string) => {
      posted.push(url);
      return { data: { messageId, metadata: plainClosed() } };
    });
    return posted;
  }

  beforeEach(() => {
    vi.useFakeTimers();
    useMessageStore.setState({ updateMessage: (() => {}) as never });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  test("the plain card's Close is the header's last control, not in the actions row; one live region says Closed", () => {
    plainSeed("owner");
    const { container } = renderCard(plainCardMetadata());
    const button = headerClose(container);
    assert.ok(button, "the header ×");
    const header = container.querySelector('[data-slot="message-embed-header"]')!;
    assert.ok([...header.querySelectorAll("button")].at(-1) === button, "the header's last control");
    assert.equal(button.getAttribute("aria-label"), "Close");
    assert.ok(plainSpecButton(container, "close") === null, "not in the actions row");
    assert.equal(plainSpecButton(container, "execute")?.textContent, "Create Raft app", "the press stays in the row");
    assert.equal(liveRegions(container).length, 1, "the \"Closed\" live region, mounted once");
  });

  test("pressed, the × waits for its Undo: nothing is sent before the wait ends, Undo sends nothing, and then one close goes", async () => {
    plainSeed("owner");
    const posted = recordPosts();
    const { container } = renderCard(plainCardMetadata());

    fireEvent.click(headerClose(container)!);
    assert.match(undoRow(container)?.textContent ?? "", /^Closed.*Undo$/, "Closed · Undo in the ×'s place");
    assert.ok(headerClose(container) === null);
    assert.equal(liveRegions(container).length, 1, "said once");
    assert.equal(liveRegions(container)[0]!.textContent, "Closed", "said aloud");
    assert.equal(plainSpecButton(container, "execute")?.disabled, true, "the press is off while the close waits");
    act(() => { vi.advanceTimersByTime(QUESTION_SUBMIT_UNDO_MS - 1); });
    assert.deepEqual(posted, [], "nothing reaches the server while it waits");

    fireEvent.click(within(container).getByRole("button", { name: "Undo" }), { detail: 1 });
    assert.ok(headerClose(container), "the × is back");
    act(() => { vi.advanceTimersByTime(QUESTION_SUBMIT_UNDO_MS * 3); });
    assert.deepEqual(posted, [], "Undo sent nothing");

    fireEvent.click(headerClose(container)!);
    act(() => { vi.advanceTimersByTime(QUESTION_SUBMIT_UNDO_MS - 1); });
    assert.deepEqual(posted, []);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    assert.deepEqual(posted, [`/actions/${messageId}/close`], "one close once the wait ends");
  });

  test("leaving the page while the × waits sends the close at once, as a request that outlives the page", async () => {
    plainSeed("owner");
    const posted = recordPosts();
    const sent: Array<{ url: string; init: RequestInit }> = [];
    vi.stubGlobal("fetch", async (url: unknown, init: RequestInit) => {
      sent.push({ url: String(url), init });
      return new Response(JSON.stringify({ messageId, metadata: plainClosed() }), { status: 200, headers: { "Content-Type": "application/json" } });
    });
    const { container } = renderCard(plainCardMetadata());
    fireEvent.click(headerClose(container)!);
    await act(async () => {
      window.dispatchEvent(new window.Event("pagehide"));
      await vi.advanceTimersByTimeAsync(0);
    });
    assert.equal(sent.length, 1);
    assert.match(sent[0]!.url, new RegExp(`/actions/${messageId}/close$`));
    assert.equal(sent[0]!.init.keepalive, true);
    await act(async () => { await vi.advanceTimersByTimeAsync(QUESTION_SUBMIT_UNDO_MS * 3); });
    assert.equal(sent.length, 1, "the wait's own timer sends nothing more");
    assert.deepEqual(posted, []);
  });

  test("a close with any other label (an invite card's Decline) stays in the actions row: no header ×", () => {
    plainSeed("owner");
    const declineLabelled = (card: Card): Card => {
      const close = card.spec.elements[ACTION_CARD_SPEC_CLOSE_ID]!;
      if (close.type !== "Button") throw new Error("no close");
      return { ...card, spec: { ...card.spec, elements: { ...card.spec.elements, [ACTION_CARD_SPEC_CLOSE_ID]: { ...close, props: { ...close.props, label: actionCardMsg("actionCard.assistantOwnerAction.form.decline") } } } } };
    };
    const { container } = renderCard(plainCardMetadata({ presentation: { ...buildActionCardPresentation(PLAIN_REGISTER_APP), card: declineLabelled(withPlainCardClose(buildActionCardSpec(PLAIN_REGISTER_APP))) as never } }));
    assert.ok(headerClose(container) === null, "no header ×");
    assert.equal(plainSpecButton(container, "close")?.textContent, "Decline", "drawn in the row, never dropped");
    assert.equal(liveRegions(container).length, 1, "its live region, once");
  });

  test("while another press on the card is on its way, the × stays in place but can't be pressed", async () => {
    plainSeed("owner");
    let finish: (value: unknown) => void = () => {};
    vi.spyOn(api, "post").mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    const { container } = renderCard(plainCardMetadata());
    await act(async () => { fireEvent.click(plainSpecButton(container, "execute")!); await vi.advanceTimersByTimeAsync(0); });
    assert.equal(headerClose(container)?.disabled, true, "shown, not pressable, as the row Close was");
    await act(async () => { finish({ data: { messageId, metadata: plainCardMetadata() } }); await vi.advanceTimersByTimeAsync(0); });
    assert.equal(headerClose(container)?.disabled, false, "pressable again once the press is back");
  });

  test("while the card's members change, the × stays in place, disabled, as the buttons do", () => {
    plainSeed("owner");
    const { container } = renderCard(plainCardMetadata({ state: "frozen" }));
    assert.equal(headerClose(container)?.disabled, true, "in place, not pressable");
    assert.ok(plainSpecButton(container, "close") === null, "not in the row");
    cleanup();
    // Another server's copy: read only, so no × while frozen either.
    const peer = renderCard(plainCardMetadata({ state: "frozen", sourceServerId: "server-2" as ActionCardMetadata["sourceServerId"] }));
    assert.ok(headerClose(peer.container) === null, "who may not press it sees no ×");
  });
});
