import assert from "node:assert/strict";
import { __embedTestInternals, __setEmbedModeForTests, hostBarDrawsApps, hostConversationId, hostHeadHeight, hostOpenInBrowserShown, hostOpensApps, hostOpensMessages, hostOpensPeople, markHostOpenInBrowserShown, markHostToolbarDrawn, needsEmbedRepair, readHostDesktop, readHostExpanded, withEmbedParams } from "../src/embed";

const { parseEmbedMode } = __embedTestInternals;

// ── The contract ────────────────────────────────────────────────────────────
// ?embed=raft-settings-v1&shell=host|web
//
// Two dimensions on purpose (@MingQi): `embed` says "I am embedded", `shell` says
// "who owns the title bar". A bare `embed=1` collapses them and silently assumes
// every embed is host-shell.

test("host-shell embed is recognised", () => {
  const mode = parseEmbedMode("?embed=raft-settings-v1&shell=host");
  assert.equal(mode.embedded, true);
  assert.equal(mode.shell, "host");
});

test("web-shell embed keeps the header (no native title bar to duplicate)", () => {
  const mode = parseEmbedMode("?embed=raft-settings-v1&shell=web");
  assert.equal(mode.embedded, true);
  assert.equal(mode.shell, "web");
});

test("shell defaults to host when embedded and unspecified", () => {
  assert.equal(parseEmbedMode("?embed=raft-settings-v1").shell, "host");
});

test("an UNKNOWN embed version falls back to a normal page, never a broken one", () => {
  // Forward-compat: a future client shipping `raft-settings-v2` against an older web
  // build must get a plain page — not a half-applied contract.
  assert.equal(parseEmbedMode("?embed=raft-settings-v2&shell=host").embedded, false);
  assert.equal(parseEmbedMode("?embed=whatever").embedded, false);
});

test("legacy embed=1 is NOT honoured (@artin: 不用兼容)", () => {
  // Deliberate. An old client falls back to a normal page — one extra web header,
  // NOT the double header we are fixing. This assertion exists so that dropping
  // legacy support is a decision on the record, not an accident someone re-adds.
  assert.equal(parseEmbedMode("?embed=1").embedded, false);
  assert.equal(parseEmbedMode("?embed=1&shell=host").embedded, false);
});

test("no query string ⇒ not embedded", () => {
  assert.equal(parseEmbedMode("").embedded, false);
  assert.equal(parseEmbedMode("?foo=bar").embedded, false);
});

// ── The gate that matters most: this must be decided BEFORE the first paint ──
//
// If the embed decision lived in a `useEffect`, the first frame would render the
// header and the second would remove it — a visible flash — while every functional
// test stayed green, because the header IS gone by the time the assertion runs.
// `parseEmbedMode` is a pure sync function over the URL precisely so that the
// decision is available at module load. This test pins that it needs nothing async.
test("the decision is synchronous — no async, no effect, no store", () => {
  const before = Date.now;
  // If parseEmbedMode ever reached for a timer/микro-task, this would not be a pure
  // value by the time we read it. It returns immediately, from the string alone.
  const mode = parseEmbedMode("?embed=raft-settings-v1&shell=host");
  assert.equal(typeof mode.embedded, "boolean");
  assert.equal(Date.now, before);
});

test("chrome=none with the host shell: the native shell draws the page's toolbar too (#proj-workspace:#127)", () => {
  assert.equal(parseEmbedMode("?embed=raft-settings-v1&shell=host&chrome=none").chromeless, true);
  // Without it, or with the web shell (which keeps its own header), the page draws its toolbar.
  assert.equal(parseEmbedMode("?embed=raft-settings-v1&shell=host").chromeless, undefined);
  assert.equal(parseEmbedMode("?embed=raft-settings-v1&shell=web&chrome=none").chromeless, undefined);
  assert.equal(parseEmbedMode("?chrome=none").embedded, false);
});

