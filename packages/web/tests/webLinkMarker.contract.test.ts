import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

// A link to a page outside Raft that a person reads in a conversation is a content link: it carries the marker
// (`webLinkProps`, features/webPreview/webLinkRouting.ts) so the link router decides where it opens (How web links
// open, the first-time question, Open in Raft). The marker is opt-in, so a new surface can forget it and its links
// would go straight to the system browser again (#proj-workspace:#293: App link chips did). A card's button and an
// action card's button are content links too (#proj-workspace:#506): they follow How web links open like a message's.
//
// So in the places conversation content is drawn, every `target="_blank"` anchor is either marked or named in OUTSIDE
// with why it must open outside. A new one fails here: spread `webLinkProps` on it, or state its reason.
//
// The rest of packages/web/src (#proj-workspace:#506; raft-design navigation.md, "Where Raft isn't signed in": every
// entry asks the same one place, none decides for itself):
// - a `target="_blank"` anchor whose address isn't written out (a string, or a module's UPPER_CASE constant: Raft's
//   own docs, pricing, terms) carries a link marker (`webLinkProps`, `appTabLinkProps`, `besideLinkProps`), or its
//   file is in CHROME with why it is Raft's own, not content;
// - `window.open` of an address that isn't written out is the built-in browser's (features/webPreview) or in
//   WINDOW_OPEN with why;
// - How web links open is read only by its store, the one link decision and what shows that decision's answer
//   (PREFERENCE_READERS).

const SRC = path.resolve(__dirname, "../src");
const CONTENT = ["components/message", "components/markdown", "components/channel/ChannelDescription.tsx", "components/actions"];
const OUTSIDE = new Map<string, { anchors: number; why: string }>([]);

const ANCHOR = /(?<![[\w])target="_blank"/g;
const MARKED = /webLinkProps\)?\}/g;

function files(entry: string, ext: RegExp = /\.tsx$/): string[] {
  const full = path.join(SRC, entry);
  if (!statSync(full).isDirectory()) return [entry];
  return readdirSync(full).flatMap((name) => {
    const child = entry === "." ? name : `${entry}/${name}`;
    if (statSync(path.join(full, name)).isDirectory()) return files(child, ext);
    return ext.test(name) && !/\.test\.tsx?$/.test(name) ? [child] : [];
  });
}

/** A file's code, without its comment lines. */
function codeOf(file: string): string {
  return readFileSync(path.join(SRC, file), "utf8").split("\n").filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line)).join("\n");
}

test("every new-tab link where conversation content is drawn carries the content-link marker, or says why not", () => {
  const seen = new Set<string>();
  for (const file of CONTENT.flatMap((entry) => files(entry))) {
    const code = codeOf(file);
    const anchors = code.match(ANCHOR)?.length ?? 0;
    if (anchors === 0) continue;
    const marked = code.match(MARKED)?.length ?? 0;
    const outside = OUTSIDE.get(file)?.anchors ?? 0;
    if (outside > 0) seen.add(file);
    assert.equal(marked + outside, anchors, `${file}: ${anchors} target="_blank" anchor(s), ${marked} marked with webLinkProps, ${outside} named in OUTSIDE`);
  }
  assert.deepEqual([...OUTSIDE.keys()].filter((file) => !seen.has(file)), [], "OUTSIDE names a file with no such anchor left");
});

/** Every file of packages/web/src, `.ts` and `.tsx`, but tests. */
const ALL = files(".", /\.tsx?$/);

/**
 * Where what opens at `from` closes: the first `closer` outside strings and brackets (a JSX tag's `>`, a call's `)`,
 * an expression's `}`), or the end.
 */
