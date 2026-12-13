// What a password change or reset disconnects, named before it is submitted
// (#triage:#605; server services/securityRevokePreview.ts): Settings ›
// Account › Change password reads GET /me/sessions/disconnect-preview
// (password_change) when the form opens; the reset link's page, signed out,
// reads POST /auth/reset-password/disconnect-preview with the link's token.
// Something affected: a warning naming each Computer (server, agents) and
// how to reconnect; agent keys are never shown, so agent keys alone count as
// nothing affected. Nothing affected: only that it signs you out everywhere. Still reading or the read failed: the general line as
// before. A reset link of a person with two-step verification on reads totals
// only: how many, to see which after signing in. The API is stubbed at the axios client.
import assert from "node:assert/strict";
import "../../../../tests/helpers/domSetup";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter } from "react-router-dom";

import api from "../../../api/client";
import ResetPasswordPage from "../../../components/auth/ResetPasswordPage";
import { __resetAuthProvidersForTest } from "../../../hooks/useAuthProviders";
import { IntlProviderWrapper } from "../../../i18n/IntlProviderWrapper";
import { LocaleProvider } from "../../../i18n/LocaleProvider";
import { en } from "../../../i18n/messages/en";
import { useAuthStore } from "../../../store/authStore";
import { AccountSection } from "../account/AccountSection";

const originalGet = api.get;
const originalPost = api.post;
const originalPatch = api.patch;

afterEach(() => {
  cleanup();
  api.get = originalGet;
  api.post = originalPost;
  api.patch = originalPatch;
  __resetAuthProvidersForTest();
  useAuthStore.setState({ user: null } as never);
});

const SERVER_ID = "44444444-4444-4444-8444-444444444444";
const NAMED = {
  computers: [{ id: "c1", name: "studio-mac", serverId: SERVER_ID, serverName: "Acme", agentCount: 3 }],
  agentKeys: 2,
};
const NOTHING = { computers: [], agentKeys: 0 };

function httpError(status: number, data: Record<string, unknown>) {
  return Object.assign(new Error(`Request failed with status code ${status}`), { response: { status, data } });
}

function wrap(ui: ReactNode) {
  return render(
    <LocaleProvider>
      <IntlProviderWrapper>
        <MemoryRouter>{ui}</MemoryRouter>
      </IntlProviderWrapper>
    </LocaleProvider>,
  );
}

type Answer = (() => unknown) | null;

/** The reset page's one read: POST /auth/reset-password/disconnect-preview; null fails it as a bad link does. */
function stubReset(answer: Answer) {
  const reads: unknown[] = [];
  api.post = (async (url: string, body?: unknown) => {
    if (url !== "/auth/reset-password/disconnect-preview") throw new Error(`Unexpected POST ${url}`);
    reads.push(body);
    if (!answer) throw httpError(400, { code: "password_reset_token_invalid" });
    return { data: answer() };
  }) as typeof api.post;
  return reads;
}

test("reset page: the link's Computers named in a warning with how to reconnect; no agent keys, no CLI line", async () => {
  const reads = stubReset(() => NAMED);
  wrap(<ResetPasswordPage token="tok-123" onBack={() => {}} />);

  const notice = await screen.findByTestId("password-disconnect-named");
  assert.deepEqual(reads, [{ token: "tok-123" }]);
  assert.ok(within(notice).getByText(en["pages.resetPassword.signsOutEverywhere"]));
  assert.equal(within(notice).getByTestId("disconnect-preview-computer").textContent, "studio-macAcme · 3 agents stop");
  assert.match(within(notice).getByTestId("disconnect-preview-reconnect").textContent ?? "", /follow the steps on its page under Computers/);
  assert.doesNotMatch(notice.textContent ?? "", /agent key|raft CLI/);
  assert.equal(screen.queryByText(en["pages.resetPassword.deviceLoginNotice"]) === null, true);
});

test("reset page: nothing affected, or only agent keys, says only that it signs you out everywhere", async () => {
  for (const answer of [NOTHING, { computers: [], agentKeys: 2 }]) {
    stubReset(() => answer);
    wrap(<ResetPasswordPage token="tok-123" onBack={() => {}} />);
    const notice = await screen.findByTestId("password-disconnect-none");
    assert.equal(notice.textContent, en["pages.resetPassword.signsOutEverywhere"]);
    assert.equal(screen.queryByTestId("disconnect-preview") === null, true);
    cleanup();
  }
});

test("reset page: a link the preview can't use keeps the general line", async () => {
  const reads = stubReset(null);
  wrap(<ResetPasswordPage token="expired" onBack={() => {}} />);
  await waitFor(() => assert.equal(reads.length, 1));
  assert.ok(await screen.findByText(en["pages.resetPassword.deviceLoginNotice"]));
  assert.equal(screen.queryByTestId("disconnect-preview") === null, true);
});