test("back=host with the host shell: the page draws Back for the App, which closes it on #host=close (#proj-workspace:#264)", () => {
  assert.equal(parseEmbedMode("?embed=raft-settings-v1&shell=host&back=host").hostBack, true);
  assert.equal(parseEmbedMode("?embed=raft-settings-v1&shell=host&back=host&chrome=none").chromeless, true, "kept with chrome=none");
  // Without it, with another value, with the web shell (its own header has Back) or not embedded: nothing.
  assert.equal(parseEmbedMode("?embed=raft-settings-v1&shell=host").hostBack, undefined);
  assert.equal(parseEmbedMode("?embed=raft-settings-v1&shell=host&back=1").hostBack, undefined);
  assert.equal(parseEmbedMode("?embed=raft-settings-v1&shell=web&back=host").hostBack, undefined);
  assert.equal(parseEmbedMode("?back=host").embedded, false);
});

test("hostOpen=message with the host shell: the App opens a message over the page, asked with #host=open&to= (#proj-workspace:#351)", () => {
  assert.equal(parseEmbedMode("?embed=raft-settings-v1&shell=host&hostOpen=message").hostOpensMessages, true);
  // Another value, the web shell, or not embedded: nothing (the page goes to the message itself, as before).
  assert.equal(parseEmbedMode("?embed=raft-settings-v1&shell=host").hostOpensMessages, undefined);
  assert.equal(parseEmbedMode("?embed=raft-settings-v1&shell=host&hostOpen=artifact").hostOpensMessages, undefined);
  assert.equal(parseEmbedMode("?embed=raft-settings-v1&shell=host&hostOpen=").hostOpensMessages, undefined);
  assert.equal(parseEmbedMode("?embed=raft-settings-v1&shell=web&hostOpen=message").hostOpensMessages, undefined);
  assert.equal(parseEmbedMode("?hostOpen=message").embedded, false);
  __embedTestInternals.reset();
  const restore = __setEmbedModeForTests({ embedded: true, shell: "host", hostOpensMessages: true });
  try {
    assert.equal(hostOpensMessages(), true);
    // A navigation that dropped the query: the keeper puts it back with the rest.
    assert.equal(needsEmbedRepair("?embed=raft-settings-v1&shell=host&hostOpen=message"), false);
    assert.equal(needsEmbedRepair("?embed=raft-settings-v1&shell=host"), true);
    assert.equal(withEmbedParams(new URLSearchParams("")).get("hostOpen"), "message");
  } finally {
    restore();
    __embedTestInternals.reset();
  }
  const plain = __setEmbedModeForTests({ embedded: true, shell: "host" });
  try {
    assert.equal(hostOpensMessages(), false, "not declared: the page goes there itself");
    assert.equal(withEmbedParams(new URLSearchParams("")).has("hostOpen"), false);
  } finally {
    plain();
    __embedTestInternals.reset();
  }
});

test("hostOpen=app with the host shell: the App opens an App's homepage itself, asked with #host=open-app&to= (#proj-workspace:#356)", () => {
  assert.equal(parseEmbedMode("?embed=raft-settings-v1&shell=host&hostOpen=app").hostOpensApps, true);
  assert.equal(parseEmbedMode("?embed=raft-settings-v1&shell=host&hostOpen=app").hostOpensMessages, undefined, "app is not message");
  // A comma list naming it counts, `message` read from the same list.
  const both = parseEmbedMode("?embed=raft-settings-v1&shell=host&hostOpen=message,app");
  assert.deepEqual([both.hostOpensMessages, both.hostOpensApps], [true, true]);
  // Not named, another value, the web shell, or not embedded: nothing (the homepage link asks with #host=open-external, as before).
  assert.equal(parseEmbedMode("?embed=raft-settings-v1&shell=host&hostOpen=message").hostOpensApps, undefined);
  assert.equal(parseEmbedMode("?embed=raft-settings-v1&shell=host&hostOpen=apps").hostOpensApps, undefined);
  assert.equal(parseEmbedMode("?embed=raft-settings-v1&shell=web&hostOpen=app").hostOpensApps, undefined);
  assert.equal(parseEmbedMode("?hostOpen=app").embedded, false);
  __embedTestInternals.reset();
  const restore = __setEmbedModeForTests({ embedded: true, shell: "host", hostOpensApps: true });
  try {
    assert.equal(hostOpensApps(), true);
    assert.equal(hostOpensMessages(), false, "app is not message");
    // A navigation that dropped the query: the keeper puts it back with the rest.
    assert.equal(needsEmbedRepair("?embed=raft-settings-v1&shell=host&hostOpen=app"), false);
    assert.equal(needsEmbedRepair("?embed=raft-settings-v1&shell=host"), true);
    assert.equal(withEmbedParams(new URLSearchParams("")).get("hostOpen"), "app");
  } finally {
    restore();
    __embedTestInternals.reset();
  }
  const plain = __setEmbedModeForTests({ embedded: true, shell: "host" });
  try {
    assert.equal(hostOpensApps(), false, "not declared: #host=open-external, as before");
  } finally {
    plain();
    __embedTestInternals.reset();
  }
});

