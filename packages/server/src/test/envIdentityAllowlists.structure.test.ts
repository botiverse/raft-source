// artin, #raft-feature-flag:#83 (f491e4e1) and #raft-feature-flag:#87: the server, the raft CLI and the
// agent API are shared by every agent on every server. #18520 added a Botiverse-only approvals check to
// them, opened to a few agents by an environment list of agent ids, and had to be reverted (#18600).
// An environment variable that lists ids or email addresses is how such a platform-operator function
// gets into the shared product, so each one the server reads (`env.X` / `env["X"]`, name ending
// in `_IDS`, `_EMAILS` or `_ALLOWLIST`) is named here with what it gates. A new one fails
// this test: a platform-operator or Botiverse-internal function belongs in an internal admin App
// (App Admin, Feature Flag Admin) that agents call with `raft integration invoke`; a staged rollout
// belongs in a feature flag. Add a name here only with that review
// (docs/development/review-principles.md, Repository-specific review prompts).
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { test } from "vitest";

const SERVER_SRC = path.resolve(__dirname, "..");

const KNOWN: Record<string, string> = {
  // Rollout scope of a product behavior every server gets once it is on for all.
  SLOCK_SEND_EARLY_RESPONSE_SERVER_IDS: "rollout scope: early send response",
  SLOCK_ATTESTED_SEND_SERVER_IDS: "rollout scope: attested send",
  SLOCK_ATTESTED_SEND_AGENT_IDS: "rollout scope: attested send",
  RAFT_MESSAGE_SHADOW_OWNER_IDS: "rollout scope: message sync shadow comparison",
  PRO_PERSON_PRICING_SERVER_IDS: "rollout scope: per-person Pro pricing before its start time",
  ONBOARDING_EMAIL_ALLOWLIST: "rollout scope: onboarding emails",
  MOBILE_APP_EMAIL_ALLOWLIST: "rollout scope: mobile app emails",
  // Diagnostics: which Slack channels the bridge logs observations for.
  SLACK_BRIDGE_OBSERVE_CHANNEL_IDS: "diagnostics: Slack bridge observation",
  // Which server publishes the official Apps that are installed on new servers.
  RAFT_OFFICIAL_PUBLISHER_SERVER_IDS: "deployment identity: official App publisher",
};

const IDENTITY_ALLOWLIST_ENV = /\benv(?:\.|\[\s*["'])([A-Z][A-Z0-9_]*(?:_IDS|_EMAILS|_ALLOWLIST))\b/g;

async function sourceFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "dist") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...await sourceFiles(full));
    else if (/\.ts$/.test(entry.name) && !/\.test\.ts$/.test(entry.name)) out.push(full);
  }
  return out;
}

test("every environment list of ids or email addresses the server reads is a reviewed one", async () => {
  const found = new Set<string>();
  for (const file of await sourceFiles(SERVER_SRC)) {
    for (const match of (await readFile(file, "utf8")).matchAll(IDENTITY_ALLOWLIST_ENV)) found.add(match[1]);
  }
  assert.deepEqual([...found].sort(), Object.keys(KNOWN).sort());
});
