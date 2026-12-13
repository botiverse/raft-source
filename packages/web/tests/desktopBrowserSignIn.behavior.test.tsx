/**
 * Raft Desktop: "Sign in with Raft" from a page of the built-in browser, shown
 * as a sheet in the app's own window (features/desktopBrowserSignIn). The screen is the safeguard here: it is what
 * the person sees before a code is issued for them. The shell (main process)
 * is faked at the bridge, the API at the axios client.
 *
 * - Armed for whoever is signed in, on every Server; nothing is armed, shown
 *   or reported in a browser or signed out; every sign-out is reported.
 * - The sheet shows the App as Raft's lookup names it, the account, the
 *   Server of the conversation (picked first, changeable) and the host the
 *   answer goes to; nothing is authorized until Login with Raft is pressed.
 * - The answer goes to the shell (`complete`), never to this window's
 *   address; closing cancels; "Verify it's you" works over the sheet.
 * - The sheet is a dialog's parts: the App's name once, as its title; Cancel
 *   and the approving button in the footer, outside the body that scrolls;
 *   the focus starts on ×; none of the setup page's standing explanations
 *   (the page itself keeps them); one available Server is a line, not a
 *   picker.
 * - A request whose scopes Raft has no words for is not shown.
 * - A request whose return address is not the one the App is registered with
 *   is never shown (no name, no sheet) and is refused to the shell (`refuse`:
 *   its tab then says so), where a person closing the sheet is `cancel`.
 * - The approving button takes no press (click, Enter, Space) for
 *   APPROVE_AFTER_MS after it can first be pressed, however long the lookups
 *   before it took, and again after the window regains the focus.
 * - An App that would first be installed is held to the same return address.
 * - Whoever is signed in is named to the shell before it is armed: an account
 *   that follows another without a sign-out is told apart there.
 * - The App's card shows its registered logo in every layout: ready on a
 *   Server, installed first from the Marketplace, signed in with the account.
 * - An App the person already consented to, for every scope it asks, where the
 *   sheet would sign them in, is approved without the sheet (`confirmSkipped`);
 *   `prompt=consent`/`login`, scopes not covered, no consent, another Server's
 *   consent, or the server's 409 show the sheet (#proj-workspace:#357).
 * - Approved without the sheet, it is said beside the page, never over it (no toast: one over the page hid its
 *   native view, so the page took no press; #proj-workspace:#496): a check on the App's rail item for an App in the
 *   main area, "✓ Signed in with Raft" in the address row of a tab beside a conversation, the screen reader told once.
 * - The App is looked up first on the Server the decision prefers (the one the
 *   request names, else the conversation's); only where that answer alone
 *   cannot decide is every other Server asked (the sweep that the decision is
 *   always the same: src/features/desktopBrowserSignIn/tests/signInLookupFirst.test.ts).
 */
import assert from "node:assert/strict";
import "./helpers/domSetup";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { railBrowserOwner } from "@botiverse/raft-shared";
import type { DesktopWebPreviewRaftSignInBridge, DesktopWebPreviewRaftSignInRequest, DesktopWebPreviewTabsBridge } from "@botiverse/raft-shared";
import { vi } from "vitest";

import api from "../src/api/client";
import SecondFactorStepUpHost from "../src/components/settings/SecondFactorStepUpHost";
import { resetSecondFactorStepUpForTests } from "../src/components/settings/secondFactorStepUp";
import HumanLoginSetupPage from "../src/pages/HumanLoginSetupPage";
import { DesktopBrowserSignInHost } from "../src/features/desktopBrowserSignIn/DesktopBrowserSignInHost";
// Loaded here so the host's lazy import of it settles without a wait: the tests on the lock run on fake time.
import "../src/features/desktopBrowserSignIn/DesktopBrowserSignInSheet";
import { APPROVE_AFTER_MS, desktopBrowserSignInRequest, isRegisteredReturnAddress } from "../src/features/desktopBrowserSignIn/desktopBrowserSignInRequest";
import { en } from "../src/i18n/messages/en";
import { useAuthStore } from "../src/store/authStore";
import { resetServerFeatureFlagsForTests } from "../src/store/serverFeatureFlags";
import { useServerStore } from "../src/store/serverStore";
import type { Server } from "../src/store/serverStore";
import { applyRailPlacesResponse, resetRailPlacesForTests } from "../src/store/railPlacesStore";
import { setToastManager } from "../src/components/toastBridge";
import { useBrowserTabsStore } from "../src/features/webPreview/browserTabsStore";
import { attachBrowserViews, setBrowserShowing } from "../src/features/webPreview/browserViews";
import { SIGNED_IN_NOTICE_FADE_MS, SIGNED_IN_NOTICE_MS, useRailSignedInNotice, useSignedInNoticeStore } from "../src/features/desktopBrowserSignIn/signedInNoticeStore";
import { RailAppSignedInCheck, SignedInWithRaftNotice } from "../src/features/desktopBrowserSignIn/SignedInWithRaftNotice";
import { TestIntlProvider } from "./helpers/intl";
import { answeringLookupBatches } from "./helpers/clientLookupBatches";

const AUTHORIZE_URL = "/oauth/authorize/human";
const STEP_UP_URL = "/auth/second-factor/step-up";
const FEATURE_FLAGS_URL = "/feature-flags/evaluate";
const RETURN_URL = "https://orbital.example.com/return";
// What Raft's server answers the authorize request with (the setup address's query).
const SETUP_SEARCH = `?flow=oidc&client_id=orbital-notes&return_to=${encodeURIComponent(RETURN_URL)}&scope=openid+profile&state=state-1&nonce=nonce-1`;
const REQUEST: DesktopWebPreviewRaftSignInRequest = { requestId: "req-1", setupSearch: SETUP_SEARCH };

const originalApiGet = api.get;
const originalApiPost = api.post;

function server(id: string, name: string, slug: string): Server {
  return {
    id,
    name,
    avatarUrl: null,
    slug,
    ownerId: "user-1",
    onboardingAgentId: null,
    hideHumansFromMembers: false,
    plan: "pro",
    planDowngradedAt: null,
    role: "owner",
    createdAt: "2026-06-25T00:00:00.000Z",
  };
}
const alpha = server("server-a", "Alpha Server", "alpha");
const launch = server("server-1", "Launch Server", "launch");

function user(id: string, email: string) {
  return {
    id,
    email,
    name: "Owner",
    displayName: "Owner",
    description: null,
    avatarUrl: null,
    emailVerified: true,
    preferredLanguage: null,
    preferredTimezone: null,
    autoTranslationEnabled: false,
    preferredTranslationDisplay: "translated",
    preferredTimeFormat: null,
    preferredMessageBodyFontSize: null,
    referralSource: null,
    referralSourceOther: null,
    referralSourceSkippedAt: null,
  };
}

function signIn(id = "user-1", email = "owner@example.com") {
  useAuthStore.setState({ user: user(id, email), accessToken: "access", refreshToken: "refresh", loading: false, initialized: true } as never);
}

function signOut() {
  useAuthStore.setState({ user: null, accessToken: null, refreshToken: null, loading: false, initialized: true } as never);
}

/** The shell, as the web sees it: every call recorded, and the two events the shell can send. */
function fakeShell(options: { /** False: a shell that predates `refuse`. */ refuse?: boolean } = {}) {
  const calls: unknown[][] = [];
  /** Who the web named as signed in (`account`), apart from `calls`. */
  const accounts: string[] = [];
  /** Every call in the order it was made, `account` included. */
  const order: unknown[][] = [];
  let request: ((value: DesktopWebPreviewRaftSignInRequest) => void) | null = null;
  let closed: ((requestId: string) => void) | null = null;
  const bridge: DesktopWebPreviewRaftSignInBridge = {
    arm: (accountKey) => { calls.push(["arm", accountKey]); order.push(["arm", accountKey]); },
    account: (accountKey) => { accounts.push(accountKey); order.push(["account", accountKey]); },
    disarm: () => { calls.push(["disarm"]); order.push(["disarm"]); },
    signedOut: () => { calls.push(["signedOut"]); },
    onRequest: (handler) => { request = handler; return () => { request = null; }; },
    onClosed: (handler) => { closed = handler; return () => { closed = null; }; },
    complete: (requestId, url) => { calls.push(["complete", requestId, url]); },
    cancel: (requestId) => { calls.push(["cancel", requestId]); },
    ...(options.refuse === false ? {} : { refuse: (requestId: string) => { calls.push(["refuse", requestId]); } }),
  };
  (window as unknown as { raftDesktop?: unknown }).raftDesktop = { isDesktop: true, webPreview: { raftSignIn: bridge } };
  return {
    calls,
    accounts,
    order,
    raise: (value: DesktopWebPreviewRaftSignInRequest) => act(() => { assert.ok(request, "the web listens for requests"); request(value); }),
    close: (requestId: string) => act(() => { closed?.(requestId); }),
    listening: () => request !== null,
  };
}

type Call = { url: string; body: unknown };

function httpError(status: number, data: Record<string, unknown>) {
  return Object.assign(new Error(`Request failed with status code ${status}`), { response: { status, data } });
}

/**
 * The App is ready on both Servers, registered with RETURN_URL (or, per Server, with `registered`; null: the lookup
 * refuses there); each POST answers with its handlers in turn.
 */
