// Step 1 of ending the grantless device login (#wg-device-auth:#1): authorize
// without a grant is refused (426 device_login_upgrade_required), counted on
// the request span, and the rollout switch (device_login_grant_required_v0)
// turns the refusal off without a deploy.
import assert from "node:assert/strict";
import { afterEach, test } from "vitest";
import { eq } from "drizzle-orm";
import { BasicTracer, MemoryTraceSink } from "@botiverse/raft-shared";
import { getDb } from "../db/index";
import { featureFlags } from "../db/schema";
import { openTestApp } from "../test/integration/app";
import { waitForRequestSpans } from "../test/handlerTraceEvents";
import { DEVICE_LOGIN_GRANT_REQUIRED_FEATURE_FLAG_KEY } from "../services/featureFlagService";
import {
  GRANTLESS_ALLOWED_TRACE_EVENT,
  GRANTLESS_REFUSED_TRACE_EVENT,
  __setGrantlessDeviceLoginRefusedForTests,
  isGrantlessDeviceLoginRefused,
  userAgentProduct,
} from "../services/deviceLoginGrantRequired";

type App = Awaited<ReturnType<typeof openTestApp>>;

const ATTACH = { kind: "computer_attach", machineName: "studio-mac", hostname: "studio-mac", os: "macOS" };

afterEach(() => __setGrantlessDeviceLoginRefusedForTests(null));

async function withApp<T>(fn: (app: App, sink: MemoryTraceSink) => Promise<T>): Promise<T> {
  const oldAppUrl = process.env.APP_URL;
  const oldPepper = process.env.AGENT_BOOTSTRAP_TOKEN_PEPPER;
  process.env.APP_URL = "https://app.raft.test";
  process.env.AGENT_BOOTSTRAP_TOKEN_PEPPER = "grantless-test-pepper-0123456789abcdef";
  const app = await openTestApp("pglite://", 0);
  const sink = new MemoryTraceSink();
  app.app.set("serverTracer", new BasicTracer({ sink }));
  try {
    return await fn(app, sink);
  } finally {
    await app.close();
    if (oldAppUrl === undefined) delete process.env.APP_URL;
    else process.env.APP_URL = oldAppUrl;
    if (oldPepper === undefined) delete process.env.AGENT_BOOTSTRAP_TOKEN_PEPPER;
    else process.env.AGENT_BOOTSTRAP_TOKEN_PEPPER = oldPepper;
  }
}

async function authorize(app: App, body: Record<string, unknown>, headers: Record<string, string> = {}) {
  const res = await fetch(`${app.baseUrl}/api/auth/device/authorize`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json().catch(() => null)) as Record<string, any> };
}

async function authorizeEvents(sink: MemoryTraceSink, min: number) {
  const spans = await waitForRequestSpans(() => sink.getAllSpans().filter((span) =>
    span.name === "server.http.request" && span.attrs?.route_pattern === "/api/auth/device/authorize"), min);
  return spans.map((span) => ({
    span,
    events: span.events.filter((event) => event.name === GRANTLESS_REFUSED_TRACE_EVENT || event.name === GRANTLESS_ALLOWED_TRACE_EVENT),
  }));
}

async function setFlag(row: { enabled: boolean; defaultEnabled: boolean; killSwitch: boolean } | null) {
  const db = getDb();
  await db.delete(featureFlags).where(eq(featureFlags.key, DEVICE_LOGIN_GRANT_REQUIRED_FEATURE_FLAG_KEY));
  if (row) {
    await db.insert(featureFlags).values({ key: DEVICE_LOGIN_GRANT_REQUIRED_FEATURE_FLAG_KEY, randomizationUnit: "server", salt: "grantless", ...row });
  }
}

test("a grantless authorize is refused with 426 device_login_upgrade_required, the fix in its sentence and the command as the next step; nothing is created", async () => {
  await withApp(async (app, sink) => {
    // An old Computer (≤1.0.59: `{ clientName }` only, undici's User-Agent, no version header).
    const res = await authorize(app, { clientName: "raft-computer" }, { "User-Agent": "undici" });
    assert.equal(res.status, 426, JSON.stringify(res.body));
    assert.equal(res.body.code, "device_login_upgrade_required");
    assert.equal(res.body.errorCode, "device_login_upgrade_required");
    assert.match(res.body.error, /upgrade the Raft CLI to 1\.53\.0 or later .* or upgrade Raft Computer to 1\.53\.0 or later\.$/);
    assert.match(res.body.suggestedNextAction, /`raft agent login start --server <url>`/);
    assert.equal(res.body.deviceCode, undefined);
    assert.equal(res.body.userCode, undefined);

    const [{ span, events }] = await authorizeEvents(sink, 1);
    assert.equal(span.attrs?.error_code, "device_login_upgrade_required");
    assert.equal(events.length, 1);
    assert.equal(events[0]!.name, GRANTLESS_REFUSED_TRACE_EVENT);
    assert.deepEqual(events[0]!.attrs, {
      client_name: "raft-computer",
      user_agent: "undici",
      user_agent_class: events[0]!.attrs?.user_agent_class,
      client_version: "unknown",
    });
    assert.equal(typeof events[0]!.attrs?.user_agent_class, "string");
  });
});

