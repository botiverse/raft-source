// An MCP OAuth sign-in that can't go on in a popup (#proj-desktop:#64): every surface reads its words
// from mcpOAuthBlockedMessages, so Raft Desktop never says "your browser blocked", and a sign-in
// started there opens the web app's matching page (mcpOAuthBrowserUrl) in the system browser.
import assert from "node:assert/strict";
import { afterEach, test, vi } from "vitest";
import { mcpOAuthBlockedMessages } from "../src/components/settings/mcpApps/mcpOAuthBlocked";
import { mcpOAuthBrowserUrl } from "../src/components/settings/mcpApps/useMcpOAuthSignIn";
import { en } from "../src/i18n/messages/en";
import { zhCn } from "../src/i18n/messages/zh-cn";

afterEach(() => {
  vi.unstubAllGlobals();
});

test("Raft Desktop: sign in from the browser, Open in browser and Close (nothing started); never the browser-blocked words", () => {
  const messages = mcpOAuthBlockedMessages({ kind: "desktop", webUrl: "https://app.raft.build/s/acme/apps?mcp_app=notion" });
  assert.deepEqual(messages, { message: "settings.mcpApp.connections.desktopSignIn", action: "settings.mcpApp.connections.openInBrowser", dismiss: "common.close" });
  assert.equal(en[messages.message], "Sign in from Raft in your web browser.");
  assert.equal(zhCn[messages.message], "请在浏览器里打开 Raft 完成登录。");
  assert.doesNotMatch(en[messages.message], /blocked/i);
  assert.equal(en[messages.action], "Open in browser");
  assert.equal(zhCn[messages.dismiss], "关闭");
});

test("a browser: blocked, then blocked again, both keep Open sign-in page", () => {
  const first = mcpOAuthBlockedMessages({ kind: "popup", url: "https://idp.example.test/authorize", again: false });
  assert.deepEqual(first, { message: "settings.mcpApp.connections.popupBlocked", action: "settings.mcpApp.connections.openSignInPage", dismiss: "settings.mcpApp.connections.cancelSignIn" });
  const again = mcpOAuthBlockedMessages({ kind: "popup", url: "https://idp.example.test/authorize", again: true });
  assert.deepEqual(again, { message: "settings.mcpApp.connections.popupBlockedAgain", action: "settings.mcpApp.connections.openSignInPage", dismiss: "settings.mcpApp.connections.cancelSignIn" });
  assert.equal(en[again.message], "Your browser blocked the sign-in window again. Allow pop-ups for Raft, then try again.");
});

test("the web page a Desktop sign-in opens: the App's details, on the web app's origin", () => {
  vi.stubGlobal("window", { location: { origin: "https://app.raft.build", href: "https://app.raft.build/s/acme/c/general?thread=t1" } });
  assert.equal(mcpOAuthBrowserUrl("notion-app", "acme"), "https://app.raft.build/s/acme/apps?mcp_app=notion-app");
  assert.equal(mcpOAuthBrowserUrl("notion-app", "a b"), "https://app.raft.build/s/a%20b/apps?mcp_app=notion-app");
  // No Server: this page.
  assert.equal(mcpOAuthBrowserUrl("notion-app", null), "https://app.raft.build/s/acme/c/general?thread=t1");
});