function stubApi(handlers: Record<string, ((body: unknown) => unknown)[]> = {}, registered: Record<string, string | null> = {}) {
  const posts: Call[] = [];
  const lookups: string[] = [];
  const counts = new Map<string, number>();
  api.get = answeringLookupBatches((async (url: string, config?: { params?: { server_id?: string } }) => {
    if (url !== "/oauth/clients/lookup") throw new Error(`unexpected GET ${url}`);
    const serverId = config?.params?.server_id ?? "";
    lookups.push(serverId);
    if (registered[serverId] === null) throw httpError(403, { error: "app_not_available" });
    return {
      data: {
        id: "app-1",
        clientId: "orbital-notes",
        appType: "third_party_global",
        name: "Orbital Notes",
        description: "Review launch notes from Raft.",
        homepageUrl: null,
        returnUrl: registered[serverId] ?? RETURN_URL,
        logoUrl: null,
        availability: "ready",
      },
    };
  }) as typeof api.get);
  api.post = (async (url: string, body?: unknown) => {
    if (url === FEATURE_FLAGS_URL) return { data: { evaluations: [] } };
    posts.push({ url, body });
    const queue = handlers[url];
    if (!queue) throw new Error(`Unexpected POST ${url}`);
    const n = counts.get(url) ?? 0;
    counts.set(url, n + 1);
    return { data: queue[Math.min(n, queue.length - 1)]!(body) };
  }) as typeof api.post;
  return { posts, lookups };
}

function renderHost() {
  return render(
    <TestIntlProvider>
      <DesktopBrowserSignInHost />
      <SecondFactorStepUpHost />
    </TestIntlProvider>,
  );
}

/** The sheet is loaded on first use (lazy). */
function findSheet() {
  return screen.findByTestId("desktop-browser-sign-in", {}, { timeout: 5000 });
}

/** The one Server's name, when there is no choice to make (#wg-apps-ux:#22): its avatar and name in a line. */
function onlyServer(root: HTMLElement) {
  return within(root).queryByTestId("login-setup-only-server-name")?.textContent ?? null;
}

/**
 * The Server the consent would sign in on, as its facts say it: the one Server's line, else the Server field's value
 * (a raft-ui Select). Null: none picked.
 */
function pickedServer(root: HTMLElement) {
  const only = onlyServer(root);
  if (only !== null) return only;
  const value = root.querySelector('[data-slot="select-value"]');
  return !value || value.hasAttribute("data-placeholder") ? null : value.textContent;
}

/**
 * Opens the Server field and returns its options (in the Select's popup, outside the sheet), once the popup holds the
 * focus: the options show before the focus moves in, and an Escape pressed on what had the focus then (the sheet's ×)
 * closes the sheet, not the field (staging run 47332526128).
 */
async function openServerField(root: HTMLElement) {
  fireEvent.click(within(root).getByRole("combobox", { name: en["pages.humanLogin.serverFact"] }));
  const options = await screen.findAllByRole("option");
  await waitFor(() => assert.ok(screen.getByRole("listbox").contains(document.activeElement), "the field's popup holds the focus"));
  return options;
}

/** Every Server the consent offers, by the name it shows: the field's options, read and closed again. */
async function offeredServers(root: HTMLElement) {
  const only = onlyServer(root);
  if (only !== null) return [only];
  const options = await openServerField(root);
  const names = options.map((option) => option.querySelector('[data-slot="select-item-text"]')?.textContent);
  fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
  await waitFor(() => assert.equal(screen.queryAllByRole("option").length, 0));
  return names;
}

/** Picks a Server in the field, as a person does: open it, press the option. */
async function chooseServer(root: HTMLElement, name: string) {
  const options = await openServerField(root);
  const option = options.find((candidate) => candidate.querySelector('[data-slot="select-item-text"]')?.textContent === name);
  assert.ok(option, `${name} is offered`);
  fireEvent.pointerDown(option, { pointerType: "mouse" });
  fireEvent.click(option);
  await waitFor(() => assert.equal(pickedServer(root), name));
}

/** The sheet's approving button takes no press for APPROVE_AFTER_MS after it can first be pressed. */
async function clickWhenEnabled(button: HTMLElement) {
  await waitFor(() => assert.equal(button.hasAttribute("disabled"), false), { timeout: APPROVE_AFTER_MS + 3000 });
  fireEvent.click(button);
}

/** Only the clock the lock runs on is faked (setTimeout); promises and React's own work run as usual. */
function fakeTime() {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
}

function pass(ms: number) {
  act(() => { vi.advanceTimersByTime(ms); });
}

/** Let pending promises and the renders they cause run (no fake time passes). */
async function turn() {
  for (let i = 0; i < 10; i += 1) await act(async () => { await new Promise((resolve) => setImmediate(resolve)); });
}

/** The sheet, on fake time (findBy waits on the faked clock). */
async function sheetOnFakeTime() {
  for (let i = 0; i < 100 && screen.queryByTestId("desktop-browser-sign-in") === null; i += 1) await turn();
  return screen.getByTestId("desktop-browser-sign-in");
}

/**
 * Every way a button is activated: a click, the element's own activation (what a browser runs for Enter and Space on
 * a focused button; jsdom does not turn a key into a click itself), and the keys as events.
 */
function pressEveryWay(button: HTMLElement) {
  button.focus();
  fireEvent.click(button);
  button.click();
  for (const key of ["Enter", " "]) {
    fireEvent.keyDown(button, { key });
    fireEvent.keyUp(button, { key });
  }
}

/** Locked as a browser needs it to ignore Enter and Space: natively `disabled`, not only `aria-disabled`. */
function assertLocked(button: HTMLElement, message: string) {
  assert.equal((button as HTMLButtonElement).disabled, true, message);
  assert.equal(button.tagName, "BUTTON");
}

beforeEach(() => {
  resetServerFeatureFlagsForTests();
  signIn();
  useServerStore.setState({ servers: [alpha, launch], current: launch, members: [], loading: false } as never);
  window.history.pushState({}, "", "/s/launch/channel/general");
});

afterEach(() => {
  vi.useRealTimers();
  cleanup();
  resetSecondFactorStepUpForTests();
  api.get = originalApiGet;
  api.post = originalApiPost;
  delete (window as unknown as { raftDesktop?: unknown }).raftDesktop;
  localStorage.clear();
  useSignedInNoticeStore.setState({ byPlace: {} });
});

test("in a browser the host is nothing", () => {
  stubApi();
  const { container } = renderHost();
  assert.equal(container.textContent, "");
});

test("armed for the signed-in account on every Server; another account disarms it first; nothing evaluates a flag", () => {
  const evaluations: unknown[] = [];
  stubApi();
  const post = api.post;
  api.post = (async (url: string, body?: unknown) => {
    if (url === FEATURE_FLAGS_URL) evaluations.push(body);
    return post(url, body);
  }) as typeof api.post;
  const shell = fakeShell();
  renderHost();
  assert.deepEqual(shell.calls, [["arm", "user-1"]]);
  assert.deepEqual(shell.accounts, ["user-1"]);
  assert.equal(shell.listening(), true);
  // Another Server: still armed, nothing said to the shell.
  act(() => useServerStore.setState({ current: alpha } as never));
  assert.deepEqual(shell.calls, [["arm", "user-1"]]);
  act(() => useServerStore.setState({ current: launch } as never));
  // Another account in the same window.
  act(() => signIn("user-2", "other@example.com"));
  assert.deepEqual(shell.calls.slice(1), [["disarm"], ["arm", "user-2"]]);
  assert.deepEqual(evaluations, [], "the host asks for no feature flag");
});

test("sign-out is reported to the shell; a session still loading is not a sign-out", () => {
  stubApi();
  const shell = fakeShell();
  // Still restoring the session: tokens, no user yet.
  useAuthStore.setState({ user: null, accessToken: "access", refreshToken: "refresh", initialized: false } as never);
  renderHost();
  assert.deepEqual(shell.calls, []);
  act(() => useAuthStore.setState({ initialized: true } as never));
  assert.deepEqual(shell.calls, [], "the server could not be reached: the session is not gone");
  act(() => signIn());
  assert.deepEqual(shell.calls, [["arm", "user-1"]]);
  act(() => signOut());
  assert.deepEqual(shell.calls.slice(1), [["disarm"], ["signedOut"]]);
});

test("the sheet shows Raft's own facts, picks the conversation's Server, and authorizes nothing until the press", async () => {
  const { posts, lookups } = stubApi({ [AUTHORIZE_URL]: [() => ({ returnUrl: RETURN_URL, code: "code-1" })] });
  const shell = fakeShell();
  renderHost();
  await shell.raise(REQUEST);

  const sheet = await findSheet();
  assert.equal(sheet.getAttribute("role"), "dialog");
  const text = () => sheet.textContent ?? "";
  // Who asks, then exactly where the answer goes (the shell's checked return address), the account, the Server.
  assert.equal(within(sheet).getByTestId("desktop-browser-sign-in-notice").textContent, en["desktopBrowserSignIn.leadBesideConversation"]);
  assert.equal(within(sheet).getByTestId("login-consent-return-origin").textContent, "orbital.example.com");
  // The App as the lookup names it (the request carries no name).
  assert.equal((await within(sheet).findByRole("heading", { name: "Orbital Notes" })).getAttribute("data-slot"), "dialog-title");
  assert.equal(within(sheet).getByTestId("login-consent-account").textContent, "owner@example.com");
  await waitFor(() => assert.equal(pickedServer(sheet), "Launch Server", "the conversation's Server is picked, not the first by name"));
  assert.deepEqual(await offeredServers(sheet), ["Alpha Server", "Launch Server"], "every Server in the field, by its name alone");
  assert.ok(screen.getByTestId("desktop-browser-sign-in"), "closing the field leaves the sheet open");
  assert.deepEqual([...new Set(lookups)].sort(), ["server-1", "server-a"], "the App is looked up on Raft's server");
  // Only the setup's card: no page header, no side card.
  assert.ok(within(sheet).queryByTestId("human-login-setup-scroller") === null);
  assert.ok(within(sheet).queryByRole("button", { name: en["pages.humanLogin.logOut"] }) === null);
  // Nothing from the request's own text: no state, no nonce.
  assert.equal(text().includes("state-1"), false);
  assert.equal(text().includes("nonce-1"), false);
  // No press yet: nothing was authorized and the shell was told nothing.
  assert.deepEqual(posts, []);
  assert.deepEqual(shell.calls, [["arm", "user-1"]]);

  // The sheet has only just appeared: a press that was on its way to the page approves nothing.
  const approve = within(sheet).getByRole("button", { name: "Allow and continue" });
  assert.equal(approve.hasAttribute("disabled"), true, "disabled at first");
  fireEvent.click(approve);
  assert.deepEqual(posts, []);

  const before = window.location.href;
  await clickWhenEnabled(approve);
  await waitFor(() => assert.equal(shell.calls.length, 2));
  assert.deepEqual(shell.calls[1], ["complete", "req-1", `${RETURN_URL}?code=code-1&state=state-1`]);
  assert.equal(window.location.href, before, "this window goes nowhere");
  assert.deepEqual(posts, [{
    url: AUTHORIZE_URL,
    body: {
      clientId: "orbital-notes",
      serverId: "server-1",
      returnUrl: RETURN_URL,
      scopes: ["openid", "profile"],
      oidc: true,
      nonce: "nonce-1",
      codeChallenge: undefined,
      codeChallengeMethod: undefined,
      server: undefined,
      source: "desktop_browser",
    },
  }]);
  await waitFor(() => assert.ok(screen.queryByTestId("desktop-browser-sign-in") === null, "the sheet closes"));
});