test("hostBar=apps with the host shell: the App's bottom bar draws the Apps a person adds, so the Apps page may offer Add to navigation bar (#proj-workspace:#503)", () => {
  assert.equal(parseEmbedMode("?embed=raft-settings-v1&shell=host&hostBar=apps").hostBarApps, true);
  assert.equal(parseEmbedMode("?embed=raft-settings-v1&shell=host&hostOpen=app&hostBar=apps").hostBarApps, true, "with hostOpen=app, as 1.35.0 opens the Apps page");
  assert.equal(parseEmbedMode("?embed=raft-settings-v1&shell=host&hostBar=places,apps").hostBarApps, true, "a comma list naming it counts");
  // Not declared (1.34.0), an unknown value, the web shell, or not embedded: nothing.
  assert.equal(parseEmbedMode("?embed=raft-settings-v1&shell=host&hostOpen=app").hostBarApps, undefined);
  assert.equal(parseEmbedMode("?embed=raft-settings-v1&shell=host&hostBar=app").hostBarApps, undefined);
  assert.equal(parseEmbedMode("?embed=raft-settings-v1&shell=host&hostBar=places").hostBarApps, undefined);
  assert.equal(parseEmbedMode("?embed=raft-settings-v1&shell=host&hostBar=").hostBarApps, undefined);
  assert.equal(parseEmbedMode("?embed=raft-settings-v1&shell=host&hostOpen=apps").hostBarApps, undefined, "hostOpen is not hostBar");
  assert.equal(parseEmbedMode("?embed=raft-settings-v1&shell=web&hostBar=apps").hostBarApps, undefined);
  assert.equal(parseEmbedMode("?hostBar=apps").embedded, false);
  __embedTestInternals.reset();
  const restore = __setEmbedModeForTests({ embedded: true, shell: "host", hostOpensApps: true, hostBarApps: true });
  try {
    assert.equal(hostBarDrawsApps(), true);
    // A navigation that dropped the query (an SPA route change, `/v/<n>`): the keeper puts it back with the rest.
    assert.equal(needsEmbedRepair("?embed=raft-settings-v1&shell=host&hostOpen=app&hostBar=apps"), false);
    assert.equal(needsEmbedRepair("?embed=raft-settings-v1&shell=host&hostOpen=app"), true);
    const repaired = withEmbedParams(new URLSearchParams(""));
    assert.deepEqual([repaired.get("hostBar"), repaired.get("hostOpen")], ["apps", "app"]);
    assert.equal(needsEmbedRepair(`?${repaired.toString()}`), false, "repaired once, the keeper has nothing left to write");
  } finally {
    restore();
    __embedTestInternals.reset();
  }
  const plain = __setEmbedModeForTests({ embedded: true, shell: "host", hostOpensApps: true });
  try {
    assert.equal(hostBarDrawsApps(), false, "not declared: no Add to navigation bar on the phone");
    assert.equal(withEmbedParams(new URLSearchParams("")).has("hostBar"), false);
  } finally {
    plain();
    __embedTestInternals.reset();
  }
  const web = __setEmbedModeForTests({ embedded: true, shell: "web", hostBarApps: true });
  try {
    assert.equal(hostBarDrawsApps(), false, "only with the host shell");
  } finally {
    web();
    __embedTestInternals.reset();
  }
});

