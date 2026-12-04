import { test as base } from "@playwright/test";
import { waitForSeedState } from "./seedState";
import type { ScenarioSeedState } from "./seedState";

type Scenario = {
  seed: ScenarioSeedState;
  login: { accessToken: string; refreshToken: string };
  peer: { id: string; name: string; accessToken: string; refreshToken: string };
};

async function loginAccount(apiUrl: string, account: { email: string; password: string }) {
  const response = await fetch(`${apiUrl}/api/auth/login`, {
    signal: AbortSignal.timeout(10_000),
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: account.email, password: account.password }),
  });
  if (!response.ok) throw new Error(`Scenario login failed: HTTP ${response.status}`);
  return await response.json() as Scenario["login"];
}

/** The scenario server on the Free plan (it starts on `founder`): Free-only flows, e.g. an app's upgrade link. */
export async function setScenarioServerFree(seed: ScenarioSeedState): Promise<void> {
  const shared = await waitForSeedState();
  const response = await fetch(`${seed.urls.api}/__playwright/scenarios/${seed.server.id}/free`, {
    method: "POST", signal: AbortSignal.timeout(10_000),
    headers: { Authorization: `Bearer ${shared.scenarioCapability}` },
  });
  if (!response.ok) throw new Error(`Free plan scenario setup failed: HTTP ${response.status}`);
}

/** Large history is setup; browser search still reads it through the real API. */
export async function seedThreadWindow(seed: ScenarioSeedState): Promise<{
  parentId: string; threadChannelId: string; olderNeedle: string;
  newerReplyId: string; totalMessageRows: number;
}> {
  const shared = await waitForSeedState();
  const response = await fetch(`${seed.urls.api}/__playwright/scenarios/${seed.server.id}/thread-window`, {
    method: "POST", signal: AbortSignal.timeout(10_000),
    headers: { Authorization: `Bearer ${shared.scenarioCapability}` },
  });
  if (!response.ok) throw new Error(`Thread scenario seed failed: HTTP ${response.status}`);
  return response.json();
}

export type ChannelHistory = {
  /** Oldest first. */
  messages: Array<{ id: string; content: string }>;
  latestContent: string;
  /** `focusFromEnd` messages before the latest: a permalink detached from the tail. */
  focusMessageId: string;
};

/**
 * `count` messages in the scenario's channel, which nobody else posts to: the
 * tail and the size of the history are known whatever other workers do.
 */
export async function seedChannelHistory(
  seed: ScenarioSeedState,
  { count = 60, focusFromEnd = 30 }: { count?: number; focusFromEnd?: number } = {},
): Promise<ChannelHistory> {
  const shared = await waitForSeedState();
  const response = await fetch(
    `${seed.urls.api}/__playwright/scenarios/${seed.server.id}/channel-history?count=${count}`,
    {
      method: "POST", signal: AbortSignal.timeout(30_000),
      headers: { Authorization: `Bearer ${shared.scenarioCapability}` },
    },
  );
  if (!response.ok) throw new Error(`Channel history seed failed: HTTP ${response.status}`);
  const { messages } = await response.json() as { messages: ChannelHistory["messages"] };
  return {
    messages,
    latestContent: messages[messages.length - 1]!.content,
    focusMessageId: messages[Math.max(0, messages.length - 1 - focusFromEnd)]!.id,
  };
}

/** Test-scoped, including retry/repeat: browser and API always use the same owner. */
export const test = base.extend<{ scenario: Scenario }>({
  scenario: async ({}, use, testInfo) => {
    const shared = await waitForSeedState();
    if (!shared.scenarioCapability) throw new Error("Restart the Playwright server: scenario support is missing");
    const url = `${shared.urls.api}/__playwright/scenarios`;
    const headers = { Authorization: `Bearer ${shared.scenarioCapability}` };
    // Node fetch keeps fixture passwords/capabilities out of Playwright traces.
    const created = await fetch(url, { method: "POST", headers, signal: AbortSignal.timeout(10_000) });
    if (!created.ok) throw new Error(`Scenario creation failed: HTTP ${created.status}`);
    const provisioned = await created.json() as Omit<ScenarioSeedState, "urls"> & {
      peer: { id: string; name: string; email: string; password: string };
    };
    const seed: ScenarioSeedState = { ...provisioned, urls: shared.urls };
    try {
      const login = await loginAccount(seed.urls.api, seed.user);
      const peerLogin = await loginAccount(seed.urls.api, provisioned.peer);
      await use({ seed, login, peer: {
        id: provisioned.peer.id, name: provisioned.peer.name, accessToken: peerLogin.accessToken,
        refreshToken: peerLogin.refreshToken,
      } });
    } finally {
      // Playwright tears down the dependent browser context before this fixture.
      // Even a failed assertion gets cleanup; a killed worker cannot reuse this
      // tenant on retry because the next POST always allocates a fresh one.
      const deleted = await fetch(`${url}/${seed.server.id}`, {
        method: "DELETE", headers, signal: AbortSignal.timeout(10_000),
      });
      await testInfo.attach("scenario-lifecycle", {
        contentType: "application/json",
        body: JSON.stringify({
          serverId: seed.server.id, channelId: seed.channel.id,
          worker: testInfo.workerIndex, retry: testInfo.retry,
          repeat: testInfo.repeatEachIndex, cleanupStatus: deleted.status,
        }),
      });
      if (!deleted.ok) throw new Error(`Scenario cleanup failed: HTTP ${deleted.status}`);
    }
  },
  storageState: async ({ scenario }, use) => {
    await use({ cookies: [], origins: [{
      origin: new URL(scenario.seed.urls.web).origin,
      localStorage: [
        { name: "slock_access_token", value: scenario.login.accessToken },
        { name: "slock_refresh_token", value: scenario.login.refreshToken },
        { name: "slock_last_server_slug", value: scenario.seed.server.slug },
      ],
    }] });
  },
});

/**
 * A joint (external) channel hosted by `hostServerId` with `targetServerId`
 * connected, both owned by the same person: made by the test server's
 * services (the HTTP create-joint and joint-invite routes are retired, and
 * Create Channel's External connects through the conversion worker, which
 * the test server does not run). The host's copy and the target's.
 */
export async function seedJointChannel(input: { hostServerId: string; targetServerId: string; name: string }): Promise<{
  id: string; name: string; type: string; targetChannelId: string;
}> {
  const shared = await waitForSeedState();
  const response = await fetch(`${shared.urls.api}/__playwright/joint-channels`, {
    method: "POST", signal: AbortSignal.timeout(10_000),
    headers: { Authorization: `Bearer ${shared.scenarioCapability}`, "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  if (!response.ok) throw new Error(`Joint channel seed failed: HTTP ${response.status}`);
  return response.json();
}