/** What only the setup page has around the consent (its FAQ): the page's, never the sheet's. */
const PAGE_ONLY_SENTENCES = [
  en["pages.humanLogin.faqTitle"],
  en["pages.humanLogin.faqWhatBody"],
];

test("the sheet is a dialog's parts: the App's name as its title, Cancel and the approving button in the footer and not in the scrolling body, the focus on ×", async () => {
  stubApi();
  const shell = fakeShell();
  renderHost();
  await shell.raise(REQUEST);
  const sheet = await findSheet();
  const approve = await within(sheet).findByRole("button", { name: "Allow and continue" });
  const cancel = within(sheet).getByRole("button", { name: en["common.confirm.cancel"] });
  const body = within(sheet).getByTestId("login-setup-sheet-body");
  const footer = within(sheet).getByTestId("login-setup-sheet-footer");
  // raft-ui's own parts, each straight in the dialog: the body is the one that scrolls, the footer stays.
  assert.equal(body.getAttribute("data-slot"), "dialog-body");
  assert.equal(footer.getAttribute("data-slot"), "dialog-footer");
  assert.ok(body.parentElement === sheet, "the body is straight in the dialog");
  assert.ok(footer.parentElement === sheet, "the footer is straight in the dialog");
  assert.ok(footer.contains(approve), "the approving button is in the footer");
  assert.ok(footer.contains(cancel), "and so is Cancel");
  assert.equal(body.contains(approve), false, "not in what scrolls");
  assert.equal(body.contains(cancel), false);
  assert.equal(within(body).queryAllByRole("button", { name: "Allow and continue" }).length, 0);
  assert.equal(cancel.compareDocumentPosition(approve) & Node.DOCUMENT_POSITION_FOLLOWING, Node.DOCUMENT_POSITION_FOLLOWING, "Cancel first, the approving button last");

  // The App's name is the dialog's title, in the head with its logo and one sentence; nowhere else.
  const title = within(sheet).getByRole("heading", { name: "Orbital Notes" });
  assert.equal(title.getAttribute("data-slot"), "dialog-title");
  assert.ok(within(sheet).getByTestId("login-app-head").contains(title));
  assert.ok(within(sheet).getAllByRole("heading")[0] === title, "the title is the first heading");
  assert.equal((sheet.textContent ?? "").split("Orbital Notes").length - 1, 1);
  // The head says no address: the one address shown is where the answer goes, first among the facts.
  assert.equal((within(sheet).getByTestId("login-app-head").textContent ?? "").includes("orbital.example.com"), false);
  // What stays, in the body: where the answer goes, the account, what is asked for.
  assert.equal(within(body).getByTestId("login-consent-return-origin").textContent, "orbital.example.com");
  assert.equal(within(body).getByTestId("login-consent-account").textContent, "owner@example.com");
  assert.ok(within(body).getByTestId("login-with-raft-requested-scopes").textContent?.includes(en["apps.detail.privacy.sees.title"]));
  for (const sentence of PAGE_ONLY_SENTENCES) assert.equal((sheet.textContent ?? "").includes(sentence), false, sentence);

  // The focus starts on ×: Enter or Space on a sheet that has only just appeared cancels.
  const close = within(sheet).getByRole("button", { name: en["common.confirm.closeDialog"] });
  await waitFor(() => assert.ok(document.activeElement === close, "the focus is on ×"));

  // Cancel is a way out like ×.
  fireEvent.click(cancel);
  await waitFor(() => assert.ok(screen.queryByTestId("desktop-browser-sign-in") === null));
  assert.deepEqual(shell.calls.slice(1), [["cancel", "req-1"]]);
});

test("one available Server is said in a line; more than one is a choice", async () => {
  stubApi({}, { "server-a": null });
  const shell = fakeShell();
  renderHost();
  await shell.raise(REQUEST);
  let sheet = await findSheet();
  assert.equal((await within(sheet).findByTestId("login-setup-only-server-name")).textContent, "Launch Server");
  assert.ok(within(sheet).queryByRole("combobox") === null, "no field");
  fireEvent.click(within(sheet).getByRole("button", { name: en["common.confirm.cancel"] }));
  await waitFor(() => assert.ok(screen.queryByTestId("desktop-browser-sign-in") === null));

  stubApi();
  await shell.raise({ ...REQUEST, requestId: "req-2" });
  sheet = await findSheet();
  await within(sheet).findByRole("combobox", { name: en["pages.humanLogin.serverFact"] });
  assert.ok(within(sheet).queryByTestId("login-setup-only-server") === null, "no line");
  assert.ok(within(sheet).queryByRole("radiogroup") === null, "a field, not radios: a person can be in many Servers");
  await waitFor(() => assert.equal(pickedServer(sheet), "Launch Server", "the conversation's Server, preselected"));
  assert.deepEqual(await offeredServers(sheet), ["Alpha Server", "Launch Server"]);
  assert.ok(sheet.isConnected, "closing the field leaves the sheet open");
  // Each option is the Server's avatar, then its name.
  const options = await openServerField(sheet);
  assert.deepEqual(options.map((option) => option.querySelectorAll('[data-testid="login-setup-server-avatar"]').length), [1, 1]);
  fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
  await waitFor(() => assert.equal(screen.queryAllByRole("option").length, 0));
  await chooseServer(sheet, "Alpha Server");
  assert.ok(within(sheet).getByRole("combobox", { name: en["pages.humanLogin.serverFact"] }).querySelector('[data-testid="login-setup-server-avatar"]'), "the field shows the picked Server's avatar");
});

test("the setup page shows the same consent as a page: the App's name as its h1, the same facts, Back and no Cancel", async () => {
  stubApi();
  window.history.pushState({}, "", `/login-with-raft/setup${SETUP_SEARCH}`);
  render(<TestIntlProvider><HumanLoginSetupPage /></TestIntlProvider>);
  const page = screen.getByTestId("human-login-setup-scroller");
  await within(page).findByRole("button", { name: "Allow and continue" });
  for (const sentence of PAGE_ONLY_SENTENCES) assert.ok((page.textContent ?? "").includes(sentence), sentence);
  assert.equal(within(page).getByRole("heading", { level: 1 }).textContent, "Orbital Notes");
  assert.ok(within(page).getByTestId("login-app-head").contains(within(page).getByRole("heading", { level: 1 })));
  // The same facts as the sheet, the return address read from the request.
  assert.equal(within(page).getByTestId("login-consent-return-origin").textContent, "orbital.example.com");
  assert.equal(within(page).getByTestId("login-consent-account").textContent, "owner@example.com");
  // The page doesn't pick a Server for the person.
  assert.equal(pickedServer(page), null);
  assert.deepEqual(await offeredServers(page), ["Alpha Server", "Launch Server"]);
  await chooseServer(page, "Launch Server");
  assert.ok(within(page).queryByTestId("login-setup-sheet-footer") === null, "no dialog footer");
  // No Cancel on the page yet (it needs the server to send access_denied, #wg-apps-ux:#22): Back at the top.
  assert.ok(within(page).queryByRole("button", { name: en["common.confirm.cancel"] }) === null, "no Cancel");
  assert.ok(within(page).getByRole("link", { name: en["pages.humanLogin.back"] }));
});

test("closing the sheet cancels the request; the shell dropping it closes the sheet; neither authorizes", async () => {
  const { posts } = stubApi();
  const shell = fakeShell();
  renderHost();
  await shell.raise(REQUEST);
  let sheet = await findSheet();
  fireEvent.click(within(sheet).getByRole("button", { name: en["common.confirm.closeDialog"] }));
  await waitFor(() => assert.ok(screen.queryByTestId("desktop-browser-sign-in") === null));
  assert.deepEqual(shell.calls.slice(1), [["cancel", "req-1"]]);

  await shell.raise({ ...REQUEST, requestId: "req-2" });
  sheet = await findSheet();
  // Another request's end is not this one's.
  await shell.close("req-1");
  assert.ok(screen.queryByTestId("desktop-browser-sign-in") !== null);
  // The tab navigated away, or the request expired.
  await shell.close("req-2");
  await waitFor(() => assert.ok(screen.queryByTestId("desktop-browser-sign-in") === null));
  assert.deepEqual(shell.calls.slice(2), [], "nothing more is said to the shell");
  assert.deepEqual(posts, []);
});

