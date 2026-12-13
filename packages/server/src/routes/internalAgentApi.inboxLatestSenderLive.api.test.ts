// The latest sender an inbox row names, as an agent lists it (`raft inbox
// check`): the Server marks a name that is not a live account's own handle,
// in both row shapes it sends (the item row's `latestSender.no_current_handle`,
// the conversation row's `latestSenderNoCurrentHandle` with `latestSenderType`),
// and the writers print the fixed word for it, never `@name`. One conversation
// per kind of sender, as routes/internal.senderLive.api.test.ts has them: a
// live person, a live agent, a deleted agent whose handle another agent holds
// now, a deleted person (the tombstone), a retired person who keeps the name,
// an agent whose server was closed and purged since, and an agent and a
// person with no row at all (no name: nothing is named). The conversation
// list reads the RisingWave agent inbox view, stubbed through its test seam
// as internalAgentApi.inboxItems.api.test.ts does.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, vi } from "vitest";
import {
  agentApiInboxListResponseSchema,
  formatAgentInboxItemRow,
  INBOX_ITEMS_CAPABILITY,
  MANUAL_CONTEXT_CAPABILITY,
  RAFT_CLIENT_CAPABILITIES_HEADER,
  type AgentApiInboxItemRow,
} from "@botiverse/raft-shared";

import { createApiTest } from "../test/integration/apiTest";
import { getDb } from "../db/index";
import { agents, serverMembers, servers, users } from "../db/schema";
import { mintAgentCredential } from "../services/agentCredentialService";
import { createAgent, deleteAgent } from "../services/agentService";
import { __testRisingWaveInbox, addAgent, addHuman, createChannel, type AgentInboxChainRow } from "../services/channelService";
import { AGENT_INBOX_ITEMS_FEATURE_FLAG_KEY, createFeatureFlag } from "../services/featureFlagService";
import { INBOX_ITEMS_LAUNCH_AT_ENV } from "../services/agentInboxItems";
import { __resetInboxItemsLaunchWarningsForTests } from "../services/inboxItemsLaunch";
import { createMessage } from "../services/messageService";
import { createServer, seedUser } from "./channels.api.fixtures";

const test = createApiTest();

beforeEach(() => {
  __resetInboxItemsLaunchWarningsForTests();
  vi.stubEnv(INBOX_ITEMS_LAUNCH_AT_ENV, "2026-01-01T00:00:00.000Z");
});

afterEach(() => {
  __testRisingWaveInbox.reset();
  vi.unstubAllEnvs();
});

const CASES = ["livePerson", "liveAgent", "deletedAgent", "deletedPerson", "retiredPerson", "purgedServerAgent", "missingAgent", "missingPerson"] as const;
type Case = typeof CASES[number];
/** What each row says of its latest sender: the fixed word for a name that is not a live account's, `handle` for a live one, `none` when there is no name. */
const EXPECTED: Record<Case, "handle" | "former agent" | "former member" | "none"> = {
  livePerson: "handle",
  liveAgent: "handle",
  deletedAgent: "former agent",
  deletedPerson: "former member",
  retiredPerson: "former member",
  purgedServerAgent: "former agent",
  missingAgent: "none",
  missingPerson: "none",
};

/** The agent inbox view over `rows`: the totals and the page query. */
function stubChain(rows: Array<{ targetId: string; serverId: string; channelName: string; seq: number }>): void {
  const chain: AgentInboxChainRow[] = rows.map((row) => ({
    targetId: row.targetId, storageChannelId: row.targetId, kind: "channel", serverId: row.serverId, channelName: row.channelName, channelType: "channel",
    parentMessageId: null, parentChannelId: null, parentChannelName: null, parentChannelType: null,
    lastReadSeq: 0, unreadCount: 1, firstUnreadSeq: row.seq, latestSeq: row.seq, mentionUnread: 0, maxMentionSeq: null,
    subscribed: true, joinedAt: new Date("2026-09-01T00:00:00.000Z"), offeredUnread: 1, activitySeq: row.seq,
  }));
  __testRisingWaveInbox.set({
    getPool: () => ({} as never),
    query: (async (_pool: unknown, text: string, values: unknown[] = []) => {
      if (/before_count/.test(text)) return { result: { rows: [{ before_count: "0" }] } };
      if (/count\(\*\)/.test(text)) return { result: { rows: [{ conversations: String(chain.length), dms: "0", mentions: "0" }] } };
      // The DM-only read (a DM no target can open is taken off the totals): none of these rows is a DM.
      const kindParam = text.match(/kind = \$(\d+)/);
      if (kindParam && values[Number(kindParam[1]) - 1] !== "channel") return { result: { rows: [] } };
      return {
        result: {
          rows: [...chain].sort((a, b) => b.activitySeq - a.activitySeq).map((row) => ({
            target_id: row.targetId, storage_channel_id: row.storageChannelId, kind: row.kind, server_id: row.serverId,
            channel_name: row.channelName, channel_type: row.channelType, parent_message_id: null,
            parent_channel_id: null, parent_channel_name: null, parent_channel_type: null,
            last_read_seq: "0", unread_count: "1", first_unread_seq: String(row.firstUnreadSeq), latest_seq: String(row.latestSeq),
            mention_unread: "0", max_mention_seq: null, subscribed: true, offered_unread: "1", activity_seq: String(row.activitySeq), joined_at: row.joinedAt,
          })),
        },
      };
    }) as never,
  });
}