test("reset page, two-step verification on: totals only (how many Computers and agents), to see which after signing in", async () => {
  stubReset(() => ({ withheld: "second_factor", computers: 2, agents: 5, agentKeys: 1 }));
  wrap(<ResetPasswordPage token="tok-123" onBack={() => {}} />);
  const notice = await screen.findByTestId("password-disconnect-totals");
  assert.ok(within(notice).getByText("2 Computers with 5 agents will go offline. You can see which after signing in."));
  assert.match(notice.textContent ?? "", /follow the steps on its page under Computers/);
  assert.doesNotMatch(notice.textContent ?? "", /agent key|raft CLI/);
  assert.equal(screen.queryByTestId("disconnect-preview") === null, true);
  cleanup();

  // Only agent keys, or nothing: only that it signs you out everywhere.
  for (const agentKeys of [2, 0]) {
    stubReset(() => ({ withheld: "second_factor", computers: 0, agents: 0, agentKeys }));
    wrap(<ResetPasswordPage token="tok-123" onBack={() => {}} />);
    assert.equal((await screen.findByTestId("password-disconnect-none")).textContent, en["pages.resetPassword.signsOutEverywhere"]);
    cleanup();
  }
});

function seedUser() {
  useAuthStore.setState({
    user: {
      id: "user-1", email: "owner@example.com", name: "owner", displayName: "Owner", description: null, avatarUrl: null,
      emailVerified: true, preferredLanguage: null, displayLanguage: null, preferredTimezone: null, autoTranslationEnabled: false,
      preferredTranslationMode: "off", preferredTranslationDisplay: "translated", preferredTimeFormat: null,
      preferredMessageBodyFontSize: null, referralSource: null, referralSourceOther: null, referralSourceSkippedAt: null,
    },
    loading: false,
    initialized: true,
  } as never);
}

/** Account's GETs; the preview answers `preview` (null: the read fails). Other reads fail, as a section's own failure. */
function stubAccount(preview: Answer) {
  const reads: unknown[] = [];
  api.get = (async (url: string, config?: { params?: unknown }) => {
    if (url === "/auth/providers") return { data: { providers: [] } };
    if (url === "/auth/identities") return { data: { identities: [], passwordConfigured: true } };
    if (url === "/me/sessions/disconnect-preview") {
      reads.push(config?.params);
      if (!preview) throw httpError(500, {});
      return { data: preview() };
    }
    throw httpError(404, {});
  }) as typeof api.get;
  return reads;
}

async function openPasswordForm() {
  fireEvent.click(await screen.findByTestId("account-change-password-toggle"));
  return screen.findByTestId("account-password-form-row");
}

test("change password: opening the form reads password_change and names what it disconnects", async () => {
  seedUser();
  const reads = stubAccount(() => NAMED);
  wrap(<AccountSection />);
  const form = await openPasswordForm();
  const notice = await within(form).findByTestId("password-disconnect-named");
  assert.deepEqual(reads, [{ action: "password_change" }]);
  assert.ok(within(notice).getByText(en["settings.account.passwordSignsOutEverywhere"]));
  assert.equal(within(notice).getByTestId("disconnect-preview-computer").textContent, "studio-macAcme · 3 agents stop");
});

test("change password: nothing affected says only that; a failed read keeps the general line", async () => {
  seedUser();
  stubAccount(() => NOTHING);
  wrap(<AccountSection />);
  const form = await openPasswordForm();
  assert.equal((await within(form).findByTestId("password-disconnect-none")).textContent, en["settings.account.passwordSignsOutEverywhere"]);
  cleanup();

  seedUser();
  const reads = stubAccount(null);
  wrap(<AccountSection />);
  const failed = await openPasswordForm();
  await waitFor(() => assert.equal(reads.length, 1));
  assert.equal(within(failed).getByTestId("password-disconnect-general").textContent, en["settings.account.deviceLoginNotice"]);
  assert.equal(within(failed).queryByTestId("disconnect-preview") === null, true);
});

test("change password: after a successful change the form reads again and shows the new answer", async () => {
  seedUser();
  let answer: unknown = NAMED;
  const reads = stubAccount(() => answer);
  api.patch = (async (url: string) => {
    if (url !== "/auth/me") throw new Error(`Unexpected PATCH ${url}`);
    answer = NOTHING;
    return { data: { ...useAuthStore.getState().user } };
  }) as typeof api.patch;
  wrap(<AccountSection />);
  const form = await openPasswordForm();
  await within(form).findByTestId("password-disconnect-named");

  fireEvent.change(within(form).getByLabelText("Current password"), { target: { value: "old-password-1" } });
  fireEvent.change(within(form).getByLabelText("New password"), { target: { value: "a-new-password-123" } });
  fireEvent.change(within(form).getByLabelText("Confirm password"), { target: { value: "a-new-password-123" } });
  fireEvent.submit(within(form).getByLabelText("Current password").closest("form")!);

  await waitFor(() => assert.equal(reads.length, 2));
  assert.equal((await screen.findByTestId("password-disconnect-none")).textContent, en["settings.account.passwordSignsOutEverywhere"]);
  assert.equal(screen.queryByTestId("password-disconnect-named") === null, true);
});