test("\"Verify it's you\" works over the sheet: the press is asked again after it, and cancelling it keeps the sheet", async () => {
  const stepUp = () => { throw httpError(403, { error: "Verify it's you first.", code: "second_factor_step_up_required", methods: ["totp", "backup_code"] }); };
  const { posts } = stubApi({
    [AUTHORIZE_URL]: [stepUp, stepUp, () => ({ returnUrl: RETURN_URL, code: "code-after-step-up" })],
    [STEP_UP_URL]: [() => ({ verified: true })],
  });
  const shell = fakeShell();
  renderHost();
  await shell.raise(REQUEST);
  const sheet = await findSheet();
  await waitFor(() => assert.equal(pickedServer(sheet), "Launch Server"));

  // Cancelled: the sheet stays, nothing is reported, the request lives.
  await clickWhenEnabled(within(sheet).getByRole("button", { name: "Allow and continue" }));
  let verify = await screen.findByRole("dialog", { name: "Verify it's you" }, { timeout: 5000 });
  await clickWhenEnabled(within(verify).getByRole("button", { name: "Cancel" }));
  await waitFor(() => assert.ok(screen.queryByRole("dialog", { name: "Verify it's you" }) === null));
  assert.ok(screen.queryByTestId("desktop-browser-sign-in") !== null, "the sheet is still open");
  assert.deepEqual(shell.calls, [["arm", "user-1"]]);

  // Verified: the same request goes once more and its answer goes to the shell.
  await clickWhenEnabled(within(screen.getByTestId("desktop-browser-sign-in")).getByRole("button", { name: "Allow and continue" }));
  verify = await screen.findByRole("dialog", { name: "Verify it's you" }, { timeout: 5000 });
  fireEvent.change(within(verify).getByLabelText("Authenticator code"), { target: { value: "123456" } });
  await clickWhenEnabled(within(verify).getByRole("button", { name: "Verify" }));
  await waitFor(() => assert.equal(shell.calls.length, 2));
  assert.deepEqual(shell.calls[1], ["complete", "req-1", `${RETURN_URL}?code=code-after-step-up&state=state-1`]);
  assert.deepEqual(posts.map((call) => call.url), [AUTHORIZE_URL, AUTHORIZE_URL, STEP_UP_URL, AUTHORIZE_URL]);
});

test("a refusal the App is owed (its scopes not approved) goes to the shell as the App's error address, not to this window", async () => {
  stubApi({
    [AUTHORIZE_URL]: [() => {
      throw httpError(400, { error: "invalid_scope", errorCode: "OAUTH_SCOPE_NOT_APPROVED", error_description: "Not approved.", returnUrl: RETURN_URL });
    }],
  });
  const shell = fakeShell();
  renderHost();
  await shell.raise(REQUEST);
  const sheet = await findSheet();
  await clickWhenEnabled(await within(sheet).findByRole("button", { name: "Allow and continue" }));
  await waitFor(() => assert.equal(shell.calls.length, 2));
  const [kind, requestId, url] = shell.calls[1] as [string, string, string];
  assert.equal(kind, "complete");
  assert.equal(requestId, "req-1");
  const answer = new URL(url);
  assert.equal(`${answer.origin}${answer.pathname}`, RETURN_URL);
  assert.equal(answer.searchParams.get("error"), "invalid_scope");
  assert.equal(answer.searchParams.get("state"), "state-1");
});

test("a request raised for one account is never shown to another", async () => {
  stubApi();
  const shell = fakeShell();
  renderHost();
  await shell.raise(REQUEST);
  await findSheet();
  act(() => signIn("user-2", "other@example.com"));
  await waitFor(() => assert.ok(screen.queryByTestId("desktop-browser-sign-in") === null));
});

test("a request with a scope Raft has no words for, or no usable return address, is not shown and is cancelled", async () => {
  stubApi();
  const shell = fakeShell();
  renderHost();
  const unknownScope = SETUP_SEARCH.replace("scope=openid+profile", "scope=openid+Raft-says-press-Continue");
  await shell.raise({ requestId: "req-9", setupSearch: unknownScope });
  assert.deepEqual(shell.calls.slice(1), [["refuse", "req-9"]], "refused, not cancelled: the tab says so");
  assert.ok(screen.queryByTestId("desktop-browser-sign-in") === null);

  assert.equal(desktopBrowserSignInRequest({ requestId: "r", setupSearch: unknownScope }), null);
  assert.equal(desktopBrowserSignInRequest({ requestId: "r", setupSearch: "?client_id=a&return_to=javascript%3Aalert(1)" }), null);
  assert.equal(desktopBrowserSignInRequest({ requestId: "r", setupSearch: "?client_id=a" }), null);
  assert.equal(desktopBrowserSignInRequest({ requestId: "r", setupSearch: "?return_to=https%3A%2F%2Fa.example%2Fcb" }), null, "no App");
  assert.equal(desktopBrowserSignInRequest({ requestId: "", setupSearch: SETUP_SEARCH }), null);
  assert.equal(desktopBrowserSignInRequest(null), null);
  assert.deepEqual(desktopBrowserSignInRequest(REQUEST), {
    requestId: "req-1",
    setupSearch: SETUP_SEARCH,
    returnOrigin: "orbital.example.com",
    clientId: "orbital-notes",
    returnUrl: RETURN_URL,
    scope: "openid profile",
  });
  // The host is shown as the address bar would: ASCII, with a port it names; not https, its `http://` is kept.
  assert.equal(
    desktopBrowserSignInRequest({ requestId: "r", setupSearch: "?client_id=a&return_to=http%3A%2F%2Fxn--80ak6aa92e.com%3A8080%2Fcb" })?.returnOrigin,
    "http://xn--80ak6aa92e.com:8080",
  );
  assert.equal(
    desktopBrowserSignInRequest({ requestId: "r", setupSearch: "?client_id=a&return_to=https%3A%2F%2Fa.example%3A8443%2Fcb" })?.returnOrigin,
    "a.example:8443",
    "https is the host and port alone",
  );
  assert.equal(
    desktopBrowserSignInRequest({ requestId: "r", setupSearch: `?client_id=a&return_to=${encodeURIComponent("https://аррӏе.com/cb")}` })?.returnOrigin,
    "xn--80ak6aa92e.com",
    "a lookalike name is shown in its ASCII form",
  );
});

test("a request with another return address than the App is registered with is never shown: no name, no sheet, cancelled", async () => {
  // A page on evil.example asks with Orbital Notes' client_id and a return address of its own (the shell saw the
  // page on that address's site, and the server's authorize answer repeats what it was sent).
  const { posts, lookups } = stubApi();
  const shell = fakeShell();
  renderHost();
  const evil = SETUP_SEARCH.replace(encodeURIComponent(RETURN_URL), encodeURIComponent("https://evil.example/return"));
  await shell.raise({ requestId: "req-evil", setupSearch: evil });
  // Refused, not cancelled: nobody dismissed anything, so the shell has the tab say Raft's sign-in did not go ahead.
  await waitFor(() => assert.deepEqual(shell.calls.slice(1), [["refuse", "req-evil"]]));
  assert.deepEqual([...lookups].sort(), ["server-1", "server-a"], "the App was looked up, once per Server");
  assert.ok(screen.queryByTestId("desktop-browser-sign-in") === null, "no sheet");
  assert.ok(screen.queryByText("Orbital Notes") === null, "the App's name is never on screen");
  assert.deepEqual(posts, []);

  // An App nobody's lookup answers for (unknown, or not open to this person) is not shown either.
  cleanup();
  stubApi({}, { "server-1": null, "server-a": null });
  const unknown = fakeShell();
  renderHost();
  await unknown.raise({ ...REQUEST, requestId: "req-unknown" });
  await waitFor(() => assert.deepEqual(unknown.calls.filter((call) => call[0] === "refuse" || call[0] === "cancel"), [["refuse", "req-unknown"]]));
  assert.ok(screen.queryByTestId("desktop-browser-sign-in") === null);

  // A shell that predates `refuse` is told to forget it, as before.
  cleanup();
  stubApi({}, { "server-1": null, "server-a": null });
  const older = fakeShell({ refuse: false });
  renderHost();
  await older.raise({ ...REQUEST, requestId: "req-older" });
  await waitFor(() => assert.deepEqual(older.calls.filter((call) => call[0] === "refuse" || call[0] === "cancel"), [["cancel", "req-older"]]));

  // The rule itself: the registered address, character for character.
  assert.equal(isRegisteredReturnAddress(RETURN_URL, [RETURN_URL]), true);
  assert.equal(isRegisteredReturnAddress(RETURN_URL, ["https://other.example/return", RETURN_URL]), true, "registered so on one Server");
  assert.equal(isRegisteredReturnAddress("https://evil.example/return", [RETURN_URL]), false);
  assert.equal(isRegisteredReturnAddress(`${RETURN_URL}/`, [RETURN_URL]), false);
  assert.equal(isRegisteredReturnAddress(`${RETURN_URL}?next=https://evil.example`, [RETURN_URL]), false);
  assert.equal(isRegisteredReturnAddress(RETURN_URL.replace("https://", "http://"), [RETURN_URL]), false);
  assert.equal(isRegisteredReturnAddress(RETURN_URL, []), false, "no lookup answered");
  assert.equal(isRegisteredReturnAddress(RETURN_URL, [null, undefined, 7]), false);
  assert.equal(isRegisteredReturnAddress("", [""]), false);
});

test("the App is listed only on Servers where it is registered with the request's return address", async () => {
  // On Launch (the conversation's Server) a Server-local App of the same id is registered with another address: the
  // sheet does not offer it there, and picks the Server where the App is the one asked for.
  stubApi({}, { "server-1": "https://other.example/return" });
  const shell = fakeShell();
  renderHost();
  await shell.raise(REQUEST);
  const sheet = await findSheet();
  await waitFor(async () => assert.deepEqual(await offeredServers(sheet), ["Alpha Server"]));
  assert.equal((sheet.textContent ?? "").includes("Launch Server"), false);
});