/** A reader agent and one channel per case, each ending with that sender's message; the senders stop being live after they sent. */
async function seedConversations(options: { items: boolean }) {
  const db = getDb();
  const suffix = randomUUID().slice(0, 8);
  const owner = await seedUser(`latest-owner-${suffix}@slock.test`, `latest-owner-${suffix}`);
  const server = await createServer("Latest Sender", `latest-sender-${suffix}`, owner.id);
  const reader = await createAgent(server.id, `reader-${suffix}`, { runtime: "codex" });
  const { apiKey } = await mintAgentCredential({ agentId: reader.id, scopes: ["read", "send"], name: `ls-${suffix}`, issuedVia: "computer", createdByUserId: null });
  if (options.items) await createFeatureFlag({ key: AGENT_INBOX_ITEMS_FEATURE_FLAG_KEY, randomizationUnit: "server", defaultEnabled: true });

  const person = async (tag: string) => {
    const made = await seedUser(`${tag}-${suffix}@slock.test`, `${tag}-${suffix}`);
    await db.insert(serverMembers).values({ serverId: server.id, userId: made.id, role: "member" });
    return made;
  };
  const liveAgent = await createAgent(server.id, `live-agent-${suffix}`, { runtime: "codex" });
  const deletedAgent = await createAgent(server.id, `gone-agent-${suffix}`, { runtime: "codex" });
  const deletedPerson = await person("deleted");
  const retiredPerson = await person("retired");
  const purgedServer = await createServer("Purged Since", `purged-since-${suffix}`, owner.id);
  const purgedServerAgent = await createAgent(purgedServer.id, `purged-agent-${suffix}`, { runtime: "codex" });
  const senders: Record<Case, { type: "user" | "agent"; id: string }> = {
    livePerson: { type: "user", id: owner.id },
    liveAgent: { type: "agent", id: liveAgent.id },
    deletedAgent: { type: "agent", id: deletedAgent.id },
    deletedPerson: { type: "user", id: deletedPerson.id },
    retiredPerson: { type: "user", id: retiredPerson.id },
    purgedServerAgent: { type: "agent", id: purgedServerAgent.id },
    missingAgent: { type: "agent", id: randomUUID() },
    missingPerson: { type: "user", id: randomUUID() },
  };
  const targets = {} as Record<Case, string>;
  const chain: Parameters<typeof stubChain>[0] = [];
  for (const each of CASES) {
    const channel = await createChannel(server.id, `${each.toLowerCase()}-${suffix}`);
    await addHuman(channel.id, owner.id);
    await addAgent(channel.id, reader.id);
    const message = await createMessage(channel.id, senders[each].type, senders[each].id, `latest from ${each}`);
    targets[each] = `#${channel.name}`;
    chain.push({ targetId: channel.id, serverId: server.id, channelName: channel.name, seq: message.seq });
  }

  // The accounts stop being live.
  await deleteAgent(deletedAgent.id);
  const reused = await createAgent(server.id, deletedAgent.name, { runtime: "codex" });
  assert.equal(reused.name, deletedAgent.name, "fixture: the deleted agent's handle is another agent's now");
  const tombstone = `deleted_${deletedPerson.id.replaceAll("-", "")}`;
  await db.update(users).set({ name: tombstone, retiredAt: new Date(), retiredReason: "account_deleted" }).where(eq(users.id, deletedPerson.id));
  await db.update(users).set({ retiredAt: new Date(), retiredReason: "staging_self_account" }).where(eq(users.id, retiredPerson.id));
  const purgedPlaceholder = `deleted-agent-${purgedServerAgent.id.replaceAll("-", "")}`;
  await db.update(servers).set({ deletedAt: new Date(), purgeState: "done", purgedAt: new Date() }).where(eq(servers.id, purgedServer.id));
  await db.update(agents).set({ name: purgedPlaceholder, displayName: null, description: null }).where(eq(agents.id, purgedServerAgent.id));

  stubChain(chain);
  const names: Record<Case, string | null> = {
    livePerson: owner.name,
    liveAgent: liveAgent.name,
    deletedAgent: deletedAgent.name,
    deletedPerson: tombstone,
    retiredPerson: retiredPerson.name,
    purgedServerAgent: purgedPlaceholder,
    missingAgent: null,
    missingPerson: null,
  };
  return { apiKey, targets, names, purgedServer };
}