test("the refusal event carries the name, the User-Agent's product and a claimed version, and never a code or token", async () => {
  await withApp(async (app, sink) => {
    const res = await authorize(
      app,
      { clientName: "Claude Code via console-dev" },
      { "User-Agent": "node/22.11.0 (linux) secret-ish trailing detail", "X-Raft-Client": "cli", "X-Raft-Client-Version": "1.48.0" },
    );
    assert.equal(res.status, 426);
    const [{ events }] = await authorizeEvents(sink, 1);
    assert.equal(events.length, 1);
    const attrs = events[0]!.attrs ?? {};
    assert.equal(attrs.client_name, "Claude Code via console-dev");
    assert.equal(attrs.user_agent, "node/22.11.0");
    assert.equal(attrs.client_version, "1.48.0");
    assert.equal(attrs.client_kind, "cli");
    assert.ok(!JSON.stringify(attrs).includes("trailing detail"));
    assert.deepEqual(Object.keys(attrs).filter((key) => /code|token|secret/i.test(key)), []);
  });
});

test("a grant still starts a login, with no grantless event; a grantless loopback keeps its own 400", async () => {
  await withApp(async (app, sink) => {
    const res = await authorize(app, { clientName: "raft-computer", grant: ATTACH });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.equal(typeof res.body.userCode, "string");
    const agentKey = await authorize(app, { clientName: "raft", grant: { kind: "agent_key" } });
    assert.equal(agentKey.status, 201, JSON.stringify(agentKey.body));
    const loopback = await authorize(app, { loopback: { returnUri: "http://127.0.0.1:53682/callback", codeChallenge: "x".repeat(43), codeChallengeMethod: "S256" } });
    assert.deepEqual([loopback.status, loopback.body.code], [400, "loopback_grant_required"]);
    const spans = await authorizeEvents(sink, 3);
    assert.deepEqual(spans.flatMap((s) => s.events), []);
  });
});

test("the switch off lets a grantless login through as before, counted as allowed", async () => {
  await withApp(async (app, sink) => {
    __setGrantlessDeviceLoginRefusedForTests(false);
    const res = await authorize(app, { clientName: "raft-computer" }, { "User-Agent": "undici" });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.equal(typeof res.body.deviceCode, "string");
    const [{ events }] = await authorizeEvents(sink, 1);
    assert.deepEqual(events.map((event) => event.name), [GRANTLESS_ALLOWED_TRACE_EVENT]);
    assert.ok(!JSON.stringify(events[0]!.attrs).includes(res.body.deviceCode));
    assert.ok(!JSON.stringify(events[0]!.attrs).includes(res.body.userCode));
  });
});

test("the flag: missing refuses; kill switch or disabled turns the refusal off; an enabled row refuses", async () => {
  await withApp(async (app) => {
    await setFlag(null);
    assert.equal(await isGrantlessDeviceLoginRefused(), true, "missing row: refusing by default");
    assert.equal((await authorize(app, { clientName: "raft-computer" })).status, 426);

    await setFlag({ enabled: true, defaultEnabled: true, killSwitch: true });
    assert.equal(await isGrantlessDeviceLoginRefused(), false, "kill switch: off");
    assert.equal((await authorize(app, { clientName: "raft-computer" })).status, 201);

    await setFlag({ enabled: false, defaultEnabled: true, killSwitch: false });
    assert.equal(await isGrantlessDeviceLoginRefused(), false, "disabled: off");

    await setFlag({ enabled: true, defaultEnabled: true, killSwitch: false });
    assert.equal(await isGrantlessDeviceLoginRefused(), true, "registered and on: refusing");
    assert.equal((await authorize(app, { clientName: "raft-computer" })).status, 426);
  });
});

test("userAgentProduct keeps the first product token only", () => {
  assert.equal(userAgentProduct(undefined), "none");
  assert.equal(userAgentProduct("  "), "none");
  assert.equal(userAgentProduct("undici"), "undici");
  assert.equal(userAgentProduct("node"), "node");
  assert.equal(userAgentProduct("curl/8.4.0"), "curl/8.4.0");
  assert.equal(userAgentProduct("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36"), "Mozilla/5.0");
  assert.equal(userAgentProduct("(weird) agent"), "other");
  assert.ok(userAgentProduct("a".repeat(300)).length <= 64);
});