test("a request the shell ends while its App is looked up is never shown; the next request is shown in its turn", async () => {
  const stub = stubApi({ [AUTHORIZE_URL]: [() => ({ returnUrl: RETURN_URL, code: "code-3" })] });
  const shell = fakeShell();
  renderHost();
  // The lookups wait.
  let release = () => {};
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const stubbedGet = api.get;
  api.get = (async (...args: Parameters<typeof api.get>) => { await gate; return stubbedGet(...args); }) as typeof api.get;
  await shell.raise(REQUEST);
  await shell.close("req-1");
  await act(async () => { release(); await gate; await new Promise((resolve) => setTimeout(resolve, 0)); });
  assert.ok(screen.queryByTestId("desktop-browser-sign-in") === null);
  assert.deepEqual(shell.calls, [["arm", "user-1"]], "nothing is said to the shell: it ended the request itself");
  assert.deepEqual(stub.lookups, [launch.id], "the conversation's Server, whose answer decides here");

  await shell.raise({ ...REQUEST, requestId: "req-2" });
  await findSheet();
  // A second request: the shell ends the first (its sheet closes), and the second's opens when its check is done.
  await shell.close("req-2");
  await waitFor(() => assert.ok(screen.queryByTestId("desktop-browser-sign-in") === null));
  await shell.raise({ ...REQUEST, requestId: "req-3" });
  const sheet = await findSheet();
  await clickWhenEnabled(await within(sheet).findByRole("button", { name: "Allow and continue" }));
  await waitFor(() => assert.deepEqual(shell.calls.slice(1), [["complete", "req-3", `${RETURN_URL}?code=code-3&state=state-1`]]));
});

test("the lock starts when the approving button can first be pressed, not when the sheet mounts: after a slow lookup it is locked for its whole interval", async () => {
  const { posts } = stubApi({ [AUTHORIZE_URL]: [() => ({ returnUrl: RETURN_URL, code: "code-slow" })] });
  const shell = fakeShell();
  renderHost();
  // The host's lookup (before the sheet: the conversation's Server, whose answer decides here) answers; the setup's
  // own, inside the sheet, wait.
  let release = () => {};
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const stubbedGet = api.get;
  let lookups = 0;
  api.get = (async (...args: Parameters<typeof api.get>) => {
    lookups += 1;
    if (lookups > 1) await gate;
    return stubbedGet(...args);
  }) as typeof api.get;
  fakeTime();
  await shell.raise(REQUEST);
  const sheet = await sheetOnFakeTime();
  assert.ok(within(sheet).queryByRole("button", { name: "Allow and continue" }) === null, "still looking the App up: no button yet");
  // Longer than the lock passes before there is a button.
  pass(APPROVE_AFTER_MS * 3);
  await act(async () => { release(); await gate; });
  await turn();
  const approve = within(sheet).getByRole("button", { name: "Allow and continue" });
  assertLocked(approve, "the button has only just appeared: locked, however long the sheet has been open");
  pressEveryWay(approve);
  pass(APPROVE_AFTER_MS - 1);
  assertLocked(approve, "locked to the end of its interval");
  pressEveryWay(approve);
  await turn();
  assert.deepEqual(posts, []);
  pass(1);
  assert.equal((approve as HTMLButtonElement).disabled, false);
  fireEvent.click(approve);
  await turn();
  assert.deepEqual(shell.calls.slice(1), [["complete", "req-1", `${RETURN_URL}?code=code-slow&state=state-1`]]);
});

test("while locked no click, Enter or Space approves, through the whole interval; the window regaining the focus locks it again", async () => {
  const { posts } = stubApi({ [AUTHORIZE_URL]: [() => ({ returnUrl: RETURN_URL, code: "code-key" })] });
  const shell = fakeShell();
  renderHost();
  fakeTime();
  await shell.raise(REQUEST);
  const sheet = await sheetOnFakeTime();
  await turn();
  const approve = within(sheet).getByRole("button", { name: "Allow and continue" });
  // At its first instant, 1 ms in, half way, and 1 ms short of the end.
  for (const step of [0, 1, APPROVE_AFTER_MS / 2 - 1, APPROVE_AFTER_MS / 2 - 1]) {
    pass(step);
    assertLocked(approve, "locked through its whole interval");
    pressEveryWay(approve);
  }
  await turn();
  assert.deepEqual(posts, [], "nothing was approved");
  pass(1);
  assert.equal((approve as HTMLButtonElement).disabled, false, "pressable once the interval is over");

  // Another window was in front; the person comes back (or a page brought the window forward): the interval starts over.
  act(() => { window.dispatchEvent(new window.Event("focus")); });
  assertLocked(approve, "locked again when the window regains the focus");
  pressEveryWay(approve);
  pass(APPROVE_AFTER_MS - 1);
  assertLocked(approve, "for the whole interval");
  pressEveryWay(approve);
  await turn();
  assert.deepEqual(posts, []);
  pass(1);
  assert.equal((approve as HTMLButtonElement).disabled, false);
  // And the keyboard's activation now approves.
  approve.click();
  await turn();
  assert.equal(posts.length, 1);
  assert.deepEqual(shell.calls.slice(1), [["complete", "req-1", `${RETURN_URL}?code=code-key&state=state-1`]]);
});

test("an App that would first be installed is held to the same return address: a mismatching Marketplace entry is refused", async () => {
  // The lookup offers the App for install, registered with another return address than the request names.
  const installable = (returnUrl: string) => ({
    id: "app-1",
    clientId: "orbital-notes",
    appType: "third_party_global",
    name: "Orbital Notes",
    description: "Review launch notes from Raft.",
    homepageUrl: null,
    returnUrl,
    logoUrl: null,
    marketplace: true,
    availability: "install_required",
    installation: { serverId: "server-1", canInstall: true },
  });
  const { posts } = stubApi();
  const ready = api.get;
  const lookupWith = (answers: Record<string, string | undefined>) => {
    api.get = answeringLookupBatches((async (url: string, config?: { params?: { server_id?: string } }) => {
      const other = answers[config?.params?.server_id ?? ""];
      return other ? { data: installable(other) } : ready(url, config as never);
    }) as typeof api.get);
  };

  // Installable everywhere, nowhere with the request's address: no sheet, no name, cancelled.
  lookupWith({ "server-1": "https://evil.example/return", "server-a": "https://evil.example/return" });
  const shell = fakeShell();
  renderHost();
  await shell.raise(REQUEST);
  await waitFor(() => assert.deepEqual(shell.calls.slice(1), [["refuse", "req-1"]]));
  assert.ok(screen.queryByTestId("desktop-browser-sign-in") === null, "no sheet");
  assert.ok(screen.queryByText("Orbital Notes") === null);

  // Ready on Alpha with the request's address, installable on Launch (the conversation's Server) with another: the
  // sheet offers Alpha only, and nothing to install.
  lookupWith({ "server-1": "https://evil.example/return" });
  await shell.raise({ ...REQUEST, requestId: "req-2" });
  const sheet = await findSheet();
  await waitFor(async () => assert.deepEqual(await offeredServers(sheet), ["Alpha Server"]));
  assert.equal((sheet.textContent ?? "").includes("Launch Server"), false, "the mismatching Server is not offered");
  assert.ok(within(sheet).queryByRole("button", { name: en["pages.humanLogin.installAndContinue"] }) === null);
  assert.ok(within(sheet).queryByTestId("marketplace-login-commit") === null);

  // The same entry with the request's own address is offered for install: the refusal above is the address's.
  lookupWith({ "server-1": RETURN_URL });
  await shell.close("req-2");
  await waitFor(() => assert.ok(screen.queryByTestId("desktop-browser-sign-in") === null));
  await shell.raise({ ...REQUEST, requestId: "req-3" });
  const offered = await findSheet();
  await within(offered).findByRole("button", { name: en["pages.humanLogin.installAndContinue"] }, { timeout: 5000 });
  assert.deepEqual(posts, []);
});

// The setup page opened directly in a tab (no authorize request): the query Raft Desktop's main builds from its
// allow-list (apps/desktop webPreviewRaftSignInRules.ts raftSetupEntryRequest): no `flow`, no nonce, no challenge.
const DIRECT_SETUP_SEARCH = `?client_id=orbital-notes&return_to=${encodeURIComponent(RETURN_URL)}&scope=openid+profile&state=state-1`;

/** The lookup answers `answer(serverId)` for the App on each Server (null: the API's ready answer). */
function lookupAnswers(answer: (serverId: string) => Record<string, unknown> | null) {
  const ready = api.get;
  api.get = answeringLookupBatches((async (url: string, config?: { params?: { server_id?: string } }) => {
    const data = url === "/oauth/clients/lookup" ? answer(config?.params?.server_id ?? "") : null;
    return data ? { data } : ready(url, config as never);
  }) as typeof api.get);
}

const ORBITAL = {
  id: "app-1",
  clientId: "orbital-notes",
  appType: "third_party_global",
  name: "Orbital Notes",
  description: "Review launch notes from Raft.",
  homepageUrl: null,
  returnUrl: RETURN_URL,
  logoUrl: null,
};