function closeOf(code: string, from: number, closer: ">" | ")" | "}"): number {
  let depth = 0;
  let quote: string | null = null;
  for (let at = from; at < code.length; at += 1) {
    const char = code[at];
    if (quote) {
      if (char === "\\") at += 1;
      else if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'" || char === "`") quote = char;
    else if (char === "{" || char === "(" || char === "[") depth += 1;
    else if (char === "}" || char === ")" || char === "]") {
      if (depth === 0 && char === closer) return at;
      depth -= 1;
    } else if (char === ">" && depth === 0 && closer === ">" && code[at - 1] !== "=") return at;
  }
  return code.length;
}

/** An address written out: a string, or a module's UPPER_CASE constant (or one of its fields). */
const LITERAL_ADDRESS = /^(?:"[^"]*"|'[^']*'|`[^`$]*`|[A-Z][A-Z0-9_]*(?:\.[A-Za-z_]\w*)*)$/;

/**
 * A new-tab link, in any of the shapes the app writes one: `target="_blank"` on the tag, `{ target: "_blank" }` spread
 * on it, or the computer feature's NewTabLink (an anchor with `target="_blank"` of its own).
 */
const NEW_TAB_LINK = /(?<![[\w])target="_blank"|(?<=\{\s*)target:\s*"_blank"|<NewTabLink\b/g;

/**
 * Each new-tab link of `code` (NEW_TAB_LINK): whether its address is written out, and whether it carries a link
 * marker. `appTabLinkProps` always comes with `webLinkProps`; `besideLinkProps` alone is a card button's web frame
 * outside Raft Desktop (MessageCardBody), where Raft Desktop marks the same button `webLinkProps`.
 */
function blankAnchors(code: string): { literal: boolean; marked: boolean }[] {
  return [...code.matchAll(NEW_TAB_LINK)].map((match) => {
    const at = match.index ?? 0;
    // An object of an anchor's props: what is written around it (its address is never written out there).
    if (match[0].startsWith("target:")) return { literal: false, marked: /\b(?:webLinkProps|appTabLinkProps|besideLinkProps)\b/.test(code.slice(Math.max(0, at - 400), at + 400)) };
    const start = code.lastIndexOf("<", at);
    const tag = code.slice(start, closeOf(code, start + 1, ">"));
    const href = /\shref=(?:"([^"]*)"|\{)/.exec(tag);
    let address: string | null = null;
    if (href?.[1] !== undefined) address = `"${href[1]}"`;
    else if (href) {
      const open = href.index + href[0].length;
      address = tag.slice(open, closeOf(tag, open, "}")).trim();
    }
    return { literal: address !== null && LITERAL_ADDRESS.test(address), marked: /\b(?:webLinkProps|appTabLinkProps|besideLinkProps)\b/.test(tag) };
  });
}

// Raft's own chrome and Raft's own pages: anchors whose address comes from Raft (or the person's own setup), not from
// what someone wrote or an App sent. They keep their own `target="_blank"` (the system browser in Raft Desktop;
// raft-design navigation.md, "Where Raft isn't signed in": Raft's own links aren't pages someone was sent).
const CHROME = new Map<string, { anchors: number; why: string }>([
  ["apps/artifacts/ArtifactAttachment.tsx", { anchors: 2, why: "an Artifact's own page (Raft's), opened by its card's own handler" }],
  ["apps/artifacts/ArtifactMessageCard.tsx", { anchors: 2, why: "an Artifact's own page (Raft's): the card's fallback link and Open in new page" }],
  ["apps/artifacts/PublicArtifactAiActions.tsx", { anchors: 1, why: "the public Artifact page's Ask an AI links, addresses Raft composes (raft-design: chrome)" }],
  ["components/agent/RuntimeFormV2HintText.tsx", { anchors: 1, why: "a runtime's setup hint, from Raft's own copy" }],
  ["components/auth/OpenInBrowserSignInGuide.tsx", { anchors: 1, why: "Raft's own sign-in page, opened in the browser on purpose" }],
  ["components/deeplinks/OpenInAppOfferGate.tsx", { anchors: 1, why: "Raft's own app download (App Store, or Raft's download page)" }],
  ["components/integrations/AppSetup.tsx", { anchors: 2, why: "an App's setup sign-in, a round trip that comes back by itself (navigation.md: sign-in round trips)" }],
  ["components/layout/RailAppPlace.tsx", { anchors: 2, why: "the rail's App place, opened by the rail's own rules (openObject from: rail), not a link someone was sent" }],
  ["components/machine/RuntimeUsageSurface.tsx", { anchors: 1, why: "a runtime's readiness help, from Raft's own copy" }],
  ["components/settings/SettingsSidebarList.tsx", { anchors: 1, why: "Settings' own items (docs, help)" }],
  ["components/settings/mcpApps/McpOAuthClientFields.tsx", { anchors: 2, why: "the setup steps' console pages (Google Cloud), from Raft's own copy" }],
  ["features/agent/AgentStatusBadge.tsx", { anchors: 1, why: "a status's help link, from Raft's own copy" }],
  ["features/computer/NewTabLink.tsx", { anchors: 1, why: "the wrapper itself (its address is its caller's): each use is checked where it is written" }],
  ["features/computer/RuntimeSignInDialog.tsx", { anchors: 3, why: "a runtime's sign-in (its authorize, device-code, and terms/disclosure pages), opened in the person's own browser" }],
  ["components/AnnouncementSidebarCard.tsx", { anchors: 1, why: "an announcement's own links, written by Raft (chrome)" }],
  ["features/computer/RuntimeInstallDialog.tsx", { anchors: 1, why: "a runtime's install source, from Raft's own catalog" }],
  ["features/settings/about/MobileAppDownloads.tsx", { anchors: 2, why: "Raft's own app downloads (store listings)" }],
  ["features/webPreview/WebPreviewHead.tsx", { anchors: 1, why: "the built-in browser's own way out: a framed page that refuses to show, opened in a new tab" }],
  ["pages/MobileDownloadChooserPage.tsx", { anchors: 2, why: "Raft's own app downloads (store listings)" }],
]);

test("every new-tab link to an address that isn't written out is a marked content link, or Raft's own chrome", () => {
  const seen = new Set<string>();
  const failures: string[] = [];
  for (const file of ALL) {
    const loose = blankAnchors(codeOf(file)).filter((anchor) => !anchor.literal && !anchor.marked).length;
    if (loose === 0) continue;
    const chrome = CHROME.get(file)?.anchors ?? 0;
    if (chrome > 0) seen.add(file);
    if (loose !== chrome) failures.push(`${file}: ${loose} unmarked target="_blank" anchor(s) to an address that isn't written out, ${chrome} named in CHROME`);
  }
  assert.deepEqual(failures, [], "spread webLinkProps on a content link, or name Raft's own chrome in CHROME with why");
  assert.deepEqual([...CHROME.keys()].filter((file) => !seen.has(file)), [], "CHROME names a file with no such anchor left");
});

// window.open of an address that isn't written out, outside the built-in browser's module: why each may.
const WINDOW_OPEN = new Map<string, { opens: number; why: string }>([
  // An Artifact frame's and an HTML attachment preview's links go through the one decision for a frame's link
  // (features/webPreview/frameLinks.ts, #proj-workspace:#506 PR 3b); in a browser it hands the attachment's to this one.
  ["components/message/attachmentPreviewExternalLink.ts", { opens: 1, why: "an HTML attachment preview's link in a browser: its about:blank reservation, called only by frameLinks" }],
  ["apps/artifacts/artifactWindow.ts", { opens: 2, why: "an Artifact's own page (Raft's), in its window or a new page" }],
  ["components/AnnouncementModalContent.tsx", { opens: 1, why: "an announcement's call to action, written by Raft (chrome)" }],
  ["components/billing/AddSeatsDialog.tsx", { opens: 2, why: "Stripe checkout, a payment round trip (chrome)" }],
  ["components/billing/PrepaidSeatsPart.tsx", { opens: 2, why: "Stripe checkout, a payment round trip (chrome)" }],
  ["components/markdown/CustomProtocolLink.tsx", { opens: 1, why: "another application's link (obsidian:// and the like), after its own confirm: not a web page" }],
  ["components/message/useOpenRaftPermalink.ts", { opens: 2, why: "a link to Raft's own page, which opens as itself" }],
  ["components/topbar/WorkspaceStripButton.tsx", { opens: 1, why: "another Server of Raft's own, in a new page" }],
  ["utils/serverSwitcherNavigation.ts", { opens: 1, why: "the server switcher's middle click: another Server of Raft's own, in a new page" }],
  ["hooks/useJoinCommunityFlow.tsx", { opens: 1, why: "Raft's own community Server, in a new page (chrome)" }],
]);

/** The first argument of each `window.open(` call in `code`, and `window.open` passed as a value (its address unknown here). */
function windowOpens(code: string): string[] {
  const passed = [...code.matchAll(/(?<!["'\w.])window\.open\b(?!\s*\()/g)].map(() => "a value");
  return passed.concat([...code.matchAll(/\bwindow\.open\(/g)].map((match) => {
    const open = (match.index ?? 0) + match[0].length;
    const args = code.slice(open, closeOf(code, open, ")"));
    let depth = 0;
    for (let at = 0; at < args.length; at += 1) {
      if ("([{".includes(args[at])) depth += 1;
      else if (")]}".includes(args[at])) depth -= 1;
      else if (args[at] === "," && depth === 0) return args.slice(0, at).trim();
    }
    return args.trim();
  }));
}

test("window.open of an address that isn't written out is the built-in browser's, or says why", () => {
  const seen = new Set<string>();
  const failures: string[] = [];
  for (const file of ALL) {
    if (file.startsWith("features/webPreview/")) continue;
    const loose = windowOpens(codeOf(file)).filter((address) => !LITERAL_ADDRESS.test(address)).length;
    if (loose === 0) continue;
    const named = WINDOW_OPEN.get(file)?.opens ?? 0;
    if (named > 0) seen.add(file);
    if (loose !== named) failures.push(`${file}: ${loose} window.open of an address that isn't written out, ${named} named in WINDOW_OPEN`);
  }
  assert.deepEqual(failures, [], "open a web page through openObject (the one link decision), or name the file in WINDOW_OPEN with why");
  assert.deepEqual([...WINDOW_OPEN.keys()].filter((file) => !seen.has(file)), [], "WINDOW_OPEN names a file with no such call left");
});

// Who may read How web links open: its store, the one link decision, and what shows that decision's answer.
const PREFERENCE_READERS = new Map<string, string>([
  ["store/webLinkOpenPreference.ts", "the setting's own store"],
  ["features/webPreview/pageLinkOpener.ts", "the one link decision (decideWebLinkOpen)"],
  ["features/webPreview/webLinkOpen.ts", "opensInRaft: asks the same decision, for the ↗ that shows its answer"],
  ["features/webPreview/useOpensInRaft.ts", "asks opensInRaft again when the setting changes"],
  ["features/webPreview/HowWebLinksOpenSetting.tsx", "the setting itself, in Settings"],
]);

test("How web links open is read only by the one link decision and what shows its answer", () => {
  const readers = ALL.filter((file) => /\b(?:readWebLinkOpenPreference|useWebLinkOpenPreference|WEB_LINK_OPEN_PREFERENCE_STORAGE_KEY)\b|raft_web_link_open_preference/.test(codeOf(file)));
  assert.deepEqual(readers.filter((file) => !PREFERENCE_READERS.has(file)), [], "decide through openObject (pageLinkOpener decideWebLinkOpen), never by reading the setting");
  assert.deepEqual([...PREFERENCE_READERS.keys()].filter((file) => !readers.includes(file)), [], "PREFERENCE_READERS names a file that no longer reads it");
});
