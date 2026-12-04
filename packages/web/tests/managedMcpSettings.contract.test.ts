import assert from "node:assert/strict";
import {
  SETTINGS_TABS,
  SETTINGS_TAB_TITLE_ID,
  canViewAppAuthorizations,
  canViewAuthorizedAccounts,
  legacySettingsRouteRedirectSlug,
  normalizeSettingsTab,
  settingsRouteSlugForTab,
  settingsTabIdForRouteSlug,
} from "../src/components/settings/settingsNavigation";

test("MCP Apps are managed from Settings → Applications (no MCP Servers page)", () => {
  assert.ok(!SETTINGS_TABS.some((tab) => (tab.id as string) === "mcp"), "Settings has no MCP Servers tab");
});

test("Old MCP Servers settings links redirect to Applications", () => {
  assert.equal(settingsTabIdForRouteSlug("applications"), "integrations");
  assert.equal(settingsRouteSlugForTab("integrations"), "applications");
  assert.equal(normalizeSettingsTab("integrations"), "integrations");
  assert.equal(legacySettingsRouteRedirectSlug("integrations"), "applications");
  for (const legacy of ["mcp-servers", "mcp"]) {
    assert.equal(settingsTabIdForRouteSlug(legacy), "integrations", `${legacy} opens Applications`);
    assert.equal(normalizeSettingsTab(legacy), "integrations", `${legacy} normalizes to Applications`);
    assert.equal(legacySettingsRouteRedirectSlug(legacy), "applications", `${legacy} redirects to the canonical Applications slug`);
  }
  assert.equal(legacySettingsRouteRedirectSlug("applications"), null, "the canonical slug does not redirect");
});

test("Settings › App authorizations is its own tab at /settings/app-authorizations; the old Authorized accounts address redirects there", () => {
  assert.ok(SETTINGS_TABS.some((tab) => tab.id === "authorized-accounts"), "the tab exists (its id is kept for product events)");
  assert.equal(SETTINGS_TAB_TITLE_ID["authorized-accounts"], "settings.tabs.appAuthorizations");
  assert.equal(settingsRouteSlugForTab("authorized-accounts"), "app-authorizations");
  assert.equal(settingsTabIdForRouteSlug("app-authorizations"), "authorized-accounts");
  assert.equal(normalizeSettingsTab("app-authorizations"), "authorized-accounts");
  assert.equal(legacySettingsRouteRedirectSlug("app-authorizations"), null, "the new slug is canonical");
  assert.equal(legacySettingsRouteRedirectSlug("authorized-accounts"), "app-authorizations", "an old link opens the new address");
  assert.equal(normalizeSettingsTab("authorized-accounts"), "authorized-accounts", "and shows the same page meanwhile");
});

test("App authorizations opens for every member, a guest too; its Connected accounts only with the Server flag on, never for a guest", () => {
  for (const role of ["owner", "admin", "member", "guest"] as const) {
    assert.equal(canViewAppAuthorizations(role), true, `${role} opens the page`);
  }
  assert.equal(canViewAppAuthorizations(null), false, "no role: not a member");
  for (const role of ["owner", "admin", "member"] as const) {
    assert.equal(canViewAuthorizedAccounts(role, true), true, `${role} with the flag on`);
    assert.equal(canViewAuthorizedAccounts(role, false), false, `${role} with the flag off`);
  }
  assert.equal(canViewAuthorizedAccounts("guest", true), false, "a guest never");
  assert.equal(canViewAuthorizedAccounts(null, true), false, "no role yet");
});