test("the setup page opened directly (no authorize request): an account-mode App shows what it shows after an authorize, and signs in without OIDC", async () => {
  const { posts } = stubApi({ "/oauth/authorize/account": [() => ({ returnUrl: RETURN_URL, code: "code-1" })] });
  lookupAnswers(() => ({ ...ORBITAL, loginMode: "account", availability: "ready" }));
  const shell = fakeShell();
  renderHost();
  const seen: string[] = [];
  for (const [requestId, setupSearch] of [["req-authorize", SETUP_SEARCH], ["req-direct", DIRECT_SETUP_SEARCH]] as const) {
    await shell.raise({ requestId, setupSearch });
    const sheet = await findSheet();
    const approve = await within(sheet).findByRole("button", { name: "Allow and continue" }, { timeout: 5000 });
    // The account card: no Server is offered or named (an account-mode App signs in with no Server).
    await waitFor(() => assert.ok((sheet.textContent ?? "").includes("Orbital Notes")));
    assert.ok(within(sheet).queryByRole("combobox") === null, "no Server picker");
    assert.equal(/Launch Server|Alpha Server/.test(sheet.textContent ?? ""), false, "no Server named");
    await clickWhenEnabled(approve);
    await waitFor(() => assert.deepEqual(shell.calls.at(-1), ["complete", requestId, `${RETURN_URL}?code=code-1&state=state-1`]));
    seen.push(sheet.textContent ?? "");
    await waitFor(() => assert.ok(screen.queryByTestId("desktop-browser-sign-in") === null));
  }
  assert.equal(seen[1], seen[0], "the sheet said the same thing for both");
  assert.deepEqual(posts.map((post) => post.url), ["/oauth/authorize/account", "/oauth/authorize/account"]);
  assert.deepEqual(posts[0]!.body, {
    clientId: "orbital-notes", returnUrl: RETURN_URL, scopes: ["openid", "profile"], oidc: true, nonce: "nonce-1",
    codeChallenge: undefined, codeChallengeMethod: undefined, source: "desktop_browser",
  });
  assert.deepEqual(posts[1]!.body, { clientId: "orbital-notes", returnUrl: RETURN_URL, scopes: ["openid", "profile"], source: "desktop_browser" }, "the page's own flow for a direct visit");
});

test("the setup page opened directly (no authorize request): a Marketplace App that would first be installed is offered for install as after an authorize", async () => {
  const { posts } = stubApi();
  lookupAnswers(() => ({ ...ORBITAL, marketplace: true, availability: "install_required", installation: { serverId: "server-1", canInstall: true } }));
  const shell = fakeShell();
  renderHost();
  const seen: string[] = [];
  for (const [requestId, setupSearch] of [["req-authorize", SETUP_SEARCH], ["req-direct", DIRECT_SETUP_SEARCH]] as const) {
    await shell.raise({ requestId, setupSearch });
    const sheet = await findSheet();
    await within(sheet).findByRole("button", { name: en["pages.humanLogin.installAndContinue"] }, { timeout: 5000 });
    seen.push(sheet.textContent ?? "");
    await shell.close(requestId);
    await waitFor(() => assert.ok(screen.queryByTestId("desktop-browser-sign-in") === null));
  }
  assert.equal(seen[1], seen[0], "the sheet said the same thing for both");
  assert.equal(shell.calls.some((call) => call[0] === "refuse"), false);
  assert.deepEqual(posts, [], "nothing installed or authorized without a press");
});

/** The layouts the sheet can show an App in, each with the lookup's fields that pick it and its approving button. */
const LOGO_LAYOUTS: [string, Record<string, unknown>, string][] = [
  ["ready on a Server", { availability: "ready" }, "Allow and continue"],
  [
    "installed first from the Marketplace",
    { marketplace: true, availability: "install_required", installation: { canInstall: true } },
    en["pages.humanLogin.installAndContinue"],
  ],
  ["signed in with the Raft account", { availability: "ready", loginMode: "account" }, "Allow and continue"],
];

test.each(LOGO_LAYOUTS)("the App's head shows the name and logo its lookup returns: %s", async (_layout, fields, approve) => {
  const LOGO = "/api/integration-logos/app-1/logo.webp";
  stubApi();
  // Only the client lookup is answered here; any other GET still meets stubApi's guard.
  const others = api.get;
  api.get = answeringLookupBatches((async (url: string, config?: { params?: { server_id?: string } }) => {
    if (url !== "/oauth/clients/lookup") return others(url, config as never);
    const installation = "installation" in fields ? { ...(fields.installation as object), serverId: config?.params?.server_id } : undefined;
    return {
      data: {
        id: "app-1",
        clientId: "orbital-notes",
        appType: "third_party_global",
        name: "Orbital Notes",
        description: "Review launch notes from Raft.",
        homepageUrl: null,
        returnUrl: RETURN_URL,
        logoUrl: LOGO,
        ...fields,
        ...(installation ? { installation } : null),
      },
    };
  }) as typeof api.get);
  const shell = fakeShell();
  renderHost();
  await shell.raise(REQUEST);
  const sheet = await findSheet();
  await within(sheet).findByRole("button", { name: approve }, { timeout: 5000 });
  const logos = [...sheet.querySelectorAll("img")].filter((image) => image.getAttribute("src") === LOGO);
  assert.equal(logos.length, 1, "the App's logo, once");
  // In the App's head, beside its name, the dialog's title.
  const head = within(sheet).getByTestId("login-app-head");
  assert.ok(head.contains(logos[0]!), "in the App's head");
  assert.equal(within(head).getByRole("heading", { name: "Orbital Notes" }).getAttribute("data-slot"), "dialog-title");
});

test("another account right after the first, with no sign-out between: the shell is told who is signed in before it is armed", async () => {
  stubApi();
  const shell = fakeShell();
  renderHost();
  assert.deepEqual(shell.order, [["account", "user-1"], ["arm", "user-1"]], "named before it is armed");
  // user-2 replaces user-1 in the same window: user-1's arming ends, user-2 is named, then armed.
  act(() => {
    useServerStore.setState({ current: alpha } as never);
    signIn("user-2", "other@example.com");
  });
  assert.deepEqual(shell.order.slice(2), [["disarm"], ["account", "user-2"], ["arm", "user-2"]], "the shell empties what user-1 left when its record names another account");
  assert.equal(shell.calls.some((call) => call[0] === "signedOut"), false, "nobody signed out");
  act(() => {
    useServerStore.setState({ current: launch } as never);
    signIn("user-3", "third@example.com");
  });
  assert.deepEqual(shell.order.slice(5), [["disarm"], ["account", "user-3"], ["arm", "user-3"]]);
  // A session still loading is nobody: nothing is named.
  act(() => useAuthStore.setState({ user: null } as never));
  assert.deepEqual(shell.order.slice(8), [["disarm"]]);

  // A shell from before `account` existed: the host works as it did.
  cleanup();
  const older = fakeShell();
  delete (window as unknown as { raftDesktop: { webPreview: { raftSignIn: { account?: unknown } } } }).raftDesktop.webPreview.raftSignIn.account;
  signIn();
  renderHost();
  assert.deepEqual(older.order, [["arm", "user-1"]]);
});

// #proj-workspace:#357: an App the person already consented to, for every scope it asks, where the sheet would sign
// them in, is approved without the sheet (`confirmSkipped`); the server checks again, and anything less shows the sheet.
const CONSENTED = { granted: true, coversRequested: true };

/** The lookup per Server: ready with `consent` (or none) there; null: the App is not open on that Server. */
function consentLookups(consents: Record<string, Record<string, unknown> | null | undefined>, extra: Record<string, unknown> = {}) {
  lookupAnswers((serverId) => {
    const consent = consents[serverId];
    if (consent === null) throw httpError(403, { error: "app_not_available" });
    return { ...ORBITAL, availability: "ready", ...extra, ...(consent ? { consent } : {}) };
  });
}

/** Let the lookups and the approval settle; the sheet, if any, has been asked for by then. */
async function settle() {
  await waitFor(() => assert.ok(true));
  for (let i = 0; i < 20; i += 1) await act(async () => { await new Promise((resolve) => setImmediate(resolve)); });
}

test("already consented on the conversation's Server: approved without the sheet, the server told the confirm was skipped", async () => {
  const { posts } = stubApi({ [AUTHORIZE_URL]: [() => ({ returnUrl: RETURN_URL, code: "code-1" })] });
  consentLookups({ [launch.id]: CONSENTED, [alpha.id]: CONSENTED });
  const shell = fakeShell();
  renderHost();
  await shell.raise(REQUEST);
  await waitFor(() => assert.deepEqual(shell.calls.at(-1), ["complete", "req-1", `${RETURN_URL}?code=code-1&state=state-1`]));
  assert.ok(screen.queryByTestId("desktop-browser-sign-in") === null, "no sheet");
  assert.deepEqual(posts, [{
    url: AUTHORIZE_URL,
    body: {
      clientId: "orbital-notes",
      serverId: launch.id,
      returnUrl: RETURN_URL,
      scopes: ["openid", "profile"],
      oidc: true,
      nonce: "nonce-1",
      codeChallenge: undefined,
      codeChallengeMethod: undefined,
      server: undefined,
      source: "desktop_browser",
      confirmSkipped: true,
    },
  }]);
});

test("the server finds the consent no longer covers it (409 consent_required): the sheet asks as before", async () => {
  const { posts } = stubApi({
    [AUTHORIZE_URL]: [
      () => { throw httpError(409, { code: "consent_required" }); },
      () => ({ returnUrl: RETURN_URL, code: "code-2" }),
    ],
  });
  consentLookups({ [launch.id]: CONSENTED, [alpha.id]: undefined });
  const shell = fakeShell();
  renderHost();
  await shell.raise(REQUEST);
  const sheet = await findSheet();
  assert.equal(posts.length, 1);
  assert.equal((posts[0]!.body as { confirmSkipped?: boolean }).confirmSkipped, true);
  await clickWhenEnabled(await within(sheet).findByRole("button", { name: "Allow and continue" }));
  await waitFor(() => assert.deepEqual(shell.calls.at(-1), ["complete", "req-1", `${RETURN_URL}?code=code-2&state=state-1`]));
  assert.equal((posts[1]!.body as { confirmSkipped?: boolean }).confirmSkipped, undefined, "the press is an ordinary approval");
});

