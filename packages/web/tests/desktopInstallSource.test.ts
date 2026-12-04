import assert from "node:assert/strict";
import { afterEach, beforeEach, test, vi } from "vitest";
import "./helpers/domSetup";
import type { DesktopInstallSource } from "@botiverse/raft-shared";
import { validateProductEvent } from "@botiverse/raft-shared";
import { installSourceEvent, startDesktopInstallCampaign } from "../src/analytics/desktopInstallSource";
import { clearSignupCampaign, signupCampaignBody } from "../src/analytics/signupCampaign";
import { useAuthStore } from "../src/store/authStore";

const source: DesktopInstallSource = { os: "windows", store: "raft_download", fresh_install: true, signup: true, utm_source: "newsletter", utm_campaign: "botiverse/raft", ref_domain: "news.example.com" };
const bridge = { get: vi.fn(), signedIn: vi.fn(), reported: vi.fn() };
beforeEach(() => {
  localStorage.clear();
  clearSignupCampaign();
  vi.resetAllMocks();
  (globalThis as { raftDesktop?: unknown }).raftDesktop = { installSource: bridge };
  (window as { raftDesktop?: unknown }).raftDesktop = { installSource: bridge };
  useAuthStore.setState({ user: null });
});
afterEach(() => {
  delete (globalThis as { raftDesktop?: unknown }).raftDesktop;
  delete (window as { raftDesktop?: unknown }).raftDesktop;
  useAuthStore.setState({ user: null });
});

test("signed out: the download's values are the sign-up's, and the first sign-in is told once", async () => {
  bridge.get.mockResolvedValue(source);
  await startDesktopInstallCampaign();
  assert.deepEqual(signupCampaignBody(), { utm_source: "newsletter", utm_campaign: "botiverse/raft", referrer_domain: "news.example.com" });
  assert.equal(bridge.signedIn.mock.calls.length, 0);
  useAuthStore.setState({ user: { id: "u1" } as never });
  useAuthStore.setState({ user: { id: "u1", name: "again" } as never });
  assert.equal(bridge.signedIn.mock.calls.length, 1);
});

test("a later account, a stored session, a shell without it and a failed read carry nothing", async () => {
  bridge.get.mockResolvedValue({ ...source, signup: false });
  await startDesktopInstallCampaign();
  assert.deepEqual(signupCampaignBody(), {});
  bridge.get.mockResolvedValue(source);
  localStorage.setItem("slock_access_token", "t");
  await startDesktopInstallCampaign();
  localStorage.clear();
  assert.deepEqual(signupCampaignBody(), {});
  bridge.get.mockRejectedValue(new Error("gone"));
  await startDesktopInstallCampaign();
  (window as { raftDesktop?: unknown }).raftDesktop = {};
  await startDesktopInstallCampaign();
  assert.deepEqual(signupCampaignBody(), {});
});

test("the event the registry takes: a value that is not a campaign is left out, not refused", () => {
  const properties = installSourceEvent({ ...source, utm_source: "someone@example.com", utm_medium: "a sentence here" });
  assert.deepEqual(properties, { os: "windows", store: "raft_download", fresh_install: true, utm_campaign: "botiverse/raft", referrer_domain: "news.example.com" });
  assert.equal(validateProductEvent("app_install_source_read", properties, "desktop").ok, true);
});

test("a Mac miss carries its reason, which the registry takes", () => {
  const properties = installSourceEvent({ os: "macos", store: "unknown", fresh_install: true, signup: true, reason: "dmg_not_mounted" });
  assert.deepEqual(properties, { os: "macos", store: "unknown", fresh_install: true, reason: "dmg_not_mounted" });
  assert.equal(validateProductEvent("app_install_source_read", properties, "desktop").ok, true);
});
