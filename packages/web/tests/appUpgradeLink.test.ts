import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { appUpgradeReturn, parseAppReturnOrigins } from "../src/utils/appUpgradeLink";

/**
 * The upgrade link of Raft's own apps (task #30): `return` goes back only to
 * an address of the app the link names, on one of this deployment's origins
 * for it (VITE_APP_UPGRADE_RETURN_ORIGINS, set per environment: production
 * names Deck and its development copy, both on production Raft; staging
 * names none, so it never goes back).
 */

const PRODUCTION_VALUE = "deck=https://deck.raft.build,https://deck-aws-dev.raft.build";
const PRODUCTION = parseAppReturnOrigins(PRODUCTION_VALUE);

test("the deployment's origins are exact https origins of listed apps, anything else left out", () => {
  assert.deepEqual([...PRODUCTION], [["deck", ["https://deck.raft.build", "https://deck-aws-dev.raft.build"]]], "an app, then its origins");
  assert.deepEqual(
    [...parseAppReturnOrigins("deck=https://deck.raft.build, deck=https://deck.raft.build deck=https://localhost:5174")],
    [["deck", ["https://deck.raft.build", "https://localhost:5174"]]],
    "comma or space separated, the app named again, a repeat once",
  );
  assert.deepEqual(
    [...parseAppReturnOrigins("https://deck.raft.build deck=https://deck.raft.build other=https://other.raft.build,https://deck-aws-dev.raft.build")],
    [["deck", ["https://deck.raft.build"]]],
    "an origin before any app, and the origins after an unlisted app, belong to no app",
  );
  for (const raw of [
    undefined,
    "",
    "https://deck.raft.build",
    "=https://deck.raft.build",
    "other=https://other.raft.build",
    "deck=http://deck.raft.build",
    "deck=https://deck.raft.build/",
    "deck=https://deck.raft.build/app",
    "deck=https://*.raft.build",
    "deck=https://Deck.raft.build",
    "deck=https://user@deck.raft.build",
    "Deck=https://deck.raft.build",
  ]) {
    assert.equal(parseAppReturnOrigins(raw).size, 0, String(raw));
  }
});

test("a return address goes back only to the named app's origin, over https and without credentials", () => {
  assert.equal(appUpgradeReturn("deck", "https://deck.raft.build/servers/s1?tab=deck#top", PRODUCTION), "https://deck.raft.build/servers/s1?tab=deck#top");
  assert.equal(appUpgradeReturn("deck", "https://deck.raft.build", PRODUCTION), "https://deck.raft.build/");
  assert.equal(appUpgradeReturn("deck", "https://deck-aws-dev.raft.build/x", PRODUCTION), "https://deck-aws-dev.raft.build/x", "Deck's development copy signs in with production");
  for (const raw of [
    null,
    "",
    "/servers/s1",
    "deck.raft.build/x",
    "http://deck.raft.build/x",
    "https://deck.raft.build:8443/x",
    "https://deck.raft.build.evil.example/x",
    "https://evil.example/?next=https://deck.raft.build",
    "https://evil.example\\@deck.raft.build",
    "https://user:pass@deck.raft.build/x",
    "https://user@deck.raft.build/x",
    "https://deck-aws-dev.raft.build.evil.example/x",
    "javascript:alert(1)//https://deck.raft.build",
    "data:text/html,https://deck.raft.build",
  ]) {
    assert.equal(appUpgradeReturn("deck", raw, PRODUCTION), undefined, String(raw));
  }
  assert.equal(appUpgradeReturn(undefined, "https://deck.raft.build/x", PRODUCTION), undefined, "no app named: no way back");
  assert.equal(appUpgradeReturn("deck", "https://deck.raft.build/x", parseAppReturnOrigins(undefined)), undefined, "staging (no origins) never goes back");
  assert.equal(
    appUpgradeReturn("deck", "https://deck.raft.build/x", parseAppReturnOrigins("deck=https://deck-aws-dev.raft.build")),
    undefined,
    "only the origins the deployment names",
  );
});

test("the check works where the browser has no URL.canParse (the build still targets Safari 16.4, Chrome 111)", () => {
  const canParse = URL.canParse;
  // @ts-expect-error: removed, as on those browsers.
  delete URL.canParse;
  try {
    assert.deepEqual([...parseAppReturnOrigins(PRODUCTION_VALUE)], [...PRODUCTION]);
    assert.equal(appUpgradeReturn("deck", "https://deck.raft.build/x", PRODUCTION), "https://deck.raft.build/x");
    assert.equal(appUpgradeReturn("deck", "not a url", PRODUCTION), undefined);
    assert.equal(appUpgradeReturn("deck", "https://deck.raft.build/x"), undefined, "this build names no origins");
  } finally {
    URL.canParse = canParse;
  }
});

/** The variable as a web build workflow sets it, or null where it sets none. */
function workflowOrigins(file: string): string | null {
  const text = readFileSync(new URL(`../../../.github/workflows/${file}`, import.meta.url), "utf8");
  const values = [...text.matchAll(/^\s*VITE_APP_UPGRADE_RETURN_ORIGINS:\s*"([^"]*)"\s*$/gm)].map((match) => match[1]);
  assert.ok(values.length <= 1, `${file}: set once`);
  return values[0] ?? null;
}

// Agents can't change .github/workflows (Stamp's workflow-path guard): a
// person sets the production value (docs/billing/upgrade-link.md). Until
// then production never goes back either; once set, this keeps the two
// production builds alike, every entry valid, and staging without one.
test("the production web builds name the same origins, every entry valid, and staging names none", () => {
  const [deploy, release] = ["deploy-web-prod.yml", "release-build-artifacts.yml"].map(workflowOrigins);
  assert.equal(deploy, release, "the deployed build and the release artifact go back to the same apps");
  if (deploy !== null) {
    const entries = deploy.split(/[\s,]+/).filter(Boolean).length;
    const parsed = [...parseAppReturnOrigins(deploy).values()].reduce((count, origins) => count + origins.length, 0);
    assert.equal(parsed, entries, `every entry is a listed app's exact https origin: ${deploy}`);
  }
  assert.equal(workflowOrigins("deploy-web-staging-s3.yml"), null, "staging never goes back");
});
