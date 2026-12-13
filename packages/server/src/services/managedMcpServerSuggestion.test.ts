import assert from "node:assert/strict";
import {
  MCP_SUGGESTED_ICON_DATA_MAX_CHARS,
  mcpServerSuggestion,
  mcpStoredServerInfo,
  publicMcpServerInfo,
  suggestedIconUrl,
  suggestedLine,
  suggestedName,
  suggestedText,
} from "./managedMcpServerSuggestion";

const BIDI_OVERRIDE = String.fromCodePoint(0x202e);
const ZERO_WIDTH_SPACE = String.fromCodePoint(0x200b);
const LINE_SEPARATOR = String.fromCodePoint(0x2028);
const BELL = String.fromCodePoint(0x07);
const ZWJ_EMOJI = "\u{1F469}‍\u{1F4BB}";

test("⭐ list-02: one-line fields are plain text on one line, without controls or bidi overrides", () => {
  assert.equal(suggestedLine(`  Acme${BIDI_OVERRIDE}\n${BELL}Tracker${LINE_SEPARATOR}${ZERO_WIDTH_SPACE}Pro  `, 120), "Acme Tracker Pro");
  assert.equal(suggestedLine(`Dev ${ZWJ_EMOJI}`, 120), `Dev ${ZWJ_EMOJI}`, "emoji joiners are kept");
  assert.equal(suggestedLine("<script>alert(1)</script>", 120), "<script>alert(1)</script>", "text, not HTML: never parsed, the web shows it as text");
  assert.equal(suggestedLine(" \n\t ", 120), undefined);
  assert.equal(suggestedLine(42, 120), undefined);
  assert.equal(suggestedLine("😀".repeat(5), 3), "😀", "capped in UTF-16 code units, never splitting a surrogate pair");
});

test("⭐ a suggested App name is one line of at most 80 characters, the limit of every App's name", () => {
  const emoji = String.fromCodePoint(0x1f680);
  assert.equal(suggestedName("x".repeat(500)), "x".repeat(80));
  assert.equal(suggestedName(emoji.repeat(100)), emoji.repeat(60), "the read cap (120 code units) comes first; 60 emoji fit in 80 characters");
  assert.equal(suggestedName(`${"a".repeat(79)} b`), "a".repeat(79), "no trailing space after the cut");
  assert.equal(suggestedName(`Acme${ZERO_WIDTH_SPACE}\nTracker`), "Acme Tracker");
  assert.equal(suggestedName(" \n "), undefined);
  const suggestion = mcpServerSuggestion({ name: "n".repeat(200), title: "t".repeat(200) }, undefined);
  assert.equal(suggestion?.name, "n".repeat(80));
  assert.equal(suggestion?.title, "t".repeat(80));
  assert.equal(mcpStoredServerInfo("2025-06-18", { name: "s".repeat(200) }, undefined).name, "s".repeat(80), "the add form falls back to it");
});

test("multi-line text keeps paragraphs, at most one blank line in a row, capped", () => {
  assert.equal(suggestedText("One.  \r\n\r\n\r\n\r\nTwo.\tthree", 4_000), "One.\n\nTwo. three");
  assert.equal(suggestedText("a".repeat(5_000), 4_000)?.length, 4_000);
});

test("the read cap is in UTF-16 code units and never splits an emoji's surrogate pair", () => {
  const emoji = String.fromCodePoint(0x1f680); // 2 code units
  const name = suggestedLine(emoji.repeat(100), 120);
  assert.equal(name?.length, 120, "60 emoji, not 120");
  assert.equal(suggestedLine(`a${emoji.repeat(100)}`, 120), `a${emoji.repeat(59)}`, "the half pair at the cut is dropped");
  assert.equal(suggestedText(emoji.repeat(3_000), 4_000)?.length, 4_000);
});