test("hostOpen=message,app: the keeper puts both back in one value, so one write is enough", () => {
  __embedTestInternals.reset();
  const restore = __setEmbedModeForTests({ embedded: true, shell: "host", hostOpensMessages: true, hostOpensApps: true });
  try {
    assert.equal(needsEmbedRepair("?embed=raft-settings-v1&shell=host&hostOpen=message,app"), false, "as the App opened it: nothing to write");
    assert.equal(needsEmbedRepair("?embed=raft-settings-v1&shell=host&hostOpen=app,message"), false, "in either order");
    // One of them lost, or the whole query: both written back, never one in place of the other.
    assert.equal(needsEmbedRepair("?embed=raft-settings-v1&shell=host&hostOpen=message"), true);
    assert.equal(withEmbedParams(new URLSearchParams("embed=raft-settings-v1&shell=host&hostOpen=message")).get("hostOpen"), "message,app");
    const repaired = withEmbedParams(new URLSearchParams("tab=1"));
    assert.equal(repaired.get("hostOpen"), "message,app");
    assert.equal(needsEmbedRepair(`?${repaired.toString()}`), false, "repaired once, the keeper has nothing left to write");
  } finally {
    restore();
    __embedTestInternals.reset();
  }
});

test("hostOpen=person with the host shell: gated on person in hostOpen, independent of message (#proj-workspace:#524)", () => {
  // Declared alone or alongside message/app.
  const onlyPerson = parseEmbedMode("?embed=raft-settings-v1&shell=host&hostOpen=person");
  assert.deepEqual([onlyPerson.hostOpensMessages, onlyPerson.hostOpensPeople], [undefined, true]);
  const messageAndPerson = parseEmbedMode("?embed=raft-settings-v1&shell=host&hostOpen=message,person");
  assert.deepEqual([messageAndPerson.hostOpensMessages, messageAndPerson.hostOpensPeople], [true, true]);
  const reversed = parseEmbedMode("?embed=raft-settings-v1&shell=host&hostOpen=person,message");
  assert.deepEqual([reversed.hostOpensMessages, reversed.hostOpensPeople], [true, true]);
  // Shipped 1.39.1/1.40.0 App (`hostOpen=message` only): person is NOT enabled, message stays enabled.
  const messageOnly = parseEmbedMode("?embed=raft-settings-v1&shell=host&hostOpen=message");
  assert.deepEqual([messageOnly.hostOpensMessages, messageOnly.hostOpensPeople], [true, undefined]);
  // Unknown values, web shell, or not embedded: nothing.
  assert.equal(parseEmbedMode("?embed=raft-settings-v1&shell=host&hostOpen=people").hostOpensPeople, undefined);
  assert.equal(parseEmbedMode("?embed=raft-settings-v1&shell=web&hostOpen=message,person").hostOpensPeople, undefined);
  assert.equal(parseEmbedMode("?hostOpen=message,person").embedded, false);

  __embedTestInternals.reset();
  const restoreBoth = __setEmbedModeForTests({ embedded: true, shell: "host", hostOpensMessages: true, hostOpensPeople: true });
  try {
    assert.equal(hostOpensMessages(), true);
    assert.equal(hostOpensPeople(), true);
    assert.equal(needsEmbedRepair("?embed=raft-settings-v1&shell=host&hostOpen=message,person"), false);
    assert.equal(needsEmbedRepair("?embed=raft-settings-v1&shell=host&hostOpen=person,message"), false);
    assert.equal(needsEmbedRepair("?embed=raft-settings-v1&shell=host&hostOpen=message"), true);
    const repaired = withEmbedParams(new URLSearchParams("embed=raft-settings-v1&shell=host&hostOpen=message"));
    assert.equal(repaired.get("hostOpen"), "message,person");
    assert.equal(needsEmbedRepair(`?${repaired.toString()}`), false);
  } finally {
    restoreBoth();
    __embedTestInternals.reset();
  }

  const restoreMsgOnly = __setEmbedModeForTests({ embedded: true, shell: "host", hostOpensMessages: true });
  try {
    assert.equal(hostOpensMessages(), true);
    assert.equal(hostOpensPeople(), false, "message alone must never enable person");
    assert.equal(withEmbedParams(new URLSearchParams("")).get("hostOpen"), "message");
  } finally {
    restoreMsgOnly();
    __embedTestInternals.reset();
  }
});

