import assert from "node:assert/strict";
import sharp from "sharp";
import type { RuntimeConfig } from "@botiverse/raft-shared";
import { getDb } from "../db/index";
import { users } from "../db/schema";
import { createAgent, updateAgent } from "../services/agentService";
import { createServer } from "../services/serverService";
import { __setCdnStorageForTests, __setStorageForTests, resetStorageForTests, type StorageBackend } from "../services/storageService";
import { createApiTest } from "../test/integration/apiTest";
import { fixturePasswordHash, tokenForHuman } from "../test/integration/credentials";
import { agentRouter } from "./agents";

/**
 * Audit S-4 (v1.33.1 source review, #wg-rbac:#118): an agent's provider API
 * key and the env var it is mirrored into are write-only. No agent route may
 * answer with them: not the reads, and not a write that returns the agent
 * row it just stored (the avatar upload did, without withAgentProjection).
 */
const test = createApiTest();

const SECRET = "sk-s4-provider-key-never-read-back";

async function seedOwnerAgentWithSecret(slug: string) {
  const [owner] = await getDb().insert(users).values({
    email: `${slug}@slock.test`, name: slug, displayName: slug,
    passwordHash: await fixturePasswordHash("password123"), emailVerified: true, profileSetupCompletedAt: new Date(),
  }).returning();
  const server = await createServer(`S4 ${slug}`, slug, owner.id);
  const agent = await createAgent(server.id, `${slug}-agent`, { runtime: "pi" });
  const envVars = { KEEP: "1", DEEPSEEK_API_KEY: SECRET };
  const runtimeConfig = {
    version: 1, runtime: "pi", provider: { kind: "pi-builtin", providerId: "deepseek", apiKey: SECRET },
    model: { kind: "preset", id: "deepseek/deepseek-v4-pro" }, mode: { kind: "default" }, reasoningEffort: "low", envVars,
  } as unknown as RuntimeConfig;
  await updateAgent(agent.id, { runtimeConfig, envVars });
  const headers = { Authorization: `Bearer ${await tokenForHuman(owner.email)}`, "X-Server-Id": server.id };
  return { server, agent, headers };
}

test("S-4: the agent avatar upload answers with the projected agent, never its provider key", async ({ app }) => {
  const { agent, headers } = await seedOwnerAgentWithSecret("s4-avatar");
  const storage: StorageBackend = { async put() {}, async get() { throw new Error("not read"); }, async delete() {} };
  try {
    __setStorageForTests(storage);
    __setCdnStorageForTests(storage);
    const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: { r: 30, g: 30, b: 220 } } }).png().toBuffer();
    const form = new FormData();
    form.set("avatar", new Blob([new Uint8Array(png)], { type: "image/png" }), "blue.png");
    const res = await fetch(`${app.baseUrl}/api/agents/${agent.id}/avatar`, { method: "POST", headers, body: form });
    const text = await res.text();
    assert.equal(res.status, 200, text);
    assert.equal(text.includes(SECRET), false, "the upload's answer carries no provider key");
    const body = JSON.parse(text) as { avatarUrl: string | null; runtimeConfig: { provider: { apiKey: string } }; envVars: Record<string, string> | null };
    assert.ok(body.avatarUrl?.endsWith(".webp"));
    assert.equal(body.runtimeConfig.provider.apiKey, "");
    assert.equal(Boolean(body.envVars && "DEEPSEEK_API_KEY" in body.envVars), false);
  } finally {
    resetStorageForTests();
  }
});

/** Every GET /api/agents/:id… route, from the router itself: a new one is covered without being listed here. */
function agentReadPaths(): string[] {
  const stack = (agentRouter as unknown as { stack: Array<{ route?: { path: unknown; methods: Record<string, boolean> } }> }).stack;
  return stack
    .map((layer) => layer.route)
    .filter((route): route is { path: string; methods: Record<string, boolean> } => !!route && typeof route.path === "string" && route.methods.get === true)
    .map((route) => route.path)
    .filter((path) => /^\/:id(\/[A-Za-z0-9_-]+)*$/.test(path));
}

test("S-4: no agent read route answers with an agent's provider key or its mirrored env var", async ({ app }) => {
  const { agent, headers } = await seedOwnerAgentWithSecret("s4-reads");
  const paths = agentReadPaths();
  assert.ok(paths.includes("/:id"), `the sweep found the agent reads: ${paths.join(", ")}`);
  const leaks: string[] = [];
  for (const path of paths) {
    const url = `${app.baseUrl}/api/agents${path.replace(":id", agent.id)}`;
    let text: string;
    try {
      const res = await fetch(url, { headers, signal: AbortSignal.timeout(5_000) });
      text = await res.text();
    } catch {
      continue; // A stream that stays open: nothing it sent before the cut is checked, nor needed.
    }
    if (text.includes(SECRET)) leaks.push(path);
  }
  assert.deepEqual(leaks, [], "agent routes that read back a write-only secret");
  // The list itself (GET /api/agents) carries every agent.
  const list = await (await fetch(`${app.baseUrl}/api/agents`, { headers })).text();
  assert.equal(list.includes(SECRET), false, "the agent list carries no provider key");
});

/**
 * The writes can't be swept like the reads (each has its own body and side
 * effects), so the source is held instead: in routes/agents.ts an agent row
 * (the names the handlers give it) is never answered as is; it goes through
 * withAgentProjection first.
 */
test("S-4: routes/agents.ts never answers an agent row without withAgentProjection", async () => {
  const { readFile } = await import("node:fs/promises");
  const source = await readFile(new URL("./agents.ts", import.meta.url), "utf8");
  const raw = [...source.matchAll(/res\.json\(\s*(agent|updated|existing|refreshed|created|adopted)\s*\)/g)]
    .map((match) => `${match[0]} at line ${source.slice(0, match.index).split("\n").length}`);
  assert.deepEqual(raw, [], "answer withAgentProjection(row), as the other agent routes do");
});
