// Real-PostgreSQL proof for #wg-ax:#47: persistForwardBundle (senderType="agent")
// locks `agents FOR SHARE` before `messages` / `channels` / `channel_agents`, matching
// deleteAgent's global order (agents -> messages -> channels -> channel_agents).
//
// Without locking `agents` first, forwarding to/from an agent's DM while deleteAgent
// soft-deletes that agent and its DMs deadlocks (40P01): forward holds the DM channel
// row and waits on `agents`, while deleteAgent holds `agents` and waits on the DM row.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "vitest";
import { eq } from "drizzle-orm";
import pg from "pg";
import { asServerId } from "@botiverse/raft-shared";
import { getDb } from "../db/index";
import { messages } from "../db/schema";
import { openTestApp } from "../test/integration/app";
import { createSeed } from "../test/integration/seed";
import { createJointRealPgPool, skipJointRealPg, withJointRealPgDatabase } from "../test/jointRealPgDatabase";
import { installRisingWaveReadReferences } from "../test/risingWaveReadReference";
import { createAgent, deleteAgent } from "./agentService";
import { ForwardPersistenceError, persistForwardBundle, type InternalForwardBundleMetadata } from "./attachmentForwardService";
import { addAgent, addHuman, createChannel, findOrCreateDM } from "./channelService";
import { buildForwardedBundleMetadata } from "./messageForwardService";
import { createMessage } from "./messageService";
import { createServer } from "./serverService";

const LOCK_WAIT_TIMEOUT_MS = 10_000;

function isDeadlock(error: unknown): boolean {
  const err = error as { code?: string; cause?: { code?: string } } | null;
  return err?.code === "40P01" || err?.cause?.code === "40P01";
}

async function backendPid(client: pg.PoolClient): Promise<number> {
  const { rows } = await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
  return rows[0]!.pid;
}

async function deadlockCount(pool: pg.Pool): Promise<number> {
  const client = await pool.connect();
  try {
    await client.query("SELECT pg_stat_clear_snapshot()");
    const { rows } = await client.query<{ n: string }>(
      "SELECT deadlocks::text AS n FROM pg_stat_database WHERE datname = current_database()",
    );
    return Number(rows[0]?.n ?? 0);
  } finally {
    client.release();
  }
}

async function waitForLockWaiter(pool: pg.Pool, queryLike: string, blockedBy: number): Promise<number> {
  const deadline = Date.now() + LOCK_WAIT_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const { rows } = await pool.query<{ pid: number }>(
      `SELECT pid FROM pg_stat_activity
       WHERE wait_event_type = 'Lock' AND query ILIKE $1 AND $2::int = ANY(pg_blocking_pids(pid))
       LIMIT 1`,
      [queryLike, blockedBy],
    );
    if (rows[0]) return rows[0].pid;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.fail(`no backend waited on lock matching ${queryLike} behind pid ${blockedBy}`);
}

async function seedDmForwardCase(slug: string) {
  const db = getDb();
  const seed = createSeed(db);
  const owner = await seed.human({ displayName: `${slug}_owner` });
  const server = await createServer(`Agent Fwd Lock ${slug}`, `agent-fwd-lock-${slug}-${randomUUID().slice(0, 6)}`, owner.id);
  const agent = await createAgent(server.id, `LockBot_${slug}_${randomUUID().slice(0, 6)}`, {
    runtime: "claude",
    model: "sonnet",
  });
  const sourceChannel = await createChannel(server.id, `lock-src-${slug}-${randomUUID().slice(0, 6)}`, undefined, "channel");
  await addHuman(sourceChannel.id, owner.id);
  await addAgent(sourceChannel.id, agent.id);
  const dm = await findOrCreateDM(server.id, owner.id, agent.id);
  assert.ok(dm, "human-agent DM must exist");
  const srcMsg = await createMessage(sourceChannel.id, "user", owner.id, `Lock order source ${slug}`);
  const serverId = asServerId(server.id);
  const bundleMetadata = await buildForwardedBundleMetadata({
    serverId,
    forwarderAgentId: agent.id,
    sourceMessageIds: [srcMsg.id],
  });
  return { serverId, agent, dm, srcMsg, bundleMetadata };
}

