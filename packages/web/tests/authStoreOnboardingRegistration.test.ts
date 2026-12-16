import assert from "node:assert/strict";
import "./helpers/domSetup";
import api from "../src/api/client";
import { useAuthStore } from "../src/store/authStore";
import type { User } from "../src/store/authStore";
import { SYNC_CURSOR_STORAGE_KEY } from "../src/store/syncPageLoadCursor";

const initialAuthState = useAuthStore.getInitialState();

function user(overrides: Partial<User> = {}): User {
  return {
    id: "user-1",
    email: "cindy@example.com",
    name: "pending_1234567890abcdef",
    displayName: null,
    description: null,
    avatarUrl: null,
    emailVerified: true,
    profileSetupCompletedAt: null,
    profileSetupSuggestedHandle: "cindyrui",
    profileSetupProvider: null,
    preferredLanguage: null,
    preferredTimezone: null,
    autoTranslationEnabled: false,
    preferredTranslationMode: "manual",
    preferredTranslationDisplay: "translated",
    preferredTimeFormat: null,
    preferredMessageBodyFontSize: null,
    referralSource: null,
    referralSourceOther: null,
    referralSourceSkippedAt: null,
    ...overrides,
  };
}

function legalAcceptance() {
  return {
    acceptTerms: true,
    termsVersion: "terms-v1",
    privacyVersion: "privacy-v1",
    legalAcceptanceSource: "signup" as const,
  };
}

test.afterEach(() => {
  localStorage.clear();
  useAuthStore.setState(initialAuthState, true);
});

test("register creates the credential account without sending identity fields", async () => {
  const registered = user({ emailVerified: false });
  let requestBody: unknown;

  vi.spyOn(api, "post").mockImplementation(async (url: string, body?: unknown) => {
    assert.equal(url, "/auth/register");
    requestBody = body;
    return { data: { user: registered, accessToken: "access-1", refreshToken: "refresh-1" } };
  });

  await useAuthStore.getState().register("cindy@example.com", "password123", legalAcceptance());

  assert.deepEqual(requestBody, {
    email: "cindy@example.com",
    password: "password123",
    ...legalAcceptance(),
  });
  assert.equal(localStorage.getItem("slock_access_token"), "access-1");
  assert.equal(localStorage.getItem("slock_refresh_token"), "refresh-1");
  assert.equal(useAuthStore.getState().user?.profileSetupCompletedAt, null);
});

// artin / Edgar, 2026-11-13 (#triage:#363): the campaign link the tab landed on goes with the sign-up.
test("register sends the stored campaign values and drops them only once the account exists", async () => {
  const campaign = { utm_source: "stamp", utm_medium: "public_repo", utm_campaign: "acme/widgets", referrer_domain: "news.ycombinator.com" };
  sessionStorage.setItem("raft.signup-campaign", JSON.stringify({ ...campaign, email: "someone@example.com" }));
  const bodies: unknown[] = [];
  let refuse = true;
  vi.spyOn(api, "post").mockImplementation(async (url: string, body?: unknown) => {
    assert.equal(url, "/auth/register");
    bodies.push(body);
    if (refuse) throw Object.assign(new Error("Email already registered"), { response: { status: 409, data: { error: "Email already registered" } } });
    return { data: { user: user({ emailVerified: false }), accessToken: "access-1", refreshToken: "refresh-1" } };
  });

  try {
    await assert.rejects(useAuthStore.getState().register("cindy@example.com", "password123", legalAcceptance()));
    assert.ok(sessionStorage.getItem("raft.signup-campaign"), "a refused sign-up keeps them for the retry");

    refuse = false;
    await useAuthStore.getState().register("cindy2@example.com", "password123", legalAcceptance());
    const sent = { password: "password123", ...legalAcceptance(), ...campaign };
    assert.deepEqual(bodies, [{ email: "cindy@example.com", ...sent }, { email: "cindy2@example.com", ...sent }]);
    assert.equal(sessionStorage.getItem("raft.signup-campaign"), null, "gone once the account exists");
  } finally {
    sessionStorage.removeItem("raft.signup-campaign");
  }
});

