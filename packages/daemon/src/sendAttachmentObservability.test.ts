import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "vitest";
import { BasicTracer, MemoryTraceSink } from "@botiverse/raft-shared";
import { LocalRotatingTraceSink } from "@botiverse/raft-trace-client";
import { registerAgentCredentialProxy, unregisterAgentCredentialProxyForLaunch } from "./agentCredentialProxy";
import {
  classifySendAttachmentTargetKind,
  classifySendAttachmentWindow,
  observeSendAttachmentHistoryResponse,
  RecentSentFrontierStore,
} from "./sendAttachmentObservability";

test("#oar-raft:#57: classifySendAttachmentWindow separates own (camelCase & snake_case), already-seen, unseen, and unknown-seq messages", () => {
  const breakdown = classifySendAttachmentWindow(
    [
      { seq: 10, senderId: "agent-self", senderType: "agent" },
      { seq: 11, senderId: "user-1", senderType: "human" },
      { seq: 12, sender_id: "user-2", sender_type: "human" },
      { seq: 13, senderId: "user-3", senderType: "human" },
      { seq: 14, senderId: "agent-self", senderType: "human" },
      { senderId: "user-4" },
    ],
    "agent-self",
    { seenUpToSeq: 11, seenExactSeqs: [12] },
  );
  assert.deepEqual(breakdown, {
    attachedMessageCount: 6,
    ownMessageCount: 1,
    alreadySeenMessageCount: 2,
    unseenMessageCount: 2,
    unknownSeqMessageCount: 1,
    allMessagesKnown: false,
  });

  // All messages either own (snake_case fallback too) or seen -> allMessagesKnown = true.
  const allKnown = classifySendAttachmentWindow(
    [
      { seq: 20, sender_id: "agent-self" },
      { seq: 21, senderId: "user-1", senderType: "human" },
    ],
    "agent-self",
    { seenUpToSeq: undefined, seenExactSeqs: [21] },
  );
  assert.equal(allKnown.ownMessageCount, 1);
  assert.equal(allKnown.alreadySeenMessageCount, 1);
  assert.equal(allKnown.unseenMessageCount, 0);
  assert.equal(allKnown.allMessagesKnown, true);
});

test("#oar-raft:#57: target_kind classification is closed and RecentSentFrontierStore bounds size and TTL", () => {
  assert.equal(classifySendAttachmentTargetKind("#ops"), "channel");
  assert.equal(classifySendAttachmentTargetKind("#ops:12345678"), "thread");
  assert.equal(classifySendAttachmentTargetKind("dm:@alice"), "dm");
  assert.equal(classifySendAttachmentTargetKind("dm:@alice:12345678"), "thread");
  assert.equal(classifySendAttachmentTargetKind("#ops:#7"), "task");
  assert.equal(classifySendAttachmentTargetKind("dm:@alice:#3"), "task");
  assert.equal(classifySendAttachmentTargetKind("other"), "unknown");

  let now = 1_000;
  const store = new RecentSentFrontierStore(() => now);
  for (let i = 0; i < 20; i += 1) {
    store.record(`m-${i}`, "#ops", { seenUpToSeq: i, seenExactSeqs: [] });
  }
  // Cap is 16: oldest 4 evicted.
  assert.equal(store.has("m-0"), false);
  assert.equal(store.has("m-3"), false);
  assert.equal(store.has("m-4"), true);
  // TTL expiry after 30s.
  now += 31_000;
  assert.equal(store.has("m-19"), false);
  assert.equal(store.take("m-19"), null);
});

test("#oar-raft:#57: daemon.send_attachment.observed passes LocalRotatingTraceSink with zero dropped attributes and zero content/target leakage", () => {
  const machineDir = mkdtempSync(path.join(os.tmpdir(), "raft-send-attach-sink-"));
  try {
    const sink = new LocalRotatingTraceSink({ machineDir });
    const tracer = new BasicTracer({ sink });
    const store = new RecentSentFrontierStore();
    store.record("m-9", "#secret-channel-name", { seenUpToSeq: 40, seenExactSeqs: [41] });
    const frontier = store.take("m-9")!;
    const emitted = observeSendAttachmentHistoryResponse({
      tracer,
      agentId: "agent-obs",
      launchId: "launch-obs",
      runtime: "grok",
      host: "oar",
      frontier,
      targetUrl: new URL("http://stub.local/internal/agent-api/history?channel=%23secret-channel-name&limit=3&consume=false&before=m-9"),
      responseText: JSON.stringify({
        messages: [
          { seq: 40, senderId: "human-1", senderType: "human", content: "top secret deploy plan" },
          { seq: 41, senderId: "agent-obs", senderType: "agent", content: "my previous secret reply" },
        ],
        channel_card: { id: "c-1", name: "secret-channel-name", archived: false },
        peer_card: { kind: "agent", name: "x", description: "   " },
      }),
    });
    assert.equal(emitted, true);

    const stats = sink.getWriteFailureStats();
    assert.deepEqual(stats.droppedAttrsByReason, {
      secret_like: 0,
      path_like: 0,
      content_like: 0,
      id_not_allowlisted: 0,
      session_hash_unavailable: 0,
    });
    assert.deepEqual(stats.droppedAttrNames, {});

    const traceDir = path.join(machineDir, "traces");
    const files = readdirSync(traceDir).filter((f) => f.endsWith(".jsonl"));
    assert.equal(files.length, 1);
    const raw = readFileSync(path.join(traceDir, files[0]!), "utf8");
    assert.equal(raw.includes("secret-channel-name"), false);
    assert.equal(raw.includes("top secret deploy plan"), false);
    assert.equal(raw.includes("my previous secret reply"), false);
    const record = JSON.parse(raw.trim()) as { name: string; attrs: Record<string, unknown> };
    assert.equal(record.name, "daemon.send_attachment.observed");
    assert.equal(record.attrs.runtime, "grok");
    assert.equal(record.attrs.host, "oar");
    assert.equal(record.attrs.target_kind, "channel");
    assert.equal(record.attrs.attached_message_count, 2);
    assert.equal(record.attrs.own_message_count, 1);
    assert.equal(record.attrs.already_seen_message_count, 1);
    assert.equal(record.attrs.unseen_message_count, 0);
    assert.equal(record.attrs.all_messages_known, true);
    assert.equal(record.attrs.has_seen_cursor, true);
    assert.equal(record.attrs.has_channel_card, true);
    assert.equal(record.attrs.has_peer_card, false);
  } finally {
    rmSync(machineDir, { recursive: true, force: true });
  }
});

