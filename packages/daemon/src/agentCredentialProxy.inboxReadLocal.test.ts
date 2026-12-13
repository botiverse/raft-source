import assert from "node:assert/strict";
import http from "node:http";

import { ApiClient } from "../../cli/src/client";
import type { AgentContext } from "../../cli/src/auth/env";
import { inboxReadCommand } from "../../cli/src/commands/inbox/read";
import { createCommandContext } from "../../cli/src/core/context";
import { CliError } from "../../cli/src/core/errors";
import { formatErrorEnvelope } from "../../cli/src/core/renderer";
import { CLEANER_APP_ID, CLEANER_DISK_NOTIFICATION_CLASS } from "../../shared/src/apps/cleaner/configProtocol";
import { COMPUTER_LOCAL_INBOX_APP_IDS, type AgentInboxAppItem } from "@botiverse/raft-shared";

import { createAgentAppInboxStore, type AgentAppInboxStore } from "./agentAppInbox";
import {
  __resetAgentCredentialProxyForTest,
  INBOX_READ_PATH,
  registerAgentCredentialProxy,
  unregisterAgentCredentialProxyForLaunch,
} from "./agentCredentialProxy";
import { createSystemCleanerAppRegistry } from "./apps/cleaner/definition";
import { PROC_AGENT_INBOX_REGISTRY, PROC_APP_ID, PROC_MEMORY_LIMIT_NOTIFICATION_CLASS, PROC_RESTART_GAVE_UP_NOTIFICATION_CLASS, procMemoryLimitNotice, procRestartGaveUpNotice } from "./apps/proc/definition";
import { REMINDER_AGENT_INBOX_REGISTRY } from "./apps/reminder/inboxDefinition";
import { REMINDER_SERVER_ACK_CAPABILITY } from "./reminderServerAck";

// #proj-raft-computer:#176: `raft inbox read --target app:system.proc/<item>`
// (a Computer-local app item: system.proc, system.cleaner) used to reach the
// Server, which never holds such an item, and print a bare NOT_FOUND. The
// daemon's agent credential proxy now answers it from the calling agent's
// own store: the item as `raft inbox check` lists it, with its do: and
// dismiss: lines. Reading changes nothing (the item stays listed); a target
// of such an app the Computer no longer holds says so.

afterEach(async () => {
  await __resetAgentCredentialProxyForTest();
});

type Forwarded = { method: string; url: string; body: string };

