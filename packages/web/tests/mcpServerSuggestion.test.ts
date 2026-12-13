// list-02: what an MCP server says about itself, as the web keeps it (mcpAppApi.ts `mcpSuggestionForWeb`): only the
// fields the web may use; never its instructions (text for a model) or its icon's address (the browser never loads it).
import assert from "node:assert/strict";
import { test } from "vitest";
import { mcpAppViewForWeb, mcpProbeForWeb, mcpSuggestionForWeb, mcpSuggestionOffer, suggestedAppName } from "../src/components/settings/mcpApps/mcpAppApi";
import type { McpAppViewWire } from "../src/components/settings/mcpApps/mcpAppApi";

const ANSWER = {
  name: " docs-server ",
  title: "Team Docs",
  description: "Search the team's docs.",
  instructions: "Call search first.",
  websiteUrl: "https://docs.example.test/about",
  iconUrl: "https://cdn.example.test/icon.png",
};

test("keeps the name, title, description and an https website; drops the instructions and the icon's address", () => {
  const kept = mcpSuggestionForWeb(ANSWER);
  assert.deepEqual(kept, { name: "docs-server", title: "Team Docs", description: "Search the team's docs.", websiteUrl: "https://docs.example.test/about", hasIcon: true });
  assert.ok(!JSON.stringify(kept).includes("cdn.example.test"));
  assert.ok(!JSON.stringify(kept).includes("Call search first."));
  assert.equal(suggestedAppName(kept), "Team Docs");
  assert.equal(suggestedAppName(mcpSuggestionForWeb({ name: "docs-server" })), "docs-server");
});

test("a website that isn't https is ignored; nothing without a name", () => {
  for (const websiteUrl of ["http://docs.example.test", "javascript:alert(1)", "data:text/html,hi", "not a url", 7]) {
    assert.equal(mcpSuggestionForWeb({ name: "docs", websiteUrl })?.websiteUrl, undefined, String(websiteUrl));
  }
  assert.equal(mcpSuggestionForWeb({ title: "Docs" }), null);
  assert.equal(mcpSuggestionForWeb(null), null);
  assert.equal(mcpSuggestionForWeb("docs"), null);
  assert.equal(mcpSuggestionForWeb({ name: "docs", iconUrl: "" })?.hasIcon, false);
});

test("a probe and an App view carry the web's copy only", () => {
  const probe = mcpProbeForWeb({ endpointUrl: "https://docs.example.test/mcp", outcome: "ready", latencyMs: 1, suggested: ANSWER });
  assert.ok(!JSON.stringify(probe).includes("cdn.example.test"));
  assert.ok(!JSON.stringify(probe).includes("instructions"));
  assert.equal(mcpProbeForWeb({ endpointUrl: "x", outcome: "ready", latencyMs: 1 }).suggested, undefined);
  const view = {
    profile: { name: "docs.example.test", description: null, homepageUrl: null, logoUrl: null },
    server: { endpointUrl: "https://docs.example.test/mcp", serverInfo: { protocolVersion: "2025-06-18", name: "docs-handshake" }, suggested: ANSWER },
    viewer: { canManage: true },
  } as unknown as McpAppViewWire;
  const kept = mcpAppViewForWeb(view);
  assert.ok(!JSON.stringify(kept).includes("cdn.example.test"));
  assert.ok(!JSON.stringify(kept).includes("instructions"));
  // Everything unset: all four are offered.
  assert.deepEqual(mcpSuggestionOffer(kept), { name: "Team Docs", description: "Search the team's docs.", homepageUrl: "https://docs.example.test/about", icon: true });
  // The name only while it is one the add flow fell back to (the host, or the handshake's name).
  assert.equal(mcpSuggestionOffer({ ...kept, profile: { ...kept.profile, name: "docs-handshake" } })?.name, "Team Docs");
  assert.equal(mcpSuggestionOffer({ ...kept, profile: { ...kept.profile, name: "Our docs" } })?.name, undefined);
  // A field the manager set is never offered; the icon not with a logo or once refused; nothing left: null.
  const set = { ...kept, profile: { name: "Our docs", description: "Ours.", homepageUrl: "https://ours.example.test/", logoUrl: null, category: null, whenToUse: null } };
  assert.deepEqual(mcpSuggestionOffer(set), { icon: true });
  assert.equal(mcpSuggestionOffer(set, { iconUnavailable: true }), null);
  assert.equal(mcpSuggestionOffer({ ...set, profile: { ...set.profile, logoUrl: "/uploads/logos/ours.png" } }), null);
  assert.equal(mcpSuggestionOffer({ ...kept, viewer: { canManage: false } }), null);
});