test("#oar-raft:#57: proxy correlates send + fetchSendAttachment and counts daemon-delivered wake seqs and own messages as known", async () => {
  const upstreamRequests: Array<{ method: string; url: string; body?: Record<string, unknown> }> = [];
  const upstream = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      upstreamRequests.push({
        method: req.method ?? "",
        url: req.url ?? "",
        ...(raw ? { body: JSON.parse(raw) as Record<string, unknown> } : {}),
      });
      res.setHeader("content-type", "application/json");
      if (req.url === "/internal/agent-api/v2/send") {
        res.end(JSON.stringify({ ok: true, state: "sent", messageId: "msg-sent-42", messageSeq: 42 }));
        return;
      }
      if (req.url?.startsWith("/internal/agent-api/history")) {
        res.end(JSON.stringify({
          messages: [
            { seq: 40, senderId: "human-wake", senderType: "human", content: "delivered in wake prompt" },
            { seq: 41, senderId: "agent-proxy-obs", senderType: "agent", content: "my own previous message" },
          ],
          channel_card: { id: "c-ops", name: "ops", archived: false },
        }));
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ error: "not found" }));
    });
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const upstreamUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;

  const sink = new MemoryTraceSink();
  const tracer = new BasicTracer({ sink });
  const handle = await registerAgentCredentialProxy({
    agentId: "agent-proxy-obs",
    launchId: "launch-proxy-obs",
    serverUrl: upstreamUrl,
    apiKey: "sk_agent_test",
    activeCapabilities: "",
    runtime: "antigravity",
    tracer,
    recordSendOutcome: () => {},
    // Simulate OAR daemon having delivered seq 40 in the wake prompt while the
    // CLI SQLite ledger has NO local read cursor at all.
    getExactSeenSeqs: (target) => (target === "#ops" ? [40] : []),
  });

  try {
    // 1. CLI sends message with NO seenUpToSeq / seenExactSeqs of its own.
    const sendRes = await fetch(`${handle.proxyUrl}/internal/agent-api/v2/send`, {
      method: "POST",
      headers: { Authorization: `Bearer ${handle.proxyToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ target: "#ops", content: "replying to wake", idempotencyKey: "k-1" }),
    });
    assert.equal(sendRes.status, 200);
    // Proxy merged daemon wake seq 40 onto the forwarded send body.
    assert.deepEqual(upstreamRequests[0]?.body?.seenExactSeqs, [40]);

    // 2. CLI immediately runs fetchSendAttachment: consume=false & before=msg-sent-42.
    const histRes = await fetch(
      `${handle.proxyUrl}/internal/agent-api/history?channel=%23ops&limit=3&consume=false&before=msg-sent-42`,
      { headers: { Authorization: `Bearer ${handle.proxyToken}` } },
    );
    assert.equal(histRes.status, 200);

    // 3. A regular non-attachment history read (consume=true or unrelated before) must NOT emit.
    const normalRes = await fetch(
      `${handle.proxyUrl}/internal/agent-api/history?channel=%23ops&limit=3&consume=true&before=other-msg`,
      { headers: { Authorization: `Bearer ${handle.proxyToken}` } },
    );
    assert.equal(normalRes.status, 200);

    const events = sink.getAllLogEvents().filter((e) => e.name === "daemon.send_attachment.observed");
    assert.equal(events.length, 1);
    const attrs = events[0]!.attrs ?? {};
    assert.equal(attrs.runtime, "antigravity");
    assert.equal(attrs.host, "oar");
    assert.equal(attrs.target_kind, "channel");
    assert.equal(attrs.attached_message_count, 2);
    assert.equal(attrs.own_message_count, 1);
    assert.equal(attrs.already_seen_message_count, 1);
    assert.equal(attrs.unseen_message_count, 0);
    assert.equal(attrs.all_messages_known, true);
    assert.equal(attrs.has_seen_cursor, true);
    assert.equal(attrs.has_channel_card, true);
    assert.equal(attrs.has_peer_card, false);
  } finally {
    unregisterAgentCredentialProxyForLaunch({ agentId: "agent-proxy-obs", launchId: "launch-proxy-obs" });
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  }
});
