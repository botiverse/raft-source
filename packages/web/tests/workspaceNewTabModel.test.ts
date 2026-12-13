// The New tab page's pure logic (workspace/newTab/newTabModel.ts, #proj-workspace:#490): ↑↓ walk every option shown
// and wrap, the first result is highlighted while typing (nothing with the field empty), an address reads as one,
// the words match, Recently seen picks what it may show, and a task's reference reads as one.
import assert from "node:assert/strict";
import { test } from "vitest";

import { addressOption, matchesQuery, optionIds, parseTaskReference, pickRecentlySeen, shownHighlight, shownSections, stepHighlight } from "../src/workspace/newTab/newTabModel";
import type { SeenObject } from "../src/workspace/shell/seenObjects";
import type { TabKey } from "../src/workspace/tabModule";
import type { NewTabSection } from "../src/workspace/newTab/newTabModel";

const section = (id: NewTabSection["id"], ids: string[]): NewTabSection => ({
  id,
  heading: id,
  layout: id === "apps" ? "tiles" : "rows",
  options: ids.map((each) => ({ type: "address", id: each, url: `https://${each}/`, host: each })),
});

test("↑↓ walk through everything shown, App tiles included, in one order, and wrap", () => {
  const ids = optionIds([section("channel", ["d1", "d2"]), section("seen", []), section("apps", ["app1"])]);
  assert.deepEqual(ids, ["d1", "d2", "app1"]);
  assert.equal(stepHighlight(ids, null, 1), "d1");
  assert.equal(stepHighlight(ids, null, -1), "app1");
  assert.equal(stepHighlight(ids, "app1", 1), "d1");
  assert.equal(stepHighlight(ids, "d1", -1), "app1");
  assert.equal(stepHighlight(ids, "gone", 1), "d1");
  assert.equal(stepHighlight([], "d1", 1), null);
});

test("the first result is highlighted while typing; with the field empty, nothing until an arrow chooses one", () => {
  const ids = ["d1", "d2"];
  assert.equal(shownHighlight(ids, null, true), "d1");
  assert.equal(shownHighlight(ids, null, false), null);
  assert.equal(shownHighlight(ids, "d2", false), "d2");
  // One chosen that is no longer shown: back to the first while typing.
  assert.equal(shownHighlight(ids, "x", true), "d1");
});

test("a part with nothing in it isn't shown", () => {
  assert.deepEqual(shownSections([section("channel", []), null, section("apps", ["a"])]).map((each) => each.id), ["apps"]);
});

test("an address: a URL or a domain opens as a web page; words, a bare word or another scheme don't", () => {
  assert.deepEqual(addressOption("example.com"), { type: "address", id: "address", url: "https://example.com/", host: "example.com" });
  assert.equal(addressOption("http://localhost:3000/x")?.url, "http://localhost:3000/x");
  assert.equal(addressOption("launch plan"), null);
  assert.equal(addressOption("roadmap"), null);
  assert.equal(addressOption("javascript://alert(1)"), null);
});

test("the words match when each is in the name or its place, whatever the case", () => {
  assert.equal(matchesQuery("launch PLAN", "Launch plan v3"), true);
  assert.equal(matchesQuery("plan marketing", "Launch plan", "#marketing"), true);
  assert.equal(matchesQuery("roadmap", "Launch plan"), false);
  assert.equal(matchesQuery("  ", "anything"), false);
});

const seenOf = (id: string, extra: Partial<SeenObject> = {}): SeenObject => ({
  key: `artifact:${id}` as TabKey,
  ref: { kind: "artifact", artifactId: id },
  label: { source: "object", icon: null, title: id },
  anchor: "channel:ch-1",
  at: 0,
  ...extra,
});

test("Recently seen: newest first, without what is open or already shown, nothing that can't be seen or isn't a tab, at most the cap", () => {
  const seen = [
    seenOf("open"),
    seenOf("shown"),
    seenOf("untitled", { label: { source: "object", icon: null, title: null } }),
    seenOf("left", { anchor: "channel:gone" }),
    seenOf("image", { ref: { kind: "file", fileId: "f", file: { filename: "a.png", mimeType: "image/png", sizeBytes: 1 } }, key: "file:f" as TabKey }),
    seenOf("a"),
    seenOf("b"),
    seenOf("c"),
  ];
  const picked = pickRecentlySeen(seen, {
    open: new Set(["artifact:open"]),
    shown: new Set(["artifact:shown"]),
    stillThere: (anchor) => anchor !== "channel:gone",
    opensAsTab: (ref) => ref.kind !== "file",
    max: 2,
  });
  assert.deepEqual(picked.map((each) => each.key), ["artifact:a", "artifact:b"]);
});

test("a task's reference: #7 (this conversation's), launch-week:#25 and #launch-week:#25 (a channel's), dm:@Martin:#7 (a DM's), lounge:@Remy:#7", () => {
  assert.deepEqual(parseTaskReference("#7"), { board: "here", number: 7 });
  assert.deepEqual(parseTaskReference(" launch-week:#25 "), { board: "channel", name: "launch-week", number: 25 });
  assert.deepEqual(parseTaskReference("#launch-week:#25"), { board: "channel", name: "launch-week", number: 25 });
  assert.deepEqual(parseTaskReference("#发布:#3"), { board: "channel", name: "发布", number: 3 });
  assert.deepEqual(parseTaskReference("dm:@Martin:#7"), { board: "dm", name: "Martin", number: 7 });
  assert.deepEqual(parseTaskReference("dm:@martin~agent:#7"), { board: "dm", name: "martin", number: 7 });
  assert.deepEqual(parseTaskReference("lounge:@Remy:#7"), { board: "lounge", name: "Remy", number: 7 });
  for (const words of ["7", "#", "#0", "#7a", "launch week:#2", "launch-week:7", "launch-week:#", "#a:#b", "dm:#4"]) {
    assert.equal(parseTaskReference(words), null, words);
  }
});