test("⭐ an icon is an https image or a small data: image (SVG too, #proj-apps:#152); never svgz, http or a script URL", () => {
  const png = "https://cdn.example.test/icon.png";
  assert.equal(suggestedIconUrl([{ src: png }]), png);
  assert.equal(suggestedIconUrl([{ src: `${png}#large` }]), png, "the fragment is dropped");
  assert.equal(suggestedIconUrl([{ src: "https://cdn.example.test/icon.svg" }]), "https://cdn.example.test/icon.svg", "SVG by path");
  assert.equal(suggestedIconUrl([{ src: "https://cdn.example.test/icon", mimeType: "image/svg+xml" }]), "https://cdn.example.test/icon", "SVG by type");
  assert.equal(suggestedIconUrl([{ src: "https://cdn.example.test/icon.svgz" }]), undefined, "compressed SVG");
  assert.equal(suggestedIconUrl([{ src: "http://cdn.example.test/icon.png" }]), undefined);
  assert.equal(suggestedIconUrl([{ src: "https://user:pw@cdn.example.test/icon.png" }]), undefined);
  assert.equal(suggestedIconUrl([{ src: "javascript:alert(1)" }]), undefined);
  assert.equal(suggestedIconUrl([{ src: "data:image/svg+xml;base64,PHN2Zz4=" }]), "data:image/svg+xml;base64,PHN2Zz4=");
  assert.equal(suggestedIconUrl([{ src: "data:text/html;base64,PGI+" }]), undefined);
  assert.equal(suggestedIconUrl([{ src: "data:image/png;base64,iVBORw0KGgo=" }]), "data:image/png;base64,iVBORw0KGgo=");
  assert.equal(suggestedIconUrl([{ src: `data:image/png;base64,${"A".repeat(MCP_SUGGESTED_ICON_DATA_MAX_CHARS)}` }]), undefined, "over the size cap");
  assert.equal(suggestedIconUrl([{ src: "https://cdn.example.test/dark.png", theme: "dark" }, { src: png, theme: "light" }]), png, "one not made for a dark background first");
  assert.equal(suggestedIconUrl([{ src: "https://cdn.example.test/dark.png", theme: "dark" }]), "https://cdn.example.test/dark.png", "else whatever is usable");
  assert.equal(suggestedIconUrl("not a list"), undefined);
});

test("the suggestion leaves out what the server did not say; the name falls back to the title", () => {
  assert.deepEqual(mcpServerSuggestion({ name: "acme", version: "1" }, undefined), { name: "acme" });
  assert.deepEqual(mcpServerSuggestion({ name: " ", title: "Acme" }, undefined), { name: "Acme" }, "no title repeated as the name");
  assert.equal(mcpServerSuggestion({ version: "1" }, "instructions"), undefined, "nothing to call it: no suggestion");
  assert.deepEqual(mcpServerSuggestion({ name: "acme", websiteUrl: "http://acme.example.test" }, "Use search."), { name: "acme", instructions: "Use search." });
});

test("⭐ the stored server info keeps its old shape for every viewer; the suggestion is split off", () => {
  const stored = mcpStoredServerInfo("2025-11-25", { name: "acme", version: "1.0", title: "Acme" }, undefined);
  assert.deepEqual(stored, { protocolVersion: "2025-11-25", name: "acme", version: "1.0", suggested: { name: "acme", title: "Acme" } });
  assert.deepEqual(publicMcpServerInfo(stored), { protocolVersion: "2025-11-25", name: "acme", version: "1.0" });
  assert.equal(publicMcpServerInfo(null), null);
  assert.equal(mcpStoredServerInfo(undefined, undefined, undefined).protocolVersion, "unknown");
});

test("⭐ a hostile server's huge text is cut before any pattern runs (no event-loop stall)", () => {
  const spaces = " ".repeat(1024 * 1024);
  const startedAt = performance.now();
  assert.equal(suggestedText(`${spaces}x`, 4_000), undefined, "only the first stretch is read");
  assert.equal(suggestedLine(`${spaces}x`, 120), undefined);
  assert.deepEqual(mcpServerSuggestion({ name: "ok", description: `a${spaces}b` }, `${"\n".repeat(1024 * 1024)}x`), { name: "ok", description: "a" });
  assert.ok(performance.now() - startedAt < 1_000, `took ${Math.round(performance.now() - startedAt)} ms`);
});

test("lone surrogates are replaced (Postgres jsonb refuses them); every format character but ZWJ is removed", () => {
  const lone = String.fromCharCode(0xd800);
  assert.equal(suggestedLine(`a${lone}b`, 120), "a\uFFFDb");
  const hidden = ["\u00AD", "\u061C", "\u034F", "\u180E", "\uFFF9", "\u{E0041}", "\u2066"].join("");
  assert.equal(suggestedLine(`vis${hidden}ible`, 120), "visible");
  assert.equal(suggestedLine(`Dev ${ZWJ_EMOJI}`, 120), `Dev ${ZWJ_EMOJI}`);
});