test("hostMenu with the host shell: the App's own items for the page's ⋯, known names only, in its order (mobile #4635)", () => {
  assert.deepEqual(parseEmbedMode("?embed=raft-settings-v1&shell=host&hostMenu=desktop-mode,open-in-browser").hostMenu, ["desktop-mode", "open-in-browser"]);
  assert.deepEqual(parseEmbedMode("?embed=raft-settings-v1&shell=host&hostMenu=open-in-browser,desktop-mode").hostMenu, ["open-in-browser", "desktop-mode"], "the App's order");
  assert.deepEqual(parseEmbedMode("?embed=raft-settings-v1&shell=host&hostMenu=print,desktop-mode,desktop-mode").hostMenu, ["desktop-mode"], "an unknown name dropped, a repeat once");
  assert.deepEqual(parseEmbedMode("?embed=raft-settings-v1&shell=host&hostMenu=desktop-mode,open-in-browser,copy-link").hostMenu, ["desktop-mode", "open-in-browser", "copy-link"], "copy-link: the App copies the link");
  assert.deepEqual(parseEmbedMode("?embed=raft-settings-v1&shell=host&hostMenu=desktop-mode,copy-link,share-link,float-window").hostMenu, ["desktop-mode", "copy-link", "share-link", "float-window"], "float-window: the App floats the Artifact");
  assert.deepEqual(parseEmbedMode("?embed=raft-settings-v1&shell=host&hostMenu=desktop-mode,copy-link,share-link,row-expand").hostMenu, ["desktop-mode", "copy-link", "share-link", "row-expand"], "row-expand: the App expands the split-pane Artifact column");
  assert.equal(parseEmbedMode("?embed=raft-settings-v1&shell=host&hostMenu=print").hostMenu, undefined, "none known: none");
  assert.equal(parseEmbedMode("?embed=raft-settings-v1&shell=host&hostMenu=").hostMenu, undefined);
  assert.equal(parseEmbedMode("?embed=raft-settings-v1&shell=web&hostMenu=desktop-mode").hostMenu, undefined, "only with the host shell");
  assert.equal(parseEmbedMode("?hostMenu=desktop-mode").embedded, false);
});

test("the keeper keeps the one bar: hostToolbar=1 once drawn, the App's hostMenu as it wrote it, hostDesktop only where the query lost it", () => {
  __embedTestInternals.reset();
  const restore = __setEmbedModeForTests({ embedded: true, shell: "host", hostMenu: ["desktop-mode", "open-in-browser"] });
  try {
    const entry = "?embed=raft-settings-v1&shell=host&hostMenu=desktop-mode,open-in-browser,print&hostDesktop=on";
    assert.equal(needsEmbedRepair(entry), false, "as the App opened it: nothing to write");
    assert.equal(readHostDesktop(entry), true);
    assert.equal(markHostToolbarDrawn(), true);
    assert.equal(markHostToolbarDrawn(), false, "once");
    // A navigation that kept the query but not the flag (it was written outside the router): put back, alone.
    assert.equal(needsEmbedRepair(entry), true, "hostToolbar missing");
    const repaired = withEmbedParams(new URLSearchParams(entry));
    assert.equal(repaired.get("hostToolbar"), "1");
    assert.equal(repaired.get("hostMenu"), "desktop-mode,open-in-browser,print", "the App's own value, never rewritten");
    assert.equal(repaired.get("hostDesktop"), "on");
    // A navigation that dropped the query: all of it back, Desktop mode as last seen.
    const all = withEmbedParams(new URLSearchParams("tab=1"));
    assert.deepEqual([all.get("tab"), all.get("hostMenu"), all.get("hostToolbar"), all.get("hostDesktop")], ["1", "desktop-mode,open-in-browser", "1", "on"]);
    // The App switched it off: its value stands; nothing older is written over it.
    assert.equal(withEmbedParams(new URLSearchParams(`${entry.replace("hostDesktop=on", "hostDesktop=off")}&hostToolbar=1`)).get("hostDesktop"), "off");
  } finally {
    restore();
    __embedTestInternals.reset();
  }
});