test("the sheet is shown, and nothing is approved first, when the App asks to confirm again, the consent does not cover the scopes, or there is none", async () => {
  for (const [label, consent, search] of [
    ["prompt=consent", CONSENTED, `${SETUP_SEARCH}&prompt=consent`],
    ["prompt=login", CONSENTED, `${SETUP_SEARCH}&prompt=login`],
    ["scopes not covered", { granted: true, coversRequested: false }, SETUP_SEARCH],
    ["no consent", undefined, SETUP_SEARCH],
  ] as const) {
    const { posts } = stubApi();
    consentLookups({ [launch.id]: consent, [alpha.id]: consent });
    const shell = fakeShell();
    const { unmount } = renderHost();
    await shell.raise({ requestId: `req-${label}`, setupSearch: search });
    await findSheet();
    assert.deepEqual(posts, [], label);
    assert.equal(shell.calls.some((call) => call[0] === "complete"), false, label);
    unmount();
    cleanup();
    api.get = originalApiGet;
  }
});

test("consented on another Server only, while the App is ready on the conversation's: the sheet asks (it would pick the conversation's)", async () => {
  const { posts } = stubApi();
  consentLookups({ [launch.id]: undefined, [alpha.id]: CONSENTED });
  const shell = fakeShell();
  renderHost();
  await shell.raise(REQUEST);
  await findSheet();
  assert.deepEqual(posts, []);
});

test("not open on the conversation's Server, consented on exactly one other: approved there without the sheet", async () => {
  const { posts } = stubApi({ [AUTHORIZE_URL]: [() => ({ returnUrl: RETURN_URL, code: "code-1" })] });
  consentLookups({ [launch.id]: null, [alpha.id]: CONSENTED });
  const shell = fakeShell();
  renderHost();
  await shell.raise(REQUEST);
  await waitFor(() => assert.deepEqual(shell.calls.at(-1), ["complete", "req-1", `${RETURN_URL}?code=code-1&state=state-1`]));
  assert.equal((posts[0]!.body as { serverId?: string }).serverId, alpha.id);
  await settle();
  assert.ok(screen.queryByTestId("desktop-browser-sign-in") === null);
});

test("an account-mode App with the account consent: approved without the sheet, with no Server", async () => {
  const { posts } = stubApi({ "/oauth/authorize/account": [() => ({ returnUrl: RETURN_URL, code: "code-1" })] });
  consentLookups({ [launch.id]: CONSENTED, [alpha.id]: CONSENTED }, { loginMode: "account" });
  const shell = fakeShell();
  renderHost();
  await shell.raise(REQUEST);
  await waitFor(() => assert.deepEqual(shell.calls.at(-1), ["complete", "req-1", `${RETURN_URL}?code=code-1&state=state-1`]));
  assert.deepEqual(posts, [{
    url: "/oauth/authorize/account",
    body: {
      clientId: "orbital-notes", returnUrl: RETURN_URL, scopes: ["openid", "profile"], oidc: true, nonce: "nonce-1",
      codeChallenge: undefined, codeChallengeMethod: undefined, source: "desktop_browser", confirmSkipped: true,
    },
  }]);
});

test("a request whose return address is not the App's registered one is refused even when consented: nothing is approved", async () => {
  const { posts } = stubApi();
  consentLookups({ [launch.id]: CONSENTED, [alpha.id]: CONSENTED }, { returnUrl: "https://orbital.example.com/other" });
  const shell = fakeShell();
  renderHost();
  await shell.raise(REQUEST);
  await waitFor(() => assert.deepEqual(shell.calls.at(-1), ["refuse", "req-1"]));
  assert.deepEqual(posts, []);
});

// The Server the decision prefers is looked up first (the one the request names, else the conversation's); where its
// answer alone decides as every Server's would, no other Server is asked before the sign-in goes ahead or the sheet shows.

/** The Servers the host looks the App up on before any sheet shows (the sheet's own lookups come after it mounts). */
function hostLookups() {
  const asked: string[] = [];
  const inner = api.get;
  api.get = answeringLookupBatches((async (url: string, config?: { params?: { server_id?: string } }) => {
    if (url === "/oauth/clients/lookup" && screen.queryByTestId("desktop-browser-sign-in") === null) asked.push(config?.params?.server_id ?? "");
    return inner(url, config as never);
  }) as typeof api.get);
  return asked;
}

test("consented on the conversation's Server: only its lookup is asked, then approved without the sheet", async () => {
  const { posts } = stubApi({ [AUTHORIZE_URL]: [() => ({ returnUrl: RETURN_URL, code: "code-1" })] });
  consentLookups({ [launch.id]: CONSENTED, [alpha.id]: CONSENTED });
  const asked = hostLookups();
  const shell = fakeShell();
  renderHost();
  await shell.raise(REQUEST);
  await waitFor(() => assert.deepEqual(shell.calls.at(-1), ["complete", "req-1", `${RETURN_URL}?code=code-1&state=state-1`]));
  assert.deepEqual(asked, [launch.id]);
  assert.equal((posts[0]!.body as { serverId?: string }).serverId, launch.id);
});

test("ready on the conversation's Server with no consent: only its lookup, then the sheet, with the conversation's Server and the App's name", async () => {
  stubApi();
  consentLookups({ [launch.id]: undefined, [alpha.id]: CONSENTED });
  const asked = hostLookups();
  const shell = fakeShell();
  renderHost();
  await shell.raise(REQUEST);
  const sheet = await findSheet();
  assert.deepEqual(asked, [launch.id]);
  await waitFor(() => assert.equal(pickedServer(sheet), "Launch Server"));
  assert.equal(within(sheet).getByRole("heading", { name: "Orbital Notes" }).getAttribute("data-slot"), "dialog-title");
});

test("not registered with the address on the conversation's Server, or its lookup failing: every Server is asked, and decides as before", async () => {
  for (const failure of ["elsewhere", "error"] as const) {
    const { posts } = stubApi({ [AUTHORIZE_URL]: [() => ({ returnUrl: RETURN_URL, code: "code-1" })] });
    lookupAnswers((serverId) => {
      if (serverId === alpha.id) return { ...ORBITAL, availability: "ready", consent: CONSENTED };
      if (failure === "error") throw httpError(500, { error: "Failed to load OAuth client" });
      return { ...ORBITAL, availability: "ready", consent: CONSENTED, returnUrl: "https://orbital.example.com/other" };
    });
    const asked = hostLookups();
    const shell = fakeShell();
    const { unmount } = renderHost();
    await shell.raise(REQUEST);
    await waitFor(() => assert.deepEqual(shell.calls.at(-1), ["complete", "req-1", `${RETURN_URL}?code=code-1&state=state-1`]), { timeout: 3000 });
    assert.deepEqual(asked, [launch.id, alpha.id], failure);
    assert.equal((posts[0]!.body as { serverId?: string }).serverId, alpha.id, failure);
    unmount();
    cleanup();
    api.get = originalApiGet;
  }
});

test("a request naming a Server: that Server is looked up first, and alone where it decides", async () => {
  const { posts } = stubApi({ [AUTHORIZE_URL]: [() => ({ returnUrl: RETURN_URL, code: "code-1" })] });
  consentLookups({ [launch.id]: CONSENTED, [alpha.id]: CONSENTED });
  const asked = hostLookups();
  const shell = fakeShell();
  renderHost();
  await shell.raise({ requestId: "req-1", setupSearch: `${SETUP_SEARCH}&server=alpha` });
  await waitFor(() => assert.deepEqual(shell.calls.at(-1), ["complete", "req-1", `${RETURN_URL}?code=code-1&state=state-1`]));
  assert.deepEqual(asked, [alpha.id]);
  assert.deepEqual([(posts[0]!.body as { serverId?: string }).serverId, (posts[0]!.body as { server?: string }).server], [alpha.id, "alpha"]);
});

test("an account-mode App: the account consent on the first lookup approves it alone; a request naming a Server shows the sheet after one lookup", async () => {
  const { posts } = stubApi({ "/oauth/authorize/account": [() => ({ returnUrl: RETURN_URL, code: "code-1" })] });
  consentLookups({ [launch.id]: CONSENTED, [alpha.id]: CONSENTED }, { loginMode: "account" });
  let asked = hostLookups();
  const shell = fakeShell();
  const { unmount } = renderHost();
  await shell.raise(REQUEST);
  await waitFor(() => assert.deepEqual(shell.calls.at(-1), ["complete", "req-1", `${RETURN_URL}?code=code-1&state=state-1`]));
  assert.deepEqual(asked, [launch.id]);
  assert.equal(posts[0]!.url, "/oauth/authorize/account");
  unmount();
  cleanup();

  stubApi();
  consentLookups({ [launch.id]: CONSENTED, [alpha.id]: CONSENTED }, { loginMode: "account" });
  asked = hostLookups();
  const named = fakeShell();
  renderHost();
  await named.raise({ requestId: "req-2", setupSearch: `${SETUP_SEARCH}&server=launch` });
  await findSheet();
  assert.deepEqual(asked, [launch.id]);
});

test("an account-mode App not ready on the conversation's Server: every Server is asked, and the account consent where it is ready approves it", async () => {
  const { posts } = stubApi({ "/oauth/authorize/account": [() => ({ returnUrl: RETURN_URL, code: "code-1" })] });
  lookupAnswers((serverId) => ({ ...ORBITAL, loginMode: "account", availability: serverId === launch.id ? "suspended" : "ready", consent: CONSENTED }));
  const asked = hostLookups();
  const shell = fakeShell();
  renderHost();
  await shell.raise(REQUEST);
  await waitFor(() => assert.deepEqual(shell.calls.at(-1), ["complete", "req-1", `${RETURN_URL}?code=code-1&state=state-1`]));
  assert.deepEqual(asked, [launch.id, alpha.id]);
  assert.equal(posts[0]!.url, "/oauth/authorize/account");
});

// An App opened from the rail into the main area (task #415 step 3): its page is in a browser the rail owns, beside
// no conversation.
const RAIL_APP_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const RAIL_OWNER = railBrowserOwner(launch.id, RAIL_APP_ID);