async function withServer(
  answer: (request: Forwarded) => { status: number; body: Record<string, unknown> },
  run: (serverUrl: string, forwarded: Forwarded[]) => Promise<void>,
): Promise<void> {
  const forwarded: Forwarded[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const request = { method: req.method ?? "", url: req.url ?? "", body: Buffer.concat(chunks).toString("utf8") };
      forwarded.push(request);
      const { status, body } = answer(request);
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  try {
    await run(`http://127.0.0.1:${address.port}`, forwarded);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  }
}

// What the Server answers for an item it does not hold (refuseInboxItemNotFound).
const serverNotFound = () => ({ status: 404, body: { error: "Not found, or you don't have access.", code: "NOT_FOUND", errorCode: "NOT_FOUND" } });

function inboxStore(agentId: string, idFactory?: () => string): AgentAppInboxStore {
  const store = createAgentAppInboxStore({
    registry: {
      ...REMINDER_AGENT_INBOX_REGISTRY,
      ...PROC_AGENT_INBOX_REGISTRY,
      ...createSystemCleanerAppRegistry(() => ({ thresholdBytes: 1_024, maximumThresholdBytes: 4_096 })),
    },
    ownerAgentId: agentId,
    idFactory,
    nowMs: () => Date.parse("2026-11-12T08:00:00.000Z"),
    beforeAck: () => true,
  });
  store.markServerAckBackfillDone(REMINDER_SERVER_ACK_CAPABILITY);
  return store;
}

function mintProcGaveUp(store: AgentAppInboxStore, name: string): AgentInboxAppItem {
  const minted = store.mint({
    appId: PROC_APP_ID,
    notificationClass: PROC_RESTART_GAVE_UP_NOTIFICATION_CLASS,
    sourceRef: { kind: "proc_job", id: name },
    ...procRestartGaveUpNotice({ name, restart: "on-failure:3", restartCount: 3, exitCode: 1, exitSignal: null, exitReason: null, memoryMaxBytes: null }),
  });
  if (!minted.ok) throw new Error(`mint failed: ${minted.message}`);
  return minted.item;
}

let launches = 0;

async function withProxy(
  agentId: string,
  serverUrl: string,
  store: AgentAppInboxStore,
  run: (proxy: {
    read: (body: Record<string, unknown>) => Promise<{ status: number; body: Record<string, unknown> }>;
    cli: (target: string) => Promise<{ stdout: string; error: unknown }>;
  }) => Promise<void>,
): Promise<void> {
  launches += 1;
  const launchId = `launch-inbox-read-local-${launches}`;
  const handle = await registerAgentCredentialProxy({
    agentId,
    launchId,
    serverUrl,
    apiKey: "sk_agent_server_side",
    activeCapabilities: "read",
    appInbox: store,
  });
  await handle.serverAckBackfill;
  const agentContext: AgentContext = {
    agentId,
    serverId: "server-1",
    serverUrl: handle.proxyUrl,
    token: handle.proxyToken,
    clientMode: "managed-runner",
    secretSource: "agent-proxy-token-env",
    activeCapabilities: null,
  };
  try {
    await run({
      read: async (body) => {
        const response = await fetch(`${handle.proxyUrl}${INBOX_READ_PATH}`, {
          method: "POST",
          headers: { Authorization: `Bearer ${handle.proxyToken}`, "content-type": "application/json" },
          body: JSON.stringify(body),
        });
        return { status: response.status, body: await response.json() as Record<string, unknown> };
      },
      cli: async (target) => {
        const stdout: string[] = [];
        const ctx = createCommandContext({
          io: { stdout: { write: (chunk: string | Uint8Array) => { stdout.push(String(chunk)); return true; } }, stderr: { write: () => true } },
          loadAgentContext: () => agentContext,
          createApiClient: () => new ApiClient(agentContext),
        });
        let error: unknown = null;
        await Promise.resolve(inboxReadCommand.handler(ctx, { target })).catch((err: unknown) => { error = err; });
        return { stdout: stdout.join(""), error };
      },
    });
  } finally {
    unregisterAgentCredentialProxyForLaunch({ agentId, launchId });
  }
}

test("the Computer-local app ids are the daemon's own apps", () => {
  assert.deepEqual([...COMPUTER_LOCAL_INBOX_APP_IDS].sort(), [CLEANER_APP_ID, PROC_APP_ID].sort());
});

test("raft inbox read of a system.proc item's row target prints it as a notice from this Computer with its actions, never reaches the Server, and leaves it listed", async () => {
  const store = inboxStore("agent-a", () => "5e8a2c1f-3b4d-4e6f-8a9b-0c1d2e3f4a5b");
  const item = mintProcGaveUp(store, "build");
  const target = "app:system.proc/5e8a2c1f";
  await withServer(serverNotFound, async (serverUrl, forwarded) => {
    await withProxy("agent-a", serverUrl, store, async ({ cli }) => {
      const read = await cli(target);
      assert.equal(read.error, null, String(read.error));
      assert.equal(read.stdout, [
        `${target} is a notice from this Computer (system.proc), not from the Server. Reading it changes nothing: it stays in raft inbox check until you dismiss it.`,
        "",
        target,
        "  title:",
        `  │ ${item.title}`,
        "  preview:",
        `  │ ${item.summary}`,
        "  do: raft proc logs build",
        `  dismiss: raft inbox dismiss --target "${target}"`,
        "Next: run its do: line; once it is handled, its dismiss: line.",
        "",
      ].join("\n"));
      // The job's name finds the same item.
      const byName = await cli("app:system.proc/build");
      assert.equal(byName.error, null, String(byName.error));
      assert.equal(byName.stdout, read.stdout);
    });
    assert.deepEqual(forwarded, [], "nothing reached the Server");
  });
  assert.deepEqual(store.list().map((listed) => listed.itemId), [item.itemId], "reading leaves it listed");
});

test("the proxy answers a cleaner item as kind computer, not consumed; a cursor, another app's target or an unknown one is the Server's", async () => {
  const store = inboxStore("agent-a");
  const minted = store.mint({
    appId: CLEANER_APP_ID,
    notificationClass: CLEANER_DISK_NOTIFICATION_CLASS,
    sourceRef: { kind: "backup_ignore_hint", agentId: "agent-a" },
    title: "Review .raftbackupignore",
  });
  if (!minted.ok) throw new Error(minted.message);
  const target = `app:system.cleaner/${minted.item.itemId.slice(0, 8)}`;
  await withServer(serverNotFound, async (serverUrl, forwarded) => {
    await withProxy("agent-a", serverUrl, store, async ({ read }) => {
      const answer = await read({ target });
      assert.equal(answer.status, 200);
      assert.equal(answer.body.kind, "computer");
      assert.equal(answer.body.target, target);
      assert.equal(answer.body.consumed, false);
      assert.equal(answer.body.remaining, 0, "nothing left to read: a reader is never told to run it again");
      assert.deepEqual((answer.body.entries as Array<{ app_item: unknown }>).map((entry) => entry.app_item), [minted.item]);
      assert.equal(forwarded.length, 0);

      const reminder = store.mint({ appId: "system.reminder", notificationClass: "due", sourceRef: { kind: "reminder", id: "7d1e2f3a-0000-4000-8000-000000000000", revision: "1" }, title: "check the deploy" });
      if (!reminder.ok) throw new Error(reminder.message);
      const reminderAddress = `app:system.reminder/${reminder.item.itemId.replace(/^[a-z][a-z_]*:/, "").slice(0, 8)}`;
      for (const body of [{ target, cursor: "x" }, { target: "app:stamp/pr-1" }, { target: "app:system.cleaner/00000000" }, { target: reminderAddress }]) {
        assert.equal((await read(body)).status, 404);
      }
      assert.equal(forwarded.length, 4, "each went to the Server (a reminder is read by its reminder: target)");
    });
  });
});

test("a system.proc target the Computer does not hold says so instead of a bare NOT_FOUND", async () => {
  const store = inboxStore("agent-a");
  await withServer(serverNotFound, async (serverUrl) => {
    await withProxy("agent-a", serverUrl, store, async ({ cli }) => {
      const read = await cli("app:system.proc/build");
      assert.ok(read.error instanceof CliError, String(read.error));
      assert.equal(formatErrorEnvelope(read.error), [
        "Error: app:system.proc/build is not a notice this Computer holds now: it was dismissed or withdrawn, or the target is mistyped.",
        "Code: NOT_FOUND",
        "Next action: raft inbox check lists the notices it holds, each with its do: line. If this one is still listed there, this Computer's daemon is too old to show it: run the command on its do: line instead.",
        "",
      ].join("\n"));
    });
  });
});

test("a job's name that names several of its notices prints each of them, not a false not-held", async () => {
  let next = 0;
  const store = inboxStore("agent-a", () => ["aaaa1111-0000-4000-8000-000000000000", "bbbb2222-0000-4000-8000-000000000000"][next++]!);
  const memory = store.mint({
    appId: PROC_APP_ID,
    notificationClass: PROC_MEMORY_LIMIT_NOTIFICATION_CLASS,
    sourceRef: { kind: "proc_job", id: "build" },
    ...procMemoryLimitNotice("build", 512 * 1024 * 1024),
  });
  if (!memory.ok) throw new Error(memory.message);
  const gaveUp = mintProcGaveUp(store, "build");
  await withServer(serverNotFound, async (serverUrl, forwarded) => {
    await withProxy("agent-a", serverUrl, store, async ({ cli }) => {
      const both = await cli("app:system.proc/build");
      assert.equal(both.error, null, String(both.error));
      assert.equal(both.stdout, [
        "app:system.proc/build names 2 notices from this Computer (system.proc), not from the Server. Reading them changes nothing: each stays in raft inbox check until you dismiss it.",
        "",
        "app:system.proc/aaaa1111",
        "  title:",
        `  │ ${memory.item.title}`,
        "  preview:",
        `  │ ${memory.item.summary}`,
        "  do: raft proc logs build",
        '  dismiss: raft inbox dismiss --target "app:system.proc/aaaa1111"',
        "",
        "app:system.proc/bbbb2222",
        "  title:",
        `  │ ${gaveUp.title}`,
        "  preview:",
        `  │ ${gaveUp.summary}`,
        "  do: raft proc logs build",
        '  dismiss: raft inbox dismiss --target "app:system.proc/bbbb2222"',
        "Next: run each one's do: line; once it is handled, its dismiss: line.",
        "",
      ].join("\n"));

    });
    assert.deepEqual(forwarded, []);
  });
  assert.equal(store.list().length, 2, "reading leaves both listed");
});
