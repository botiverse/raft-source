// Settings › IM bridges: the page's gate from each IM provider's own server
// flag (components/settings/imBridgeProviders.ts). The page itself, the Slack
// card in its provider list and the sidebar entry are in
// authorizedAccounts.behavior.test.tsx, with Settings' other gated tab.
import assert from "node:assert/strict";
import { test } from "vitest";
import { IM_BRIDGE_PROVIDERS, feishuBridgeGate, imBridgesSurfaceGate } from "../src/components/settings/imBridgeProviders";

const off = { resolved: true, enabled: false };
const on = { resolved: true, enabled: true };
const loading = { resolved: false, enabled: false };

test("Slack, then Feishu", () => {
  assert.deepEqual(IM_BRIDGE_PROVIDERS, ["slack", "feishu"]);
});

test("a provider counts once its flag resolves on; the page waits only while none is on and one is loading", () => {
  assert.deepEqual(imBridgesSurfaceGate({ slack: loading, feishu: off }), { resolved: false, enabled: false, providers: [] });
  // A flag reads off while loading; an `enabled` without `resolved` never counts.
  assert.deepEqual(imBridgesSurfaceGate({ slack: { resolved: false, enabled: true }, feishu: off }), { resolved: false, enabled: false, providers: [] });
  assert.deepEqual(imBridgesSurfaceGate({ slack: off, feishu: off }), { resolved: true, enabled: false, providers: [] });
  assert.deepEqual(imBridgesSurfaceGate({ slack: on, feishu: off }), { resolved: true, enabled: true, providers: ["slack"] });
});

test("Feishu alone shows the page with only its card; both show in display order", () => {
  assert.deepEqual(imBridgesSurfaceGate({ slack: off, feishu: on }), { resolved: true, enabled: true, providers: ["feishu"] });
  // One provider on settles the page while the other still loads.
  assert.deepEqual(imBridgesSurfaceGate({ slack: loading, feishu: on }), { resolved: true, enabled: true, providers: ["feishu"] });
  assert.deepEqual(imBridgesSurfaceGate({ slack: on, feishu: on }), { resolved: true, enabled: true, providers: ["slack", "feishu"] });
});

test("Feishu is never offered to a guest (the server refuses them its state); an unknown role waits", () => {
  assert.deepEqual(feishuBridgeGate(on, "guest"), { resolved: true, enabled: false });
  assert.deepEqual(feishuBridgeGate(on, null), { resolved: false, enabled: false });
  assert.deepEqual(feishuBridgeGate(on, "member"), on);
  assert.deepEqual(feishuBridgeGate(off, "owner"), off);
  // A guest on a server with only Feishu on: no IM bridges page, settled.
  assert.deepEqual(imBridgesSurfaceGate({ slack: off, feishu: feishuBridgeGate(on, "guest") }), { resolved: true, enabled: false, providers: [] });
});