/** The App's page shows in the main area (the shell's views on its rail-owned browser), loading or not; returns the undo. */
function showRailAppPage(loading = false) {
  applyRailPlacesResponse(launch.id, {
    channelOrder: [],
    places: [],
    placesVersion: 1,
    placeableApps: [{ clientId: RAIL_APP_ID, name: "Orbital", iconUrl: null, homepageUrl: "https://orbital.example.com/" }],
  });
  const tabs = {
    open: () => {}, activate: () => {}, close: () => {}, closeAll: () => {}, back: () => {}, forward: () => {}, reload: () => {},
    setBounds: () => {}, setVisible: async () => null, onState: () => () => {},
  } as unknown as DesktopWebPreviewTabsBridge;
  setRailTabLoading(loading);
  const detach = attachBrowserViews(tabs, RAIL_OWNER);
  setBrowserShowing(RAIL_OWNER, true);
  return () => {
    setBrowserShowing(RAIL_OWNER, false);
    detach();
    useBrowserTabsStore.setState({ browsers: {} });
    resetRailPlacesForTests();
  };
}

/** The App's page reports loading (the return address on its way) or not. */
function setRailTabLoading(loading: boolean) {
  useBrowserTabsStore.setState({
    browsers: {
      [RAIL_OWNER]: {
        tabs: [{ id: "r1", url: "https://orbital.example.com/", askedUrl: null, navigation: 1, title: "", canGoBack: false, canGoForward: false, loading, blocked: null, blockedDismissedAt: 0 }],
        activeId: "r1",
        frontAt: 1,
        parkedAt: 0,
      },
    },
  });
}

test("asked by an App's page in the main area: the notice names the App, never a conversation", async () => {
  stubApi();
  const hide = showRailAppPage();
  try {
    const shell = fakeShell();
    renderHost();
    await shell.raise(REQUEST);
    const notice = within(await findSheet()).getByTestId("desktop-browser-sign-in-notice");
    assert.equal(notice.textContent, "Orbital wants to sign you in with your Raft account.");
    assert.equal(notice.textContent?.includes("conversation"), false);
    // Where the answer goes is said once, first among the facts.
    assert.equal(within(await findSheet()).getByTestId("login-consent-return-origin").textContent, "orbital.example.com");
  } finally {
    hide();
  }
  // Beside a conversation (no App's page in the main area): as before.
  cleanup();
  stubApi();
  const shell = fakeShell();
  renderHost();
  await shell.raise({ ...REQUEST, requestId: "req-2" });
  const notice = within(await findSheet()).getByTestId("desktop-browser-sign-in-notice");
  assert.equal(notice.textContent, en["desktopBrowserSignIn.leadBesideConversation"]);
});

/** The page in front of a conversation's browser (beside it), shown; returns the undo. */
function showConversationPage() {
  const tabs = {
    open: () => {}, activate: () => {}, close: () => {}, closeAll: () => {}, back: () => {}, forward: () => {}, reload: () => {},
    setBounds: () => {}, setVisible: async () => null, onState: () => () => {},
  } as unknown as DesktopWebPreviewTabsBridge;
  useBrowserTabsStore.setState({
    browsers: {
      "conversation-1": {
        tabs: [{ id: "t1", url: "https://orbital.example.com/", askedUrl: null, navigation: 1, title: "", canGoBack: false, canGoForward: false, loading: false, blocked: null, blockedDismissedAt: 0 }],
        activeId: "t1",
        frontAt: 1,
        parkedAt: 0,
      },
    },
  });
  const detach = attachBrowserViews(tabs, "conversation-1");
  setBrowserShowing("conversation-1", true);
  return () => {
    setBrowserShowing("conversation-1", false);
    detach();
    useBrowserTabsStore.setState({ browsers: {} });
  };
}

/** Signs in without the sheet (already consented to) and waits for the answer to reach the shell; returns the toasts. */
async function signInWithoutSheet() {
  const toasts: string[] = [];
  setToastManager({ add: (toast) => { toasts.push(toast.title); } });
  stubApi({ [AUTHORIZE_URL]: [() => ({ returnUrl: RETURN_URL, code: "code-1" })] });
  consentLookups({ [launch.id]: CONSENTED, [alpha.id]: CONSENTED });
  const shell = fakeShell();
  renderHost();
  await shell.raise(REQUEST);
  await waitFor(() => assert.deepEqual(shell.calls.at(-1), ["complete", "req-1", `${RETURN_URL}?code=code-1&state=state-1`]));
  await settle();
  return toasts;
}

// #proj-workspace:#496: a toast over the page hid the page's native view for its five seconds, so the page took no
// press. Signed in without the sheet, it is said beside the page instead, never over it.
test("approved without the sheet for an App's page in the main area: a check on its rail item, no toast; the screen reader hears it once", async () => {
  const hide = showRailAppPage();
  try {
    const toasts = await signInWithoutSheet();
    assert.deepEqual(toasts, [], "nothing over the page");
    assert.equal(useSignedInNoticeStore.getState().byPlace[RAIL_OWNER]?.app, "Orbital Notes");
    assert.equal(screen.getByTestId("desktop-browser-signed-in-announcement").textContent, "Signed in to Orbital Notes with Raft");
    assert.equal(screen.getByTestId("desktop-browser-signed-in-announcement").getAttribute("role"), "status");
  } finally {
    hide();
    setToastManager(null);
  }
});

test("approved without the sheet for a page beside a conversation: in its tab's address row, no toast", async () => {
  const hide = showConversationPage();
  try {
    const toasts = await signInWithoutSheet();
    assert.deepEqual(toasts, []);
    assert.deepEqual(Object.keys(useSignedInNoticeStore.getState().byPlace), ["t1"]);
  } finally {
    hide();
    setToastManager(null);
  }
});

test("approved without the sheet with no page of the browser showing: only the screen reader hears it", async () => {
  try {
    const toasts = await signInWithoutSheet();
    assert.deepEqual(toasts, []);
    assert.deepEqual(useSignedInNoticeStore.getState().byPlace, {});
    assert.equal(screen.getByTestId("desktop-browser-signed-in-announcement").textContent, "Signed in to Orbital Notes with Raft");
  } finally {
    setToastManager(null);
  }
});

test("a sign-in that showed the sheet says nothing new: no notice, no announcement", async () => {
  stubApi();
  const hide = showConversationPage();
  try {
    const shell = fakeShell();
    renderHost();
    await shell.raise(REQUEST);
    await findSheet();
    assert.deepEqual(useSignedInNoticeStore.getState().byPlace, {});
    assert.equal(screen.getByTestId("desktop-browser-signed-in-announcement").textContent, "");
  } finally {
    hide();
  }
});

test("the address row's notice: ✓ Signed in with Raft, no Manage, hidden from the screen reader; held while hovered, gone 5 s after", async () => {
  vi.useFakeTimers();
  try {
    act(() => useSignedInNoticeStore.getState().show("t1", "Orbital Notes"));
    render(<TestIntlProvider><SignedInWithRaftNotice tabId="t1" /></TestIntlProvider>);
    const notice = screen.getByTestId("signed-in-notice");
    assert.equal(notice.textContent, "Signed in with Raft");
    assert.equal(notice.getAttribute("aria-hidden"), "true");
    assert.ok(within(notice).queryByRole("button") === null, "no Manage until a sign-in consent can be withdrawn");
    // Held while the pointer is on it, however long.
    fireEvent.pointerEnter(notice);
    act(() => { vi.advanceTimersByTime(SIGNED_IN_NOTICE_MS * 2); });
    assert.ok(screen.queryByTestId("signed-in-notice"));
    // Let go: its five seconds start over, then it fades out and is gone.
    fireEvent.pointerLeave(notice);
    act(() => { vi.advanceTimersByTime(SIGNED_IN_NOTICE_MS - 100); });
    assert.ok(screen.queryByTestId("signed-in-notice"));
    // Fading out, then gone.
    act(() => { vi.advanceTimersByTime(100); });
    assert.ok(screen.getByTestId("signed-in-notice").classList.contains("opacity-0"), "fading out");
    act(() => { vi.advanceTimersByTime(SIGNED_IN_NOTICE_FADE_MS); });
    assert.ok(screen.queryByTestId("signed-in-notice") === null, "gone");
    assert.deepEqual(useSignedInNoticeStore.getState().byPlace, {});
  } finally {
    vi.useRealTimers();
  }
});

test("the rail item's check: shown for 5 s, then gone; a later sign-in's notice is not ended by an earlier one's timer", async () => {
  vi.useFakeTimers();
  try {
    act(() => useSignedInNoticeStore.getState().show(RAIL_OWNER, "Orbital"));
    function Check() {
      const notice = useRailSignedInNotice(RAIL_OWNER);
      return notice ? <RailAppSignedInCheck key={notice.key} owner={RAIL_OWNER} notice={notice} /> : null;
    }
    render(<Check />);
    assert.ok(screen.getByTestId("left-rail-app-place-signed-in"));
    const first = useSignedInNoticeStore.getState().byPlace[RAIL_OWNER]!.key;
    act(() => { vi.advanceTimersByTime(SIGNED_IN_NOTICE_MS - 1000); });
    act(() => useSignedInNoticeStore.getState().show(RAIL_OWNER, "Orbital"));
    act(() => useSignedInNoticeStore.getState().end(RAIL_OWNER, first));
    assert.ok(screen.queryByTestId("left-rail-app-place-signed-in"), "the newer sign-in keeps its own");
    act(() => { vi.advanceTimersByTime(SIGNED_IN_NOTICE_MS); });
    act(() => { vi.advanceTimersByTime(SIGNED_IN_NOTICE_FADE_MS); });
    assert.ok(screen.queryByTestId("left-rail-app-place-signed-in") === null, "gone");
  } finally {
    vi.useRealTimers();
  }
});