test("hostOpenInBrowser=1 is marked only when hostMenu includes open-in-browser and kept across SPA navigations (#proj-mobile:#364)", () => {
  __embedTestInternals.reset();
  const withoutItem = __setEmbedModeForTests({ embedded: true, shell: "host", hostMenu: ["desktop-mode"] });
  try {
    assert.equal(hostOpenInBrowserShown(), false);
    assert.equal(markHostOpenInBrowserShown(), false, "no open-in-browser item: never marked");
    assert.equal(withEmbedParams(new URLSearchParams("")).has("hostOpenInBrowser"), false);
  } finally {
    withoutItem();
    __embedTestInternals.reset();
  }

  const restore = __setEmbedModeForTests({ embedded: true, shell: "host", hostMenu: ["desktop-mode", "open-in-browser"] });
  const prevWindow = (globalThis as { window?: unknown }).window;
  let href = "https://app.raft.build/artifacts/pt_1?embed=raft-settings-v1&shell=host&hostMenu=desktop-mode,open-in-browser";
  (globalThis as { window?: unknown }).window = {
    location: { get href() { return href; }, get search() { return new URL(href).search; } },
    history: {
      state: { idx: 1 },
      replaceState(_state: unknown, _unused: string, nextUrl: URL | string) {
        href = String(nextUrl);
      },
    },
  };
  try {
    assert.equal(markHostToolbarDrawn(), true);
    assert.equal(markHostOpenInBrowserShown(), true);
    assert.equal(hostOpenInBrowserShown(), true);
    assert.equal(new URL(href).searchParams.get("hostOpenInBrowser"), "1");
    assert.equal(markHostOpenInBrowserShown(), false, "idempotent after first mount");
    // Version switch drops query string: keeper restores both hostToolbar=1 and hostOpenInBrowser=1.
    assert.equal(needsEmbedRepair("?embed=raft-settings-v1&shell=host&hostMenu=desktop-mode,open-in-browser&hostToolbar=1"), true);
    const repaired = withEmbedParams(new URLSearchParams(""));
    assert.equal(repaired.get("hostToolbar"), "1");
    assert.equal(repaired.get("hostOpenInBrowser"), "1");
    assert.equal(needsEmbedRepair(`?${repaired.toString()}`), false);
  } finally {
    if (prevWindow === undefined) delete (globalThis as { window?: unknown }).window;
    else (globalThis as { window?: unknown }).window = prevWindow;
    restore();
    __embedTestInternals.reset();
  }
});

test("hostConversation with the host shell: the conversation the App opened the Artifact from, an id's characters only (#proj-workspace:#309)", () => {
  const id = "0b6d3c1e-9a2f-4c7e-8d11-2f3a4b5c6d7e";
  assert.equal(parseEmbedMode(`?embed=raft-settings-v1&shell=host&hostConversation=${id}`).hostConversation, id);
  assert.equal(parseEmbedMode("?embed=raft-settings-v1&shell=host&hostConversation=").hostConversation, undefined);
  assert.equal(parseEmbedMode("?embed=raft-settings-v1&shell=host&hostConversation=a%2Fb").hostConversation, undefined, "not an id: ignored");
  assert.equal(parseEmbedMode(`?embed=raft-settings-v1&shell=host&hostConversation=${"a".repeat(65)}`).hostConversation, undefined, "too long: ignored");
  assert.equal(parseEmbedMode(`?embed=raft-settings-v1&shell=web&hostConversation=${id}`).hostConversation, undefined, "only with the host shell");
  __embedTestInternals.reset();
  const restore = __setEmbedModeForTests({ embedded: true, shell: "host", hostConversation: id });
  try {
    assert.equal(hostConversationId(), id);
    // Picking another Artifact is a new address without the query: the keeper puts it back with the rest.
    assert.equal(needsEmbedRepair(`?embed=raft-settings-v1&shell=host&hostConversation=${id}`), false);
    assert.equal(needsEmbedRepair("?embed=raft-settings-v1&shell=host"), true);
    assert.equal(withEmbedParams(new URLSearchParams("")).get("hostConversation"), id);
  } finally {
    restore();
    __embedTestInternals.reset();
  }
  const plain = __setEmbedModeForTests({ embedded: true, shell: "host" });
  try {
    assert.equal(hostConversationId(), null, "none named: none");
  } finally {
    plain();
    __embedTestInternals.reset();
  }
});

