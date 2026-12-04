import assert from "node:assert/strict";
import { afterEach, test } from "vitest";
import { validateProductEvent } from "@botiverse/raft-shared";

import {
  flushProductEvents,
  resetProductEventsForTest,
  setProductEventServerIdGetter,
  trackEvent,
} from "../src/analytics/track";
import { __embedTestInternals, __setEmbedModeForTests } from "../src/embed";
import {
  phoneHostEventSource,
  trackArtifactPhoneStatus,
  trackArtifactPhoneTalk,
} from "../src/apps/artifacts/artifactAnalytics";

type RecordedBatch = {
  source: string;
  web_version?: string;
  app_version?: string;
  display_mode?: string;
  events: Array<{ event: string; properties: Record<string, unknown> }>;
};

function withEnv(options: { userAgent: string; maxTouchPoints?: number }, run: () => Promise<void>): Promise<void> {
  const origStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const origNav = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: { getItem: (key: string) => (key === "slock_access_token" ? "token-1" : null) },
  });
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: { userAgent: options.userAgent, maxTouchPoints: options.maxTouchPoints ?? 0 },
  });
  return run().finally(() => {
    if (origStorage) Object.defineProperty(globalThis, "localStorage", origStorage);
    else delete (globalThis as { localStorage?: unknown }).localStorage;
    if (origNav) Object.defineProperty(globalThis, "navigator", origNav);
    else delete (globalThis as { navigator?: unknown }).navigator;
  });
}

function fakeServer() {
  const batches: RecordedBatch[] = [];
  const fetchImpl = async (url: string, init?: RequestInit) => {
    if (url.endsWith("/product-events/config")) {
      return new Response(JSON.stringify({ clientEventsAllowed: true }), { status: 200 });
    }
    batches.push(JSON.parse(String(init?.body)) as RecordedBatch);
    return new Response(JSON.stringify({ accepted: 1 }), { status: 202 });
  };
  return { batches, fetchImpl };
}

let restoreEmbed: (() => void) | null = null;

afterEach(() => {
  restoreEmbed?.();
  restoreEmbed = null;
  __embedTestInternals.reset();
  resetProductEventsForTest();
  setProductEventServerIdGetter(() => undefined);
});

test("in iOS/Android App WebView (shell=host), artifact_phone_talk and artifact_phone_status flush under native ios/android source while WEB_CLIENTS events stay on web (#proj-mobile:#377)", async () => {
  for (const [ua, expectedSource] of [
    ["Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15", "ios"],
    ["Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 Mobile Safari/537.36", "android"],
  ] as const) {
    await withEnv({ userAgent: ua, maxTouchPoints: 5 }, async () => {
      restoreEmbed = __setEmbedModeForTests(__embedTestInternals.parseEmbedMode("?embed=raft-settings-v1&shell=host"));
      assert.equal(phoneHostEventSource(), expectedSource);

      const server = fakeServer();
      resetProductEventsForTest(server.fetchImpl);
      setProductEventServerIdGetter(() => "server-1");

      trackEvent("artifact_viewer_action", { action: "comments_open" });
      trackArtifactPhoneTalk({ action: "shown", surface: "talk_bar" });
      trackArtifactPhoneTalk({ action: "opened", surface: "talk_bar" });
      trackArtifactPhoneTalk({ action: "sent", surface: "talk_bar", secondsSinceOpen: 14.6 });
      trackArtifactPhoneStatus({ action: "shown", state: "working" });
      trackArtifactPhoneStatus({ action: "pressed", state: "working" });
      await flushProductEvents();

      const webBatch = server.batches.find((b) => b.source === "web");
      const nativeBatch = server.batches.find((b) => b.source === expectedSource);
      assert.ok(webBatch, "WEB_CLIENTS event flushed in its own web batch");
      assert.deepEqual(webBatch.events.map((e) => e.event), ["artifact_viewer_action"]);

      assert.ok(nativeBatch, `phone Artifact events flushed under native ${expectedSource} source`);
      assert.ok(nativeBatch.web_version);
      assert.equal(nativeBatch.display_mode, undefined);
      assert.deepEqual(
        nativeBatch.events.map((e) => [e.event, e.properties]),
        [
          ["artifact_phone_talk", { action: "shown", surface: "talk_bar" }],
          ["artifact_phone_talk", { action: "opened", surface: "talk_bar" }],
          ["artifact_phone_talk", { action: "sent", surface: "talk_bar", seconds_since_open: 15 }],
          ["artifact_phone_status", { action: "shown", state: "working" }],
          ["artifact_phone_status", { action: "pressed", state: "working" }],
        ],
      );
      for (const ev of nativeBatch.events) {
        assert.deepEqual(
          validateProductEvent(ev.event, ev.properties, expectedSource),
          { ok: true, event: ev.event },
        );
      }

      restoreEmbed();
      restoreEmbed = null;
    });
  }
});

test("in mobile browser (non-host shell), artifact_phone_talk and artifact_phone_status stay on web source and clamp seconds_since_open (#proj-mobile:#377)", async () => {
  await withEnv({ userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15" }, async () => {
    restoreEmbed = __setEmbedModeForTests(__embedTestInternals.parseEmbedMode(""));
    assert.equal(phoneHostEventSource(), undefined);

    const server = fakeServer();
    resetProductEventsForTest(server.fetchImpl);
    setProductEventServerIdGetter(() => "server-1");

    trackArtifactPhoneTalk({ action: "sent", surface: "selection", secondsSinceOpen: -5 });
    trackArtifactPhoneTalk({ action: "sent", surface: "list", secondsSinceOpen: 999_999 });
    await flushProductEvents();

    assert.equal(server.batches.length, 1);
    assert.equal(server.batches[0]!.source, "web");
    assert.deepEqual(
      server.batches[0]!.events.map((e) => e.properties),
      [
        { action: "sent", surface: "selection", seconds_since_open: 0 },
        { action: "sent", surface: "list", seconds_since_open: 86_400 },
      ],
    );
  });
});
