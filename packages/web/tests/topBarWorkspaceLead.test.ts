// The web top bar's workspace avatar sits on the rail icons' centre line, at
// both rail sizes. The expected line is derived here from raft-ui itself (the
// AppRail recipe's classes and the rail tokens in foundation.css), not from the
// module under test, so a wrong assumption about the rail's box shows up.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { IntlProvider } from "react-intl";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it } from "vitest";
import { mergedMessages } from "../src/i18n/messages";
import { AppTopBar } from "../src/components/topbar/AppTopBar";
import {
  TOPBAR_RAIL_WIDTH_CLASS,
  WORKSPACE_AVATAR_PX,
  WORKSPACE_BUTTON_BORDER_PX,
  WORKSPACE_BUTTON_PAD_PX,
  WORKSPACE_LEAD_PAD,
  WORKSPACE_LEAD_PULL,
} from "../src/components/topbar/workspaceLead";

const raftUiDist = dirname(createRequire(import.meta.url).resolve("@botiverse/raft-ui"));
const read = (rel: string) => readFileSync(join(raftUiDist, rel), "utf8");

/** Evaluates a CSS math expression written in px, max()/min() and the rail's variables. */
function px(expr: string, vars: Record<string, number>): number {
  const js = expr
    .replace(/var\(--([a-z-]+)\)/g, (_m, name: string) => {
      if (!(name in vars)) throw new Error(`unknown variable --${name}`);
      return String(vars[name]);
    })
    .replace(/(\d+(?:\.\d+)?)px/g, "$1")
    .replace(/\bmax\(/g, "Math.max(")
    .replace(/\bmin\(/g, "Math.min(");
  return Function(`return ${js};`)() as number;
}

// raft-ui's AppRail root: a column `w-(--rail-width)` wide (`--rail-width-short`
// in a window shorter than 600px, by its own media class) with a `border-r`
// seam (Tailwind: 1px), its items `items-center`. Tailwind's preflight makes
// every box border-box, so the seam is inside the width and the items centre in
// the width less the seam.
const appRailRoot = /root:\s*\[([\s\S]*?)\],\s*header:/.exec(read("components/app-rail/app-rail.recipe.mjs"))![1];
const SEAM_PX = 1;
const SHORT_WINDOW = "[@media(max-height:600px)]";

/** Width classes as [variant, variable] pairs: "" for the base, else the variant. */
function widthPairs(classes: string, pattern: RegExp): [string, string][] {
  return [...classes.matchAll(pattern)].map((m) => [m[1] ?? "", m[2]] as [string, string]).sort();
}
const railWidthPairs = widthPairs(appRailRoot, /(?:^|[\s"])(?:(\[@media[^\]]+\]):)?w-\(--([a-z-]+)\)/g);
const barWidthPairs = widthPairs(TOPBAR_RAIL_WIDTH_CLASS, /(?:^|\s)(?:(\[@media[^\]]+\]):)?\[--topbar-rail-width:var\(--([a-z-]+)\)\]/g);

// The rail tokens in raft-ui's foundation.css: --rail-width and --rail-item
// take the short values with a mouse (`pointer: fine`), not in a short window.
const foundation = read("foundation.css");
const token = (name: string) => Number(new RegExp(`--${name}:\\s*(\\d+)px`).exec(foundation)![1]);
function tokens(mouse: boolean): Record<string, number> {
  const short = { width: token("rail-width-short"), item: token("rail-item-short") };
  const own = mouse ? short : { width: token("rail-width"), item: token("rail-item") };
  return { "rail-width": own.width, "rail-item": own.item, "rail-width-short": short.width, "rail-item-short": short.item };
}
/** The width a set of [variant, variable] pairs resolves to. */
function resolveWidth(pairs: [string, string][], shortWindow: boolean, vars: Record<string, number>): number {
  const pick = pairs.find(([variant]) => shortWindow && variant === SHORT_WINDOW) ?? pairs.find(([variant]) => variant === "")!;
  return vars[pick[1]];
}

const windows = [
  { label: "touch, tall window", mouse: false, shortWindow: false, drawn: 57, pad: 3, pull: 0 },
  { label: "touch, short window (a phone sideways)", mouse: false, shortWindow: true, drawn: 49, pad: 0, pull: -1 },
  { label: "mouse, tall window", mouse: true, shortWindow: false, drawn: 49, pad: 0, pull: -1 },
  { label: "mouse, short window", mouse: true, shortWindow: true, drawn: 49, pad: 0, pull: -1 },
];

describe("top bar workspace avatar is centred on the rail", () => {
  it("reads the rail's box from raft-ui's AppRail recipe", () => {
    expect(railWidthPairs).toEqual([["", "rail-width"], [SHORT_WINDOW, "rail-width-short"]]);
    expect(appRailRoot).toMatch(/\bborder-r\b(?!-)/);
    expect(appRailRoot).toContain("items-center");
    expect(appRailRoot).not.toMatch(/\bborder-l\b|\bp[xl]-/);
    expect([token("rail-width"), token("rail-item"), token("rail-width-short"), token("rail-item-short")]).toEqual([57, 40, 49, 36]);
  });

  it("follows the rail's width switches on the bar (--topbar-rail-width)", () => {
    expect(barWidthPairs).toEqual(railWidthPairs);
  });

  it.each(windows)("$label: avatar centre on the rail items' centre", ({ mouse, shortWindow, drawn, pad, pull }) => {
    const env = tokens(mouse);
    const railWidth = resolveWidth(railWidthPairs, shortWindow, env);
    expect(railWidth).toBe(drawn);
    // The rail's items centre in its width less its right seam.
    const railCentre = (railWidth - SEAM_PX) / 2;
    const vars = { ...env, "topbar-rail-width": resolveWidth(barWidthPairs, shortWindow, env) };
    // Padding cannot be negative: the part of the start below 0 is the pull.
    expect(px(WORKSPACE_LEAD_PAD, vars)).toBe(pad);
    expect(px(WORKSPACE_LEAD_PULL, vars)).toBe(pull);
    const avatarCentre = pad + pull + WORKSPACE_BUTTON_BORDER_PX + WORKSPACE_BUTTON_PAD_PX + WORKSPACE_AVATAR_PX / 2;
    expect(avatarCentre).toBeCloseTo(railCentre, 5);
  });

  it("matches the button's padding and the avatar's size in raft-ui", () => {
    expect(read("components/button/button.mjs")).toContain(`border-[${WORKSPACE_BUTTON_BORDER_PX}px]`);
    expect(read("components/button/button.mjs")).toContain(`h-(--frame-item-height) px-${WORKSPACE_BUTTON_PAD_PX / 4}`);
    expect(read("components/avatar/avatar.mjs")).toContain(`sm: { root: ["size-[${WORKSPACE_AVATAR_PX}px]"] }`);
  });

  // Server-rendered (no DOM in this lane): the bar's first child is the
  // leading region, and its first child the slot holding the workspace button.
  function leadOf(titleBar: boolean): { bar: string; region: string; slot: string } {
    const html = renderToStaticMarkup(
      createElement(MemoryRouter, null,
        createElement(IntlProvider, { locale: "en", messages: mergedMessages("en") },
          createElement(AppTopBar, { titleBar }))),
    );
    const at = html.lastIndexOf("<div", html.indexOf('data-testid="app-top-bar"'));
    const [bar, region, slot] = [...html.slice(at).matchAll(/<div\b[^>]*>/g)].slice(0, 3).map((m) => m[0]);
    expect(bar).toContain('data-testid="app-top-bar"');
    expect(html.slice(at)).toMatch(/data-testid="desktop-workspace-trigger"/);
    return { bar, region, slot };
  }
  const styleOf = (tag: string) => /style="([^"]*)"/.exec(tag)?.[1].replace(/&#x27;/g, "'").replace(/&quot;/g, '"') ?? "";

  it("AppTopBar on the web pads its leading region and pulls the button slot by these values", () => {
    const { bar, region, slot } = leadOf(false);
    expect(bar).toContain(TOPBAR_RAIL_WIDTH_CLASS);
    expect(styleOf(region)).toContain(`padding-left:${WORKSPACE_LEAD_PAD}`);
    expect(styleOf(slot)).toContain(`margin-left:${WORKSPACE_LEAD_PULL}`);
  });

  it("AppTopBar in the desktop title bar uses neither", () => {
    const { region, slot } = leadOf(true);
    expect(styleOf(region)).not.toContain("padding-left");
    expect(styleOf(slot)).not.toContain("margin-left");
  });
});