test("without hostMenu the page never says it draws the only bar", () => {
  __embedTestInternals.reset();
  const restore = __setEmbedModeForTests({ embedded: true, shell: "host" });
  try {
    assert.equal(markHostToolbarDrawn(), false);
    assert.equal(withEmbedParams(new URLSearchParams("?embed=raft-settings-v1&shell=host")).has("hostToolbar"), false);
    assert.equal(readHostDesktop("?hostDesktop=on"), null, "no desktop-mode item: no Desktop mode");
    assert.equal(readHostExpanded("?hostExpanded=on"), null, "no row-expand item: no row expand state");
  } finally {
    restore();
    __embedTestInternals.reset();
  }
});

test("hostHead with the host shell: integer px 36..96 for split-pane header height, ignored outside range or non-host shells (#proj-workspace:#383)", () => {
  for (const valid of [36, 44, 56, 96]) {
    assert.equal(parseEmbedMode(`?embed=raft-settings-v1&shell=host&hostHead=${valid}`).hostHead, valid);
  }
  for (const invalid of ["", "0", "35", "97", "-1", "56.5", "56px", "abc", "00560", "044", "056"]) {
    assert.equal(parseEmbedMode(`?embed=raft-settings-v1&shell=host&hostHead=${encodeURIComponent(invalid)}`).hostHead, undefined, `reject ${invalid}`);
  }
  assert.equal(parseEmbedMode("?embed=raft-settings-v1&shell=web&hostHead=56").hostHead, undefined, "only with host shell");
  assert.equal(parseEmbedMode("?hostHead=56").embedded, false);

  __embedTestInternals.reset();
  const restore = __setEmbedModeForTests({ embedded: true, shell: "host", hostHead: 56 });
  try {
    assert.equal(hostHeadHeight(), 56);
    assert.equal(needsEmbedRepair("?embed=raft-settings-v1&shell=host&hostHead=56"), false);
    assert.equal(needsEmbedRepair("?embed=raft-settings-v1&shell=host"), true);
    assert.equal(withEmbedParams(new URLSearchParams("tab=1")).get("hostHead"), "56");
  } finally {
    restore();
    __embedTestInternals.reset();
  }
  const restoreWithContext = __setEmbedModeForTests({
    embedded: true,
    shell: "host",
    hostMenu: ["desktop-mode", "open-in-browser"],
    hostConversation: "conv-1",
    hostHead: 44,
  });
  try {
    assert.equal(markHostToolbarDrawn(), true);
    const merged = withEmbedParams(new URLSearchParams("embed=raft-settings-v1&shell=host&hostHead=44&tab=1"));
    assert.equal(merged.get("hostHead"), "44");
    assert.equal(merged.get("hostMenu"), "desktop-mode,open-in-browser");
    assert.equal(merged.get("hostConversation"), "conv-1");
    assert.equal(merged.get("hostToolbar"), "1");
    assert.equal(merged.get("tab"), "1");
  } finally {
    restoreWithContext();
    __embedTestInternals.reset();
  }
  const plain = __setEmbedModeForTests({ embedded: true, shell: "host" });
  try {
    assert.equal(hostHeadHeight(), null);
    assert.equal(withEmbedParams(new URLSearchParams("")).has("hostHead"), false);
  } finally {
    plain();
    __embedTestInternals.reset();
  }
});