async function check(baseUrl: string, apiKey: string) {
  const res = await fetch(`${baseUrl}/internal/agent-api/inbox/conversations?items=true`, {
    headers: { Authorization: `Bearer ${apiKey}`, "X-Raft-Client": "cli", [RAFT_CLIENT_CAPABILITIES_HEADER]: `${MANUAL_CONTEXT_CAPABILITY},${INBOX_ITEMS_CAPABILITY}` },
  });
  assert.equal(res.status, 200, await res.clone().text());
  // As a client reads it: through the contract's schema, which must keep the marks.
  return agentApiInboxListResponseSchema.parse(await res.json());
}

test("inbox check rows (inbox items): a latest sender that is not a live account carries no_current_handle, the name unchanged, and reads as the fixed word in both writings", async ({ app }) => {
  const f = await seedConversations({ items: true });
  const listed = await check(app.baseUrl, f.apiKey);
  assert.ok(Array.isArray(listed.rows), "the Server lists item rows");
  const rowOf = (each: Case) => listed.rows!.find((row) => row.target === f.targets[each]) as AgentApiInboxItemRow | undefined;
  for (const each of CASES) {
    const row = rowOf(each);
    assert.ok(row, each);
    const expected = EXPECTED[each];
    if (expected === "none") {
      assert.equal(row.latestSender, null, each);
      continue;
    }
    const type = each.endsWith("Agent") ? "agent" : "user";
    // The name is what this row always sent (an older CLI prints what it printed); the mark, sent only as `true`, says what it is.
    assert.deepEqual(row.latestSender, expected === "handle" ? { name: f.names[each], type } : { name: f.names[each], type, no_current_handle: true }, each);
    const plain = formatAgentInboxItemRow(row, { inboxRead: true, frames: false }).join("\n");
    const framed = formatAgentInboxItemRow(row, { inboxRead: true, frames: true }).join("\n");
    if (expected === "handle") {
      assert.ok(plain.includes(` · latest @${f.names[each]}${type === "agent" ? " (agent)" : ""}`), `${each}: ${plain}`);
      assert.ok(framed.includes(`@${f.names[each]}`), `${each}: ${framed}`);
    } else {
      assert.ok(plain.includes(` · latest ${expected}`), `${each}: ${plain}`);
      for (const text of [plain, framed]) assert.equal(text.includes(f.names[each]!), false, `${each}: the name is not printed: ${text}`);
    }
  }

  // By the server's state, not the name: the purged server reopened, its agent is a live account again.
  await getDb().update(servers).set({ deletedAt: null }).where(eq(servers.id, f.purgedServer.id));
  const reopened = (await check(app.baseUrl, f.apiKey)).rows!.find((row) => row.target === f.targets.purgedServerAgent);
  assert.deepEqual(reopened?.latestSender, { name: f.names.purgedServerAgent, type: "agent" });
});

test("inbox check conversations (no inbox items): latestSenderType for every named latest sender, latestSenderNoCurrentHandle only for one that is not a live account", async ({ app }) => {
  const f = await seedConversations({ items: false });
  const listed = await check(app.baseUrl, f.apiKey);
  assert.equal("rows" in listed, false, "the conversation list alone");
  for (const each of CASES) {
    const item = listed.items.find((candidate) => candidate.target === f.targets[each]) as Record<string, unknown> | undefined;
    assert.ok(item, each);
    assert.equal(item.latestSenderName, f.names[each], each);
    const expected = EXPECTED[each];
    // The kind goes with the name (a row that names no sender has neither); the mark only with a name that is not a live account's.
    const mark = expected === "former agent" ? { latestSenderType: "agent", latestSenderNoCurrentHandle: true }
      : expected === "former member" ? { latestSenderType: "human", latestSenderNoCurrentHandle: true }
        : expected === "handle" ? { latestSenderType: each === "liveAgent" ? "agent" : "human" } : {};
    assert.deepEqual({ ...("latestSenderType" in item ? { latestSenderType: item.latestSenderType } : {}), ...("latestSenderNoCurrentHandle" in item ? { latestSenderNoCurrentHandle: item.latestSenderNoCurrentHandle } : {}) }, mark, each);
  }
});