test.skipIf(skipJointRealPg)("real PG: agent forward to DM and deleteAgent share global agents->channels lock order (no 40P01 in either interleaving)", async () => {
  await withJointRealPgDatabase("agent_forward_delete_lock_order", async (databaseUrl) => {
    installRisingWaveReadReferences();
    const app = await openTestApp(databaseUrl, 0);
    const observer = createJointRealPgPool({ connectionString: databaseUrl, max: 4 }, "agent-forward-delete-observer");
    try {
      const deadlocksBefore = await deadlockCount(observer);

      // Interleaving 1: deleteAgent holds `agents` and waits on the DM channel row;
      // persistForwardBundle arrives concurrently, queues on `agents` (not `channels`),
      // and fails cleanly with ForwardPersistenceError("authority_changed") with zero writes.
      {
        const fx = await seedDmForwardCase("del_first");
        const holdClient = await observer.connect();
        await holdClient.query("BEGIN");
        const holdPid = await backendPid(holdClient);
        await holdClient.query("SELECT 1 FROM channels WHERE id = $1 FOR UPDATE", [fx.dm.id]);

        let delPromise: Promise<unknown> | undefined;
        let fwdPromise: Promise<unknown> | undefined;
        try {
          delPromise = deleteAgent(fx.agent.id);
          // deleteAgent locks `agents` first, then blocks on the held DM channel row.
          const delPid = await waitForLockWaiter(observer, "%update \"channels\"%", holdPid);

          fwdPromise = persistForwardBundle({
            destinationStorageChannelId: fx.dm.id,
            destinationRequestChannelId: fx.dm.id,
            senderType: "agent",
            senderId: fx.agent.id,
            content: "Forwarded during delete",
            randomId: `lock-del-first-${randomUUID()}`,
            sourceMessageIds: [fx.srcMsg.id],
            requestServerId: fx.serverId,
            metadata: { ...fx.bundleMetadata, destinationTargetId: fx.dm.id } as InternalForwardBundleMetadata,
          });
          // Mark rejection handled before releasing the hold connection.
          fwdPromise.catch(() => undefined);

          // Forward must queue on `agents` behind deleteAgent, NOT deadlock on `channels`.
          await waitForLockWaiter(observer, "%from \"agents\"%for share%", delPid);
          await holdClient.query("COMMIT");
        } finally {
          await holdClient.query("ROLLBACK").catch(() => undefined);
          holdClient.release();
        }

        const [delOutcome, fwdOutcome] = await Promise.allSettled([delPromise!, fwdPromise!]);
        assert.equal(delOutcome.status, "fulfilled", `deleteAgent should succeed: ${delOutcome.status === "rejected" ? String(delOutcome.reason) : ""}`);
        assert.equal(fwdOutcome.status, "rejected", "forward must be rejected after deleteAgent commits");
        assert.equal(isDeadlock(fwdOutcome.reason), false, `forward must not deadlock: ${String(fwdOutcome.reason)}`);
        assert.ok(
          fwdOutcome.reason instanceof ForwardPersistenceError && fwdOutcome.reason.code === "authority_changed",
          `expected authority_changed, got ${String(fwdOutcome.reason)}`,
        );
        const dmMessages = await getDb().select().from(messages).where(eq(messages.channelId, fx.dm.id));
        assert.equal(dmMessages.length, 0, "no message written after authority_changed");
      }

      // Interleaving 2: persistForwardBundle holds `agents FOR SHARE` and waits on the DM channel row;
      // deleteAgent arrives concurrently, queues on `agents` behind forward (before touching `channels`),
      // and both settle without 40P01 deadlock.
      {
        const fx = await seedDmForwardCase("fwd_first");
        const holdClient = await observer.connect();
        await holdClient.query("BEGIN");
        const holdPid = await backendPid(holdClient);
        await holdClient.query("SELECT 1 FROM channels WHERE id = $1 FOR UPDATE", [fx.dm.id]);

        let fwdPromise: Promise<unknown> | undefined;
        let delPromise: Promise<unknown> | undefined;
        try {
          fwdPromise = persistForwardBundle({
            destinationStorageChannelId: fx.dm.id,
            destinationRequestChannelId: fx.dm.id,
            senderType: "agent",
            senderId: fx.agent.id,
            content: "Forwarded before delete",
            randomId: `lock-fwd-first-${randomUUID()}`,
            sourceMessageIds: [fx.srcMsg.id],
            requestServerId: fx.serverId,
            metadata: { ...fx.bundleMetadata, destinationTargetId: fx.dm.id } as InternalForwardBundleMetadata,
          });
          // Forward acquired `agents FOR SHARE` first and now waits on the held DM channel row.
          const fwdPid = await waitForLockWaiter(observer, "%from \"channels\"%for update%", holdPid);

          delPromise = deleteAgent(fx.agent.id);
          // deleteAgent must queue on `agents` behind forward, never deadlocking.
          await waitForLockWaiter(observer, "%update \"agents\"%", fwdPid);
          await holdClient.query("COMMIT");
        } finally {
          await holdClient.query("ROLLBACK").catch(() => undefined);
          holdClient.release();
        }

        const [fwdOutcome, delOutcome] = await Promise.allSettled([fwdPromise!, delPromise!]);
        for (const [label, outcome] of [["forward", fwdOutcome], ["deleteAgent", delOutcome]] as const) {
          assert.equal(
            outcome.status,
            "fulfilled",
            `${label} must commit without deadlock: ${outcome.status === "rejected" ? String(outcome.reason) : ""}`,
          );
        }
      }

      assert.equal(await deadlockCount(observer), deadlocksBefore, "PostgreSQL must record zero deadlocks");
    } finally {
      await observer.end().catch(() => undefined);
      await app.close();
    }
  });
}, 90_000);