test("lang is latched on both host and web shells and preserved by the keeper across version switches (#proj-workspace:#388)", () => {
  for (const valid of ["zh-CN", "zh-cn", "system", "pt-BR"]) {
    assert.equal(parseEmbedMode(`?embed=raft-settings-v1&shell=host&lang=${valid}`).lang, valid);
    assert.equal(parseEmbedMode(`?embed=raft-settings-v1&shell=web&lang=${valid}`).lang, valid);
  }
  assert.equal(parseEmbedMode("?embed=raft-settings-v1&shell=host&lang=%20zh-CN%20").lang, "zh-CN");
  for (const invalid of ["", "   ", "a/b", "en?x=1", "a".repeat(33)]) {
    assert.equal(parseEmbedMode(`?embed=raft-settings-v1&shell=host&lang=${encodeURIComponent(invalid)}`).lang, undefined, `reject ${invalid}`);
  }
  assert.equal(parseEmbedMode("?lang=zh-CN").embedded, false);
  assert.equal(parseEmbedMode("?lang=zh-CN").lang, undefined);

  __embedTestInternals.reset();
  const restore = __setEmbedModeForTests({ embedded: true, shell: "host", lang: "zh-CN" });
  try {
    assert.equal(needsEmbedRepair("?embed=raft-settings-v1&shell=host&lang=zh-CN"), false);
    // Switching Artifact versions (`/v/<n>`) drops the query string: keeper puts `lang` back.
    assert.equal(needsEmbedRepair("?embed=raft-settings-v1&shell=host"), true);
    const repaired = withEmbedParams(new URLSearchParams(""));
    assert.equal(repaired.get("lang"), "zh-CN");
    assert.equal(needsEmbedRepair(`?${repaired.toString()}`), false, "repaired once, keeper writes nothing more");
    // Explicit newer `lang` already in query is not overwritten.
    assert.equal(needsEmbedRepair("?embed=raft-settings-v1&shell=host&lang=ja"), false);
    assert.equal(withEmbedParams(new URLSearchParams("lang=ja")).get("lang"), "ja");
  } finally {
    restore();
    __embedTestInternals.reset();
  }

  const plain = __setEmbedModeForTests({ embedded: true, shell: "host" });
  try {
    assert.equal(needsEmbedRepair("?embed=raft-settings-v1&shell=host"), false);
    assert.equal(withEmbedParams(new URLSearchParams("")).has("lang"), false);
  } finally {
    plain();
    __embedTestInternals.reset();
  }
});

test("hostExpanded=on|off is read only with row-expand in hostMenu and preserved across SPA navigations without overwriting newer host values (#proj-mobile:#636)", () => {
  __embedTestInternals.reset();
  const restore = __setEmbedModeForTests({ embedded: true, shell: "host", hostMenu: ["desktop-mode", "row-expand"] });
  try {
    const entry = "?embed=raft-settings-v1&shell=host&hostMenu=desktop-mode,row-expand&hostExpanded=off";
    assert.equal(readHostExpanded(entry), false);
    assert.equal(needsEmbedRepair(entry), false);

    // App expands the column in place.
    const expanded = entry.replace("hostExpanded=off", "hostExpanded=on");
    assert.equal(readHostExpanded(expanded), true);

    // An SPA navigation drops the query string: keeper puts back the last seen hostExpanded=on.
    assert.equal(needsEmbedRepair("?embed=raft-settings-v1&shell=host&hostMenu=desktop-mode,row-expand"), true);
    const repaired = withEmbedParams(new URLSearchParams("tab=1"));
    assert.equal(repaired.get("hostExpanded"), "on");
    assert.equal(repaired.get("hostMenu"), "desktop-mode,row-expand");
    assert.equal(repaired.get("tab"), "1");
    assert.equal(needsEmbedRepair(`?${repaired.toString()}`), false);

    // App restores to off (e.g. Back key): explicit newer value in the query is never overwritten.
    assert.equal(withEmbedParams(new URLSearchParams("hostExpanded=off")).get("hostExpanded"), "off");

    // App removes hostExpanded from the embedded URL (no sibling column left): clears cached state and never re-injects it.
    const unavailable = "?embed=raft-settings-v1&shell=host&hostMenu=desktop-mode,row-expand";
    assert.equal(readHostExpanded(unavailable), null);
    assert.equal(needsEmbedRepair(unavailable), false);
    assert.equal(withEmbedParams(new URLSearchParams("tab=2")).has("hostExpanded"), false);

    // Sibling column returns: App sets hostExpanded=off again.
    assert.equal(readHostExpanded(`${unavailable}&hostExpanded=off`), false);
    assert.equal(withEmbedParams(new URLSearchParams("tab=3")).get("hostExpanded"), "off");
  } finally {
    restore();
    __embedTestInternals.reset();
  }
});