test("logout drops a stored campaign, so the next account in the tab is not attributed to it", () => {
  sessionStorage.setItem("raft.signup-campaign", JSON.stringify({ utm_source: "stamp" }));
  vi.spyOn(api, "post").mockImplementation(async () => ({ data: {} }));
  try {
    useAuthStore.getState().logout();
    assert.equal(sessionStorage.getItem("raft.signup-campaign"), null);
  } finally {
    sessionStorage.removeItem("raft.signup-campaign");
  }
});

test("logout drops the sync cursor saved for a reload (#proj-deploy:#102)", () => {
  sessionStorage.setItem(SYNC_CURSOR_STORAGE_KEY, JSON.stringify({ userId: "user-1", serverId: "server-1", cursor: "c0", savedAt: Date.now() }));
  vi.spyOn(api, "post").mockImplementation(async () => ({ data: {} }));
  try {
    useAuthStore.getState().logout();
    assert.equal(sessionStorage.getItem(SYNC_CURSOR_STORAGE_KEY), null);
  } finally {
    sessionStorage.removeItem(SYNC_CURSOR_STORAGE_KEY);
  }
});

test("completeOnboardingProfile uploads a selected avatar before atomically completing identity", async () => {
  const calls: Array<{ method: "post"; url: string; body?: unknown }> = [];
  const avatarFile = new File(["avatar"], "avatar.png", { type: "image/png" });
  const withAvatar = user({ avatarUrl: "/api/avatars/users/new.webp" });
  const completed = user({
    name: "cindyrui",
    displayName: "Cindy Rui",
    avatarUrl: "/api/avatars/users/new.webp",
    profileSetupCompletedAt: "2026-07-11T01:00:00.000Z",
    profileSetupSuggestedHandle: null,
  });
  useAuthStore.setState({ user: user(), loading: false });

  vi.spyOn(api, "post").mockImplementation(async (url: string, body?: unknown) => {
    calls.push({ method: "post", url, body });
    if (url === "/auth/me/avatar") {
      assert.ok(body instanceof FormData);
      assert.equal(body.get("avatar"), avatarFile);
      return { data: withAvatar };
    }
    if (url === "/auth/me/complete-profile") {
      assert.deepEqual(body, { name: "cindyrui", displayName: "Cindy Rui" });
      return { data: completed };
    }
    throw new Error(`unexpected post ${url}`);
  });

  await useAuthStore.getState().completeOnboardingProfile("cindyrui", "Cindy Rui", avatarFile);

  assert.deepEqual(calls.map((call) => call.url), [
    "/auth/me/avatar",
    "/auth/me/complete-profile",
  ]);
  assert.equal(useAuthStore.getState().user?.name, "cindyrui");
  assert.equal(useAuthStore.getState().user?.profileSetupCompletedAt, "2026-07-11T01:00:00.000Z");
  assert.equal(useAuthStore.getState().loading, false);
});

test("completeOnboardingProfile keeps identity incomplete when avatar upload fails", async () => {
  const avatarFile = new File(["bad"], "bad.exe", { type: "application/octet-stream" });
  let completeCalled = false;
  useAuthStore.setState({ user: user(), loading: false });

  vi.spyOn(api, "post").mockImplementation(async (url: string) => {
    if (url === "/auth/me/avatar") {
      const err = new Error("bad avatar") as Error & { response?: unknown };
      err.response = { data: { error: "Only image files are allowed (JPEG, PNG, GIF, WebP)" } };
      throw err;
    }
    completeCalled = true;
    throw new Error(`unexpected post ${url}`);
  });

  await assert.rejects(
    () => useAuthStore.getState().completeOnboardingProfile("cindyrui", "Cindy Rui", avatarFile),
    (err: unknown) => {
      assert.equal((err as { onboardingStep?: string }).onboardingStep, "avatar");
      return true;
    },
  );

  assert.equal(completeCalled, false);
  assert.equal(useAuthStore.getState().user?.profileSetupCompletedAt, null);
  assert.equal(useAuthStore.getState().loading, false);
});
